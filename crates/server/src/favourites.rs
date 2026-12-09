//! This computer's Favourites, one list for the desktop and the phone
//! (`GET` and `POST /api/favourites` in `web.rs`): Gentle Shell Desktop's
//! own `favourite-folders.json`, in the app folder `workspaces.rs` finds,
//! with the list's rules of `gentle_core::favourite_folders`. The app
//! writes the same file; each change here reads it again, changes one
//! folder and replaces the whole file at once (beside it, then renamed over
//! it), so either writer's last change wins and nobody reads half a file.
//! A file this server can't read is never replaced.

use std::io::Read as _;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use gentle_core::favourite_folders::{self, MAX, Toggled};

/// Folders compare without letter case where the file system ignores it,
/// as the app compares them (`features::workspaces::IGNORE_CASE`).
const IGNORE_CASE: bool = cfg!(any(windows, target_os = "macos"));
/// The largest file read; a larger one doesn't read.
const FILE_LIMIT: u64 = 1024 * 1024;
/// The longest folder starred or unstarred, in bytes.
const PATH_LIMIT: usize = 4096;

/// One change at a time from this server: each request is served on its own
/// thread, and two at once would each write the list without the other's.
static CHANGING: Mutex<()> = Mutex::new(());

/// This computer's desktop `favourite-folders.json`; none without a home
/// folder.
pub fn file() -> Option<PathBuf> {
    crate::workspaces::app_folder().map(|dir| dir.join("favourite-folders.json"))
}

/// The folders in `file`, in the order starred: none when it or its folder
/// is missing; why not when it can't be read or isn't a list this build
/// reads.
pub fn read(file: &Path) -> Result<Vec<String>, String> {
    let mut text = String::new();
    let read = std::fs::File::open(file)
        .and_then(|opened| opened.take(FILE_LIMIT + 1).read_to_string(&mut text));
    let why = match read {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => error.to_string(),
        Ok(length) if length as u64 > FILE_LIMIT => {
            format!("it is larger than {FILE_LIMIT} bytes")
        }
        Ok(_) => match favourite_folders::parse(&text, IGNORE_CASE) {
            Ok(folders) => return Ok(folders),
            Err(why) => why,
        },
    };
    Err(format!(
        "this computer's favourites do not read, so they are left as they are: {why}"
    ))
}

/// Star (`starred`) or unstar `folder` in `file` and answer the list now;
/// the status and why not, the file untouched. `folder` must be an absolute
/// path of at most [`PATH_LIMIT`] bytes with no control characters; one to
/// star must be a folder on this machine, never a network or device path
/// (`\\…`, `//…`), which isn't looked at. Starring a starred folder, or
/// unstarring one that isn't, changes nothing.
pub fn star(file: &Path, folder: &str, starred: bool) -> Result<Vec<String>, (u16, String)> {
    let invalid = |why: &str| Err((400, why.to_string()));
    if folder.is_empty() || folder.len() > PATH_LIMIT {
        return invalid("folder must be 1 to 4096 bytes");
    }
    if folder.chars().any(char::is_control) {
        return invalid("folder must not hold control characters");
    }
    if !Path::new(folder).is_absolute() {
        return invalid("folder must be an absolute path");
    }
    let _changing = CHANGING
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let mut folders = read(file).map_err(|why| (409, why))?;
    if favourite_folders::contains(&folders, folder, IGNORE_CASE) == starred {
        return Ok(folders);
    }
    if starred {
        if folder.starts_with("\\\\") || folder.starts_with("//") {
            return invalid("a network or device path can't be starred");
        }
        if !Path::new(folder).is_dir() {
            return invalid("folder is not a folder on this computer");
        }
    }
    if favourite_folders::toggle(&mut folders, folder, IGNORE_CASE) == Toggled::Full {
        return Err((409, format!("Favourites already holds {MAX} folders")));
    }
    // The app replaces it through `favourite-folders.json.tmp`.
    let temporary = file.with_extension("json.server.tmp");
    let text = favourite_folders::serialize(&folders);
    file.parent()
        .map_or(Ok(()), std::fs::create_dir_all)
        .map_err(anyhow::Error::from)
        .and_then(|()| crate::saved::replace(file, &temporary, &text))
        .map_err(|error| (500, format!("the favourites were not saved: {error:#}")))?;
    Ok(folders)
}
