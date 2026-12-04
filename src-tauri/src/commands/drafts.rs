use crate::error::{blocking, AppError, AppResult};
use crate::fsops::atomic::{read_json, write_json};
use crate::fsops::encoding::decode;
use crate::paths;
use serde::{Deserialize, Serialize};
use tauri::AppHandle;

/// An unsaved buffer, persisted outside the user's file so a crash never
/// costs typing. Contract: docs/design/DATA-SAFETY.md §4.
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Draft {
    pub doc_id: String,
    pub path: String,
    pub base_mtime_ms: u64,
    pub saved_at_ms: u64,
    pub content: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DraftInfo {
    pub doc_id: String,
    pub path: String,
    pub base_mtime_ms: u64,
    pub saved_at_ms: u64,
}

/// A document id is a file name here, so it may only be one.
///
/// Today every id comes from Rust and is a hash, but this is the path that
/// stands between a crash and someone's typing: an id carrying a separator or
/// `..` would put — or delete — a file outside the drafts directory. Checked
/// rather than trusted.
fn draft_file(dir: &std::path::Path, doc_id: &str) -> AppResult<std::path::PathBuf> {
    let safe = !doc_id.is_empty()
        && doc_id.len() <= 128
        && doc_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');

    if !safe {
        return Err(AppError::io(format!("invalid document id: {doc_id}")));
    }
    Ok(dir.join(format!("{doc_id}.json")))
}

#[tauri::command]
pub async fn draft_save(
    app: AppHandle,
    doc_id: String,
    path: String,
    base_mtime_ms: u64,
    content: String,
) -> AppResult<()> {
    let dir = paths::drafts_dir(&app)?;
    let file = draft_file(&dir, &doc_id)?;
    let draft = Draft {
        doc_id,
        path,
        base_mtime_ms,
        saved_at_ms: paths::now_ms(),
        content,
    };
    write_json(&file, &draft)
}

#[tauri::command]
pub async fn draft_get(app: AppHandle, doc_id: String) -> AppResult<Option<Draft>> {
    let dir = paths::drafts_dir(&app)?;
    Ok(read_json(&draft_file(&dir, &doc_id)?))
}

#[tauri::command]
pub async fn draft_delete(app: AppHandle, doc_id: String) -> AppResult<()> {
    let dir = paths::drafts_dir(&app)?;
    let file = draft_file(&dir, &doc_id)?;
    if file.exists() {
        std::fs::remove_file(&file).map_err(|e| crate::error::AppError::from_io(e, &file))?;
    }
    Ok(())
}

/// Whether the file already holds the draft's text, so nothing would be lost
/// by forgetting the draft. Any doubt — no file, unreadable, undecodable — is
/// a "no".
fn already_on_disk(draft: &Draft) -> bool {
    let target = std::path::Path::new(&draft.path);
    std::fs::read(target)
        .ok()
        .and_then(|bytes| decode(&bytes, target).ok())
        .is_some_and(|file| file.content == draft.content)
}

/// Drafts worth offering to restore: every one whose text is not in its file.
///
/// A newer file is not proof that the draft was saved — a pull or a sync
/// client moves the date too — so only identical text removes one.
#[tauri::command]
pub async fn drafts_list(app: AppHandle) -> AppResult<Vec<DraftInfo>> {
    let dir = paths::drafts_dir(&app)?;
    // Each draft is compared with its file, wherever that file lives.
    blocking(move || list_in(&dir)).await
}

fn list_in(dir: &std::path::Path) -> AppResult<Vec<DraftInfo>> {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Ok(Vec::new());
    };

    let mut out = Vec::new();
    for entry in entries.flatten() {
        let file = entry.path();
        if file.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        // Unreadable or damaged: left where it is. It may be locked just now,
        // and it may be the only copy.
        let Some(draft) = read_json::<Draft>(&file) else {
            continue;
        };

        if already_on_disk(&draft) {
            let _ = std::fs::remove_file(&file);
        } else {
            out.push(info(&draft));
        }
    }

    // Newest first: the draft someone is most likely to want back.
    out.sort_by_key(|d| std::cmp::Reverse(d.saved_at_ms));
    Ok(out)
}

fn info(d: &Draft) -> DraftInfo {
    DraftInfo {
        doc_id: d.doc_id.clone(),
        path: d.path.clone(),
        base_mtime_ms: d.base_mtime_ms,
        saved_at_ms: d.saved_at_ms,
    }
}

#[cfg(test)]
mod tests {
    use super::{already_on_disk, draft_file, Draft};
    use std::path::Path;

    fn draft(path: &Path, content: &str) -> Draft {
        Draft {
            doc_id: "abc".into(),
            path: path.to_string_lossy().to_string(),
            base_mtime_ms: 0,
            saved_at_ms: 0,
            content: content.into(),
        }
    }

    /// A file written after the draft is not a file holding the draft.
    #[test]
    fn a_draft_is_forgotten_only_when_the_file_holds_its_text() {
        let dir = std::env::temp_dir().join(format!("verso-drafts-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("doc.md");
        std::fs::write(&file, b"one\r\ntwo\r\n").unwrap();

        assert!(
            already_on_disk(&draft(&file, "one\ntwo"))
                || already_on_disk(&draft(&file, "one\ntwo\n"))
        );
        assert!(!already_on_disk(&draft(&file, "something typed")));
        assert!(!already_on_disk(&draft(&dir.join("gone.md"), "one\ntwo")));

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A document id becomes a file name, so anything that can leave the
    /// drafts directory has to be refused before it is joined to a path.
    #[test]
    fn accepts_the_ids_we_actually_produce() {
        let dir = Path::new("C:/drafts");
        let id = "036b618d759f1b06743ad6955235e690ec4f92b6f83bd77894f1f36a7b644471";
        assert!(draft_file(dir, id).is_ok());
        assert!(draft_file(dir, "untitled-3-1750000000000").is_ok());
        assert!(draft_file(dir, "unread-2").is_ok());
    }

    #[test]
    fn refuses_an_id_that_could_escape_the_directory() {
        let dir = Path::new("C:/drafts");
        for id in [
            "../../windows/system32/config",
            "unread:D:/Projects/notes.md",
            "sub/dir",
            "back\\slash",
            "..",
            "",
        ] {
            assert!(draft_file(dir, id).is_err(), "should refuse {id:?}");
        }
    }

    #[test]
    fn refuses_an_absurdly_long_id() {
        let dir = Path::new("C:/drafts");
        assert!(draft_file(dir, &"a".repeat(129)).is_err());
    }
}
