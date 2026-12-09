//! The folders starred as Favourites (the left panel's Places, starred from
//! the explorer): `favourite-folders.json` in the app's data dir,
//! `{"v":1,"folders":["<path>", ...]}`, in the order they were starred.
//! A folder is there once however it is spelled: folders compare as the
//! sidebar groups sessions by folder ([`crate::remote_machines::folder_group`]:
//! either separator, a trailing one, the `\\?\` prefix, and letter case
//! where the file system ignores it).

use serde_json::{Value, json};

/// The file's format version.
pub const VERSION: u64 = 1;

/// How many folders Favourites holds.
pub const MAX: usize = 50;

/// What [`toggle`] did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Toggled {
    Added,
    Removed,
    /// Not there and [`MAX`] already are: nothing changed.
    Full,
}

fn key(path: &str, ignore_case: bool) -> String {
    crate::remote_machines::folder_group(path, ignore_case).0
}

/// The folders a file's `text` lists, in its order: each once (the first
/// spelling kept), blank ones dropped, at most [`MAX`]. Why not, when it is
/// not a version-1 Favourites file.
pub fn parse(text: &str, ignore_case: bool) -> Result<Vec<String>, String> {
    let value: Value =
        serde_json::from_str(text).map_err(|error| format!("not a favourites file: {error}"))?;
    match value.get("v").and_then(Value::as_u64) {
        Some(VERSION) => {}
        Some(other) => return Err(format!("unsupported favourites version {other}")),
        None => return Err("not a favourites file: no version".into()),
    }
    let listed = value
        .get("folders")
        .and_then(Value::as_array)
        .ok_or("not a favourites file: no folder list")?;
    let mut folders: Vec<String> = Vec::new();
    for folder in listed.iter().filter_map(Value::as_str) {
        if folders.len() == MAX {
            break;
        }
        if !folder.trim().is_empty() && !contains(&folders, folder, ignore_case) {
            folders.push(folder.to_string());
        }
    }
    Ok(folders)
}

/// The file's text for `folders`.
pub fn serialize(folders: &[String]) -> String {
    let mut text = serde_json::to_string_pretty(&json!({"v": VERSION, "folders": folders}))
        .unwrap_or_default();
    text.push('\n');
    text
}

/// Whether `path` is one of `folders`, however it is spelled.
pub fn contains(folders: &[String], path: &str, ignore_case: bool) -> bool {
    let wanted = key(path, ignore_case);
    folders
        .iter()
        .any(|folder| key(folder, ignore_case) == wanted)
}

/// Star or unstar `path`: removed when it is there (however spelled), else
/// added at the end, unless [`MAX`] already are.
pub fn toggle(folders: &mut Vec<String>, path: &str, ignore_case: bool) -> Toggled {
    let wanted = key(path, ignore_case);
    let before = folders.len();
    folders.retain(|folder| key(folder, ignore_case) != wanted);
    if folders.len() != before {
        Toggled::Removed
    } else if folders.len() >= MAX {
        Toggled::Full
    } else {
        folders.push(path.to_string());
        Toggled::Added
    }
}

/// Star (`starred`) or unstar `path`, as the star asked for it: what
/// [`toggle`] did, or `None` when the list already was as asked (starring a
/// starred folder, or unstarring one that isn't there, changes nothing).
pub fn star(
    folders: &mut Vec<String>,
    path: &str,
    starred: bool,
    ignore_case: bool,
) -> Option<Toggled> {
    (contains(folders, path, ignore_case) != starred).then(|| toggle(folders, path, ignore_case))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn list(folders: &[&str]) -> Vec<String> {
        folders.iter().map(|f| f.to_string()).collect()
    }

    #[test]
    fn a_file_reads_back_as_it_was_written() {
        let folders = list(&["/home/me/app", r"C:\work\site", "/"]);
        let text = serialize(&folders);
        assert_eq!(
            serde_json::from_str::<Value>(&text).unwrap(),
            json!({"v": 1, "folders": ["/home/me/app", r"C:\work\site", "/"]})
        );
        assert_eq!(parse(&text, false), Ok(folders));
        assert_eq!(parse(&serialize(&[]), false), Ok(Vec::new()));
    }

    #[test]
    fn reading_drops_blanks_repeats_and_what_is_past_the_cap() {
        let text = r#"{"v":1,"folders":["/a","  ","/a/",7,"/b",null,"/A"]}"#;
        assert_eq!(parse(text, false), Ok(list(&["/a", "/b", "/A"])));
        assert_eq!(parse(text, true), Ok(list(&["/a", "/b"])));
        let many: Vec<String> = (0..MAX + 5).map(|i| format!("/f{i}")).collect();
        let read = parse(&serialize(&many), false).unwrap();
        assert_eq!(read.len(), MAX);
        assert_eq!(read[..], many[..MAX]);
    }

    #[test]
    fn a_file_of_another_shape_or_version_says_why() {
        for (text, why) in [
            ("not json", "not a favourites file"),
            ("[]", "not a favourites file: no version"),
            (r#"{"folders":[]}"#, "not a favourites file: no version"),
            (
                r#"{"v":2,"folders":[]}"#,
                "unsupported favourites version 2",
            ),
            (r#"{"v":1}"#, "not a favourites file: no folder list"),
            (
                r#"{"v":1,"folders":"/a"}"#,
                "not a favourites file: no folder list",
            ),
        ] {
            let error = parse(text, false).unwrap_err();
            assert!(error.starts_with(why), "{text}: {error}");
        }
    }

    #[test]
    fn toggling_adds_at_the_end_and_removes_keeping_the_order() {
        let mut folders = list(&["/a", "/b"]);
        assert_eq!(toggle(&mut folders, "/c", false), Toggled::Added);
        assert_eq!(folders, list(&["/a", "/b", "/c"]));
        assert_eq!(toggle(&mut folders, "/b", false), Toggled::Removed);
        assert_eq!(folders, list(&["/a", "/c"]));
        assert!(contains(&folders, "/c", false));
        assert!(!contains(&folders, "/b", false));
    }

    /// The spellings the sidebar takes as one folder are one favourite.
    #[test]
    fn a_folder_is_one_favourite_however_it_is_spelled() {
        let mut folders = list(&[r"C:\Work\Site"]);
        for same in [r"c:/work/site/", r"\\?\C:\Work\Site", r"C:\WORK\SITE\"] {
            assert!(contains(&folders, same, true), "{same}");
        }
        assert!(!contains(&folders, r"c:\work\site", false));
        assert_eq!(
            toggle(&mut folders, r"c:/work/site/", true),
            Toggled::Removed
        );
        assert!(folders.is_empty());
        let mut unix = list(&["/home/me/app"]);
        assert_eq!(toggle(&mut unix, "/home/me/app/", false), Toggled::Removed);
        assert_eq!(toggle(&mut unix, "/home/me/App", false), Toggled::Added);
        assert_eq!(unix, list(&["/home/me/App"]));
    }

    /// A star asks for a state, not a flip: a list read again since it was
    /// shown already as asked stays as it is.
    #[test]
    fn starring_applies_the_state_asked_for() {
        let mut folders = list(&["/a"]);
        assert_eq!(star(&mut folders, "/a/", true, false), None);
        assert_eq!(star(&mut folders, "/b", false, false), None);
        assert_eq!(folders, list(&["/a"]));
        assert_eq!(star(&mut folders, "/b", true, false), Some(Toggled::Added));
        assert_eq!(
            star(&mut folders, "/a/", false, false),
            Some(Toggled::Removed)
        );
        assert_eq!(folders, list(&["/b"]));
        let mut full: Vec<String> = (0..MAX).map(|i| format!("/f{i}")).collect();
        assert_eq!(
            star(&mut full, "/one-more", true, false),
            Some(Toggled::Full)
        );
        assert_eq!(star(&mut full, "/f0", true, false), None);
        assert_eq!(full.len(), MAX);
    }

    #[test]
    fn a_full_list_takes_no_more_but_still_lets_one_go() {
        let mut folders: Vec<String> = (0..MAX).map(|i| format!("/f{i}")).collect();
        let full = folders.clone();
        assert_eq!(toggle(&mut folders, "/one-more", false), Toggled::Full);
        assert_eq!(folders, full);
        assert_eq!(toggle(&mut folders, "/f0", false), Toggled::Removed);
        assert_eq!(folders.len(), MAX - 1);
        assert_eq!(toggle(&mut folders, "/one-more", false), Toggled::Added);
        assert_eq!(folders.last().map(String::as_str), Some("/one-more"));
    }
}
