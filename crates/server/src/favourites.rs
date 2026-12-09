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

/// A change refused: its HTTP status, why in words, and `reason`, which
/// tells the phone a refusal for good from one that may pass later:
/// `invalid` (not a change that can ever be made: not an absolute path,
/// not a folder) and `network` (a network or device path) are for good;
/// `missing` (not to be seen now, as on a drive unplugged), `full` and
/// `unreadable` (the file) may pass. None when the file wasn't written.
#[derive(Debug)]
pub struct Refused {
    pub status: u16,
    pub reason: Option<&'static str>,
    pub why: String,
}

impl Refused {
    pub fn new(status: u16, reason: &'static str, why: impl Into<String>) -> Self {
        Self {
            status,
            reason: Some(reason),
            why: why.into(),
        }
    }
}

/// Star (`starred`) or unstar `folder` in `file` and answer the list now;
/// why not ([`Refused`]), the file untouched. `folder` must be an absolute
/// path of at most [`PATH_LIMIT`] bytes with no control characters; one to
/// star must be a folder on this machine, never a network or device path
/// ([`network_or_device`]), which is refused before anything is looked at.
/// Starring a starred folder, or unstarring one that isn't, changes
/// nothing, and a starred one isn't looked at again.
pub fn star(file: &Path, folder: &str, starred: bool) -> Result<Vec<String>, Refused> {
    let invalid = |why: &str| Err(Refused::new(400, "invalid", why));
    let unreadable = |why: String| Refused::new(409, "unreadable", why);
    if folder.is_empty() || folder.len() > PATH_LIMIT {
        return invalid("folder must be 1 to 4096 bytes");
    }
    if folder.chars().any(char::is_control) {
        return invalid("folder must not hold control characters");
    }
    if !Path::new(folder).is_absolute() {
        return invalid("folder must be an absolute path");
    }
    if starred && network_or_device(folder) {
        return Err(Refused::new(
            400,
            "network",
            "a network or device path can't be starred",
        ));
    }
    if starred {
        let folders = read(file).map_err(unreadable)?;
        if favourite_folders::contains(&folders, folder, IGNORE_CASE) {
            return Ok(folders);
        }
        // Looked at before the lock: a slow disk holds up no other change.
        // Gone from a drive that is there, it is gone for good; one on a
        // drive that isn't there now, or that can't be read now, may be
        // there later (a drive plugged back in).
        match std::fs::metadata(folder) {
            Ok(found) if found.is_dir() => {}
            Ok(_) => return invalid("folder is not a folder on this computer"),
            Err(error)
                if error.kind() == std::io::ErrorKind::NotFound && root_of(folder).is_dir() =>
            {
                return invalid("folder is no longer on this computer");
            }
            Err(_) => {
                return Err(Refused::new(
                    400,
                    "missing",
                    "folder can't be reached on this computer now",
                ));
            }
        }
    }
    let _changing = CHANGING
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let mut folders = read(file).map_err(unreadable)?;
    match favourite_folders::star(&mut folders, folder, starred, IGNORE_CASE) {
        None => return Ok(folders),
        Some(Toggled::Full) => {
            return Err(Refused::new(
                409,
                "full",
                format!("Favourites already holds {MAX} folders"),
            ));
        }
        Some(Toggled::Added | Toggled::Removed) => {}
    }
    // The app replaces it through `favourite-folders.json.tmp`.
    let temporary = file.with_extension("json.server.tmp");
    let text = favourite_folders::serialize(&folders);
    file.parent()
        .map_or(Ok(()), std::fs::create_dir_all)
        .map_err(anyhow::Error::from)
        .and_then(|()| crate::saved::replace(file, &temporary, &text))
        .map_err(|error| Refused {
            status: 500,
            reason: None,
            why: format!("the favourites were not saved: {error:#}"),
        })?;
    Ok(folders)
}

/// The drive (or root) `folder` is on: `C:\` for `C:\Work\Site`, `/` elsewhere.
fn root_of(folder: &str) -> std::path::PathBuf {
    Path::new(folder)
        .components()
        .take_while(|part| {
            matches!(
                part,
                std::path::Component::Prefix(_) | std::path::Component::RootDir
            )
        })
        .collect()
}

/// Whether `folder` names a network share or a device rather than a folder
/// of this computer's disks, by its text alone: two separators first (`//`;
/// on Windows `\\` too, in any mix of `\` and `/`), or on Windows any
/// prefix but a drive letter (UNC, `\\?\…`, `\\.\…`). Probing one could
/// reach the network (an SMB contact) or a device.
fn network_or_device(folder: &str) -> bool {
    #[cfg(windows)]
    {
        use std::path::{Component, Prefix};
        let separator = |c| c == '\\' || c == '/';
        let mut first = folder.chars();
        if first.next().is_some_and(separator) && first.next().is_some_and(separator) {
            return true;
        }
        // Only a drive letter is a folder of this computer's disks.
        !matches!(
            Path::new(folder).components().next(),
            Some(Component::Prefix(prefix)) if matches!(prefix.kind(), Prefix::Disk(_))
        )
    }
    #[cfg(not(windows))]
    folder.starts_with("//")
}

#[cfg(test)]
mod tests {
    use super::network_or_device;

    /// B1: a network or device path is known by its text alone, whatever
    /// its separators, so nothing is asked of the network to refuse it.
    #[test]
    fn a_network_or_device_path_is_known_whatever_its_separators() {
        assert!(network_or_device("//server/share"));
        #[cfg(not(windows))]
        assert!(!network_or_device("/home/me"));
        #[cfg(windows)]
        {
            for path in [
                r"\\server\share",
                r"\/?/C:/Windows",
                r"/\?\C:\Windows",
                r"\/./C:/Windows",
                r"/\.\C:\Windows",
                r"\/?/GLOBALROOT/SystemRoot",
                r"/\nohost\share",
                r"\/nohost/share",
                r"\\?\C:\Windows",
                r"\\?\UNC\server\share",
                r"\\.\COM1",
                r"\\?\GLOBALROOT\SystemRoot",
            ] {
                assert!(network_or_device(path), "{path}");
            }
            for path in [r"C:\Windows", "C:/Windows", r"d:\work\site"] {
                assert!(!network_or_device(path), "{path}");
            }
        }
    }
}
