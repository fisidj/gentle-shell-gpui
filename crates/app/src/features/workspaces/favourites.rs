//! Reading and writing `favourite-folders.json` (the folders starred as
//! Favourites) in the app's data dir; the list's rules are
//! `gentle_core::favourite_folders`.

use std::path::{Path, PathBuf};

use gentle_core::favourite_folders;

fn file_path() -> Option<PathBuf> {
    crate::shared::data_dir::app().map(|dir| dir.join("favourite-folders.json"))
}

/// The starred folders; none when there is no file or it can't be read.
pub fn load() -> Vec<String> {
    file_path().map(|path| load_from(&path)).unwrap_or_default()
}

/// The starred folders in `path`. A file that can't be read says why in the
/// log and reads as none; one that isn't a Favourites list this build reads
/// is copied aside first, since the next star replaces it.
pub(super) fn load_from(path: &Path) -> Vec<String> {
    let text = match std::fs::read_to_string(path) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Vec::new(),
        Err(error) => {
            eprintln!(
                "gentle-shell-gpui: could not read {}: {error}",
                path.display()
            );
            return Vec::new();
        }
    };
    favourite_folders::parse(&text, super::IGNORE_CASE).unwrap_or_else(|why| {
        eprintln!("gentle-shell-gpui: {}: {why}", path.display());
        let _ = std::fs::copy(path, path.with_extension("json.unreadable"));
        Vec::new()
    })
}

/// The starred folders read again (this machine's server also writes them,
/// for the phone); none when they don't read.
pub fn reload() -> Option<Vec<String>> {
    file_path().and_then(|path| reload_from(&path))
}

/// The starred folders in `path`, none when there is no file; `None` when it
/// can't be read or isn't a Favourites list this build reads, so the list
/// shown stays (unlike [`load_from`], nothing is logged or copied aside).
pub(super) fn reload_from(path: &Path) -> Option<Vec<String>> {
    match std::fs::read_to_string(path) {
        Ok(text) => favourite_folders::parse(&text, super::IGNORE_CASE).ok(),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Some(Vec::new()),
        Err(_) => None,
    }
}

pub fn save(folders: &[String]) -> std::io::Result<()> {
    match file_path() {
        Some(path) => save_to(&path, folders),
        None => Ok(()),
    }
}

/// Written to a sibling and renamed over, so a crash mid-write keeps the
/// old list.
pub(super) fn save_to(path: &Path, folders: &[String]) -> std::io::Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, favourite_folders::serialize(folders))?;
    std::fs::rename(&tmp, path)
}

#[cfg(test)]
mod tests {
    use super::{load_from, reload_from, save_to};

    /// A temporary folder, removed when dropped.
    struct Temp(std::path::PathBuf);

    impl Drop for Temp {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn temp(name: &str) -> Temp {
        let dir = std::env::temp_dir().join(format!(
            "gentle-favourites-{name}-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        Temp(dir)
    }

    #[test]
    fn favourites_are_written_whole_and_read_back() {
        let dir = temp("round-trip");
        let path = dir.0.join("nested").join("favourite-folders.json");
        let folders = vec!["/home/me/app".to_string(), r"D:\work".to_string()];
        save_to(&path, &folders).unwrap();
        assert_eq!(load_from(&path), folders);
        let text = std::fs::read_to_string(&path).unwrap();
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&text).unwrap(),
            serde_json::json!({"v": 1, "folders": folders})
        );
        // Nothing is left beside it.
        let names: Vec<_> = std::fs::read_dir(path.parent().unwrap())
            .unwrap()
            .map(|entry| entry.unwrap().file_name())
            .collect();
        assert_eq!(names, ["favourite-folders.json"]);
        save_to(&path, &[]).unwrap();
        assert!(load_from(&path).is_empty());
    }

    #[test]
    fn no_file_reads_as_no_favourites() {
        let dir = temp("missing");
        assert!(load_from(&dir.0.join("favourite-folders.json")).is_empty());
        assert!(!dir.0.exists());
    }

    /// One it can't read is kept aside before the next star replaces it.
    #[test]
    fn an_unreadable_file_reads_as_none_and_is_copied_aside() {
        let dir = temp("unreadable");
        std::fs::create_dir_all(&dir.0).unwrap();
        let path = dir.0.join("favourite-folders.json");
        for text in ["{ not json", r#"{"v":2,"folders":["/a"]}"#] {
            std::fs::write(&path, text).unwrap();
            assert!(load_from(&path).is_empty(), "{text}");
            assert_eq!(
                std::fs::read_to_string(dir.0.join("favourite-folders.json.unreadable")).unwrap(),
                text
            );
        }
        // A folder where the file should be can't be read either.
        let blocked = dir.0.join("blocked.json");
        std::fs::create_dir_all(&blocked).unwrap();
        assert!(load_from(&blocked).is_empty());
    }

    /// S15: read again when the window comes back to the front, so a star
    /// from the phone (this machine's server writes the same file) shows;
    /// a file that doesn't read keeps the list shown and copies nothing.
    #[test]
    fn reading_again_sees_the_other_writer_and_keeps_the_list_when_it_does_not_read() {
        let dir = temp("reload");
        let path = dir.0.join("favourite-folders.json");
        assert_eq!(reload_from(&path), Some(Vec::new()));
        std::fs::create_dir_all(&dir.0).unwrap();
        std::fs::write(&path, r#"{"v":1,"folders":["/a","/phone"]}"#).unwrap();
        assert_eq!(
            reload_from(&path),
            Some(vec!["/a".to_string(), "/phone".to_string()])
        );
        for text in ["{ half", r#"{"v":2,"folders":[]}"#] {
            std::fs::write(&path, text).unwrap();
            assert_eq!(reload_from(&path), None, "{text}");
        }
        let names: Vec<_> = std::fs::read_dir(&dir.0)
            .unwrap()
            .map(|entry| entry.unwrap().file_name())
            .collect();
        assert_eq!(names, ["favourite-folders.json"]);
    }
}
