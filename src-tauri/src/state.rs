use crate::watcher::WatchManager;
use std::sync::Mutex;

/// Process-wide state owned by Tauri.
pub struct AppState {
    /// Files named before the frontend was ready; `None` once it has taken them.
    startup_files: Mutex<Option<Vec<String>>>,
    pub watcher: Mutex<WatchManager>,
}

impl AppState {
    pub fn new(startup_files: Vec<String>) -> Self {
        Self {
            startup_files: Mutex::new(Some(startup_files)),
            watcher: Mutex::new(WatchManager::new()),
        }
    }

    /// Startup files are a one-shot handoff: reading them clears them, so a
    /// reload of the webview does not reopen the same tabs again.
    pub fn take_startup_files(&self) -> Vec<String> {
        self.startup().take().unwrap_or_default()
    }

    /// Keep files for a frontend that has not asked yet — macOS names the
    /// double-clicked document in an event that arrives before anyone listens.
    /// Returns false once it has asked: from then on, send an event instead.
    #[cfg(any(target_os = "macos", test))]
    pub fn hold_for_startup(&self, files: &[String]) -> bool {
        match self.startup().as_mut() {
            Some(held) => {
                held.extend_from_slice(files);
                true
            }
            None => false,
        }
    }

    fn startup(&self) -> std::sync::MutexGuard<'_, Option<Vec<String>>> {
        self.startup_files
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

#[cfg(test)]
mod tests {
    use super::AppState;

    #[test]
    fn files_named_early_are_held_and_later_ones_are_not() {
        let state = AppState::new(vec!["a.md".into()]);
        assert!(state.hold_for_startup(&["b.md".into()]));
        assert_eq!(state.take_startup_files(), ["a.md", "b.md"]);
        assert!(!state.hold_for_startup(&["c.md".into()]));
        assert!(state.take_startup_files().is_empty());
    }
}
