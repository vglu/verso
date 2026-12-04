use crate::error::{AppError, AppResult};
use crate::paths;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::path::Path;
use tauri::AppHandle;

/// What a plugin says about itself, in `manifest.json`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginManifest {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub version: String,
    #[serde(default)]
    pub author: String,
    /// The file to run, relative to the plugin folder. Defaults to index.js.
    #[serde(default = "default_entry")]
    pub entry: String,
    /// Extensions this plugin offers to format, without the dot.
    #[serde(default)]
    pub extensions: Vec<String>,
}

fn default_entry() -> String {
    "index.js".into()
}

/// A manifest together with the source it points at.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoadedPlugin {
    pub manifest: PluginManifest,
    pub source: String,
    /// Where it came from, for the settings list and for error messages.
    pub dir: String,
}

/// Plugin sources are read into the webview and run there; a file this large
/// is not a formatter, it is a mistake or an attack, and either way it is not
/// going to be executed.
const MAX_SOURCE_BYTES: u64 = 512 * 1024;

/// Ids name folders and settings keys, so they stay boring on purpose.
fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' || c == '_')
}

/// Why a plugin folder could not be used. The code is translated by the
/// frontend; `detail` carries what only this machine knows.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum BrokenReason {
    NoManifest,
    BadManifest,
    BadId,
    DuplicateId,
    EntryMissing,
    EntryOutside,
    TooLarge,
    Unreadable,
}

/// A folder in the plugins directory that is not a working plugin.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrokenPlugin {
    /// The folder's own name: the one thing a broken plugin always has.
    pub folder: String,
    pub reason: BrokenReason,
    pub detail: Option<String>,
}

#[derive(Debug, Default, Serialize)]
pub struct PluginScan {
    pub plugins: Vec<LoadedPlugin>,
    pub broken: Vec<BrokenPlugin>,
}

type Broken = (BrokenReason, Option<String>);

/// One folder, as a plugin or as the reason it is not one.
fn read_plugin(folder: &Path) -> Result<LoadedPlugin, Broken> {
    let raw = std::fs::read_to_string(folder.join("manifest.json")).map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            (BrokenReason::NoManifest, None)
        } else {
            (
                BrokenReason::Unreadable,
                Some(format!("manifest.json: {e}")),
            )
        }
    })?;
    // Windows editors like to put a byte order mark in front of JSON.
    let manifest: PluginManifest = serde_json::from_str(raw.trim_start_matches('\u{feff}'))
        .map_err(|e| (BrokenReason::BadManifest, Some(e.to_string())))?;
    if !valid_id(&manifest.id) {
        return Err((BrokenReason::BadId, Some(manifest.id)));
    }

    // The entry must stay inside its own folder: a manifest is a file the
    // user downloaded, and "../../../etc/passwd" is a plausible thing for
    // one to contain.
    let entry_path = folder.join(&manifest.entry);
    let resolved = entry_path
        .canonicalize()
        .map_err(|_| (BrokenReason::EntryMissing, Some(manifest.entry.clone())))?;
    let inside = folder
        .canonicalize()
        .map(|root| resolved.starts_with(root))
        .unwrap_or(false);
    if !inside {
        return Err((BrokenReason::EntryOutside, Some(manifest.entry)));
    }

    let unreadable = |e: std::io::Error| {
        (
            BrokenReason::Unreadable,
            Some(format!("{}: {e}", manifest.entry)),
        )
    };
    if std::fs::metadata(&resolved).map_err(unreadable)?.len() > MAX_SOURCE_BYTES {
        return Err((BrokenReason::TooLarge, Some(manifest.entry)));
    }
    let source = std::fs::read_to_string(&resolved).map_err(unreadable)?;

    Ok(LoadedPlugin {
        manifest,
        source,
        dir: folder.to_string_lossy().to_string(),
    })
}

/// Read every folder under `dir`.
///
/// A broken plugin is reported rather than failing the whole call: one bad
/// folder must not cost the reader the plugins that are fine, and it must not
/// disappear without a word either. Loose files and hidden folders are not
/// attempts at a plugin and are ignored.
fn scan_plugins(dir: &Path) -> AppResult<PluginScan> {
    if !dir.exists() {
        return Ok(PluginScan::default());
    }

    let mut folders: Vec<_> = std::fs::read_dir(dir)
        .map_err(|e| AppError::io(format!("cannot read plugins folder: {e}")))?
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| path.is_dir())
        .collect();
    // So that which of two plugins with one id wins does not vary by run.
    folders.sort();

    let mut scan = PluginScan::default();
    let mut ids = HashSet::new();
    for folder in folders {
        let name = folder
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_default();
        if name.starts_with('.') {
            continue;
        }
        let result = read_plugin(&folder).and_then(|plugin| {
            if ids.insert(plugin.manifest.id.clone()) {
                Ok(plugin)
            } else {
                Err((BrokenReason::DuplicateId, Some(plugin.manifest.id)))
            }
        });
        match result {
            Ok(plugin) => scan.plugins.push(plugin),
            Err((reason, detail)) => scan.broken.push(BrokenPlugin {
                folder: name,
                reason,
                detail,
            }),
        }
    }

    scan.plugins.sort_by_key(|p| p.manifest.name.to_lowercase());
    Ok(scan)
}

/// Read every plugin in `{config}/plugins/*/`.
#[tauri::command]
pub async fn plugins_load(app: AppHandle) -> AppResult<PluginScan> {
    scan_plugins(&paths::config_dir(&app)?.join("plugins"))
}

/// The folder to put plugins in — shown in Settings so it can be opened.
#[tauri::command]
pub async fn plugins_dir(app: AppHandle) -> AppResult<String> {
    let dir = paths::config_dir(&app)?.join("plugins");
    if !dir.exists() {
        std::fs::create_dir_all(&dir)
            .map_err(|e| AppError::io(format!("cannot create plugins folder: {e}")))?;
    }
    Ok(dir.to_string_lossy().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids_are_boring_on_purpose() {
        assert!(valid_id("tidy-markdown"));
        assert!(valid_id("sort_lines2"));
        assert!(!valid_id(""));
        assert!(
            !valid_id("Tidy"),
            "upper case would make two ids for one plugin"
        );
        assert!(
            !valid_id("../escape"),
            "an id names a folder and a settings key"
        );
        assert!(!valid_id(&"x".repeat(65)));
    }

    #[test]
    fn a_manifest_needs_only_id_and_name() {
        let m: PluginManifest =
            serde_json::from_str(r#"{"id":"a","name":"A"}"#).expect("minimal manifest");
        assert_eq!(m.entry, "index.js");
        assert!(m.extensions.is_empty());
    }

    fn plugins_root(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("verso-plugins-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("temp plugins folder");
        dir
    }

    fn folder(root: &Path, name: &str, manifest: Option<&str>, entry: Option<&[u8]>) {
        let dir = root.join(name);
        std::fs::create_dir_all(&dir).expect("plugin folder");
        if let Some(text) = manifest {
            std::fs::write(dir.join("manifest.json"), text).expect("manifest");
        }
        if let Some(bytes) = entry {
            std::fs::write(dir.join("index.js"), bytes).expect("entry");
        }
    }

    #[test]
    fn every_broken_folder_is_reported_with_its_reason() {
        let root = plugins_root("broken");
        let js: &[u8] = b"export function format() {}";
        folder(
            &root,
            "a-good",
            Some(r#"{"id":"good","name":"Good"}"#),
            Some(js),
        );
        folder(&root, "b-no-manifest", None, Some(js));
        folder(&root, "c-bad-json", Some("{nope"), Some(js));
        folder(
            &root,
            "d-bad-id",
            Some(r#"{"id":"Bad Id","name":"B"}"#),
            Some(js),
        );
        folder(&root, "e-no-entry", Some(r#"{"id":"e","name":"E"}"#), None);
        folder(
            &root,
            "f-outside",
            Some(r#"{"id":"f","name":"F","entry":"../a-good/index.js"}"#),
            None,
        );
        let huge = vec![b' '; MAX_SOURCE_BYTES as usize + 1];
        folder(
            &root,
            "g-huge",
            Some(r#"{"id":"g","name":"G"}"#),
            Some(&huge),
        );
        folder(
            &root,
            "h-binary",
            Some(r#"{"id":"h","name":"H"}"#),
            Some(&[0xff, 0xfe, 0xfd]),
        );
        folder(
            &root,
            "i-twin",
            Some(r#"{"id":"good","name":"Twin"}"#),
            Some(js),
        );
        folder(&root, ".git", None, None);
        std::fs::write(root.join("loose.txt"), "x").expect("loose file");

        let scan = scan_plugins(&root).expect("scan");
        assert_eq!(scan.plugins.len(), 1);
        assert_eq!(scan.plugins[0].manifest.id, "good");

        let reasons: Vec<(&str, BrokenReason)> = scan
            .broken
            .iter()
            .map(|b| (b.folder.as_str(), b.reason))
            .collect();
        assert_eq!(
            reasons,
            vec![
                ("b-no-manifest", BrokenReason::NoManifest),
                ("c-bad-json", BrokenReason::BadManifest),
                ("d-bad-id", BrokenReason::BadId),
                ("e-no-entry", BrokenReason::EntryMissing),
                ("f-outside", BrokenReason::EntryOutside),
                ("g-huge", BrokenReason::TooLarge),
                ("h-binary", BrokenReason::Unreadable),
                ("i-twin", BrokenReason::DuplicateId),
            ]
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn a_byte_order_mark_is_not_a_broken_manifest() {
        let root = plugins_root("bom");
        folder(
            &root,
            "bom",
            Some("\u{feff}{\"id\":\"bom\",\"name\":\"Bom\"}"),
            Some(b"export function format() {}"),
        );
        let scan = scan_plugins(&root).expect("scan");
        assert_eq!(scan.plugins.len(), 1);
        assert!(scan.broken.is_empty());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn no_plugins_folder_is_not_an_error() {
        let scan = scan_plugins(&plugins_root("absent").join("nothing")).expect("scan");
        assert!(scan.plugins.is_empty() && scan.broken.is_empty());
    }
}
