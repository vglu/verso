use crate::error::{blocking, AppError, AppResult};
use crate::paths;
use serde::Serialize;
use std::path::{Path, PathBuf};
use tauri::AppHandle;

/// A stylesheet the reader put in the themes folder.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThemeFile {
    pub name: String,
    pub path: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThemeFolder {
    pub dir: String,
    pub themes: Vec<ThemeFile>,
}

/// The `.css` files in a folder, by name without the extension.
fn themes_in(dir: &Path) -> AppResult<Vec<ThemeFile>> {
    let entries = std::fs::read_dir(dir).map_err(|e| AppError::from_io(e, dir))?;
    let mut themes: Vec<ThemeFile> = entries
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| {
            path.is_file()
                && path
                    .extension()
                    .and_then(|e| e.to_str())
                    .is_some_and(|e| e.eq_ignore_ascii_case("css"))
        })
        .filter_map(|path| {
            let name = path.file_stem()?.to_string_lossy().to_string();
            (!name.starts_with('.')).then(|| ThemeFile {
                name,
                path: path.to_string_lossy().to_string(),
            })
        })
        .collect();
    themes.sort_by_key(|theme| theme.name.to_lowercase());
    Ok(themes)
}

/// The themes folder, created on first use so that it can be opened.
#[tauri::command]
pub async fn themes_list(app: AppHandle) -> AppResult<ThemeFolder> {
    let dir = paths::config_dir(&app)?.join("themes");
    blocking(move || {
        std::fs::create_dir_all(&dir).map_err(|e| AppError::from_io(e, &dir))?;
        Ok(ThemeFolder {
            themes: themes_in(&dir)?,
            dir: dir.to_string_lossy().to_string(),
        })
    })
    .await
}

/// A theme is one CSS file, and a CSS file is not a document.
///
/// It gets its own command rather than going through `read_file`: that one
/// answers with a document's identity, encoding and line endings, none of
/// which mean anything here, and it would put a stylesheet through the whole
/// editing contract. This reads text and nothing else.
const MAX_THEME_BYTES: u64 = 2 * 1024 * 1024;

#[tauri::command]
pub async fn read_theme(path: String) -> AppResult<String> {
    blocking(move || read_css(path)).await
}

fn read_css(path: String) -> AppResult<String> {
    let p = PathBuf::from(&path);

    let meta = std::fs::metadata(&p).map_err(|e| AppError::from_io(e, &p))?;
    if meta.len() > MAX_THEME_BYTES {
        return Err(AppError::io(format!(
            "theme file is too large ({} bytes): {path}",
            meta.len()
        )));
    }

    // A theme that is not valid UTF-8 is not a theme anyone wrote on purpose.
    let bytes = std::fs::read(&p).map_err(|e| AppError::from_io(e, &p))?;
    String::from_utf8(bytes).map_err(|_| AppError::UnsupportedEncoding {
        path,
        detected: "not utf-8".into(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn lists_only_stylesheets_by_name() {
        let dir = std::env::temp_dir().join(format!("verso-themes-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("folder.css")).unwrap();
        fs::write(dir.join("rose.css"), ":root {}").unwrap();
        fs::write(dir.join("Amber.CSS"), ":root {}").unwrap();
        fs::write(dir.join("notes.txt"), "no").unwrap();
        fs::write(dir.join(".hidden.css"), "no").unwrap();

        let names: Vec<String> = themes_in(&dir)
            .unwrap()
            .into_iter()
            .map(|theme| theme.name)
            .collect();

        assert_eq!(names, vec!["Amber", "rose"]);
        let _ = fs::remove_dir_all(&dir);
    }
}
