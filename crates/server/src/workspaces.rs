//! This computer's desktop workspaces, for the phone's drawer
//! (`GET /api/workspaces` in `web.rs`): read only from Gentle Shell
//! Desktop's own `workspaces.json`, which the installed app keeps and does
//! not publish. Only that file is read, on each request (it is small), and
//! only each workspace's name, root folder and badge leave it: never its
//! tabs, panes or the recent folders.
//!
//! The app's folder is resolved as the app resolves it
//! (`crates/app/src/shared/data_dir.rs`): `$GENTLE_SHELL_GPUI_DATA_DIR`
//! when set, else the system's data folder (`dirs::data_dir`) and
//! `gentle-shell-gpui`: `%APPDATA%` on Windows, `~/Library/Application
//! Support` on macOS, `$XDG_DATA_HOME` or `~/.local/share` elsewhere. The
//! format is the app's `SavedState` (`crates/app/src/features/workspaces`).

use std::io::Read as _;
use std::path::{Path, PathBuf};

use serde_json::{Value, json};

/// The most workspaces answered; the rest of the list is left out.
const MOST: usize = 100;
/// The longest name answered, in characters; a longer one is cut.
const NAME_LIMIT: usize = 200;
/// The longest root answered, in bytes; a workspace with a longer one is
/// left out, since a cut path would name another folder.
const ROOT_LIMIT: usize = 4096;
/// The largest file read; a larger one reads as no workspaces.
const FILE_LIMIT: u64 = 4 * 1024 * 1024;

/// The icons a badge can show, as the app saves them (`BadgeIcon`).
const ICONS: [&str; 32] = [
    "folder",
    "code",
    "terminal",
    "globe",
    "bot",
    "brain",
    "rocket",
    "zap",
    "flame",
    "leaf",
    "database",
    "server",
    "cloud",
    "smartphone",
    "palette",
    "pen",
    "book",
    "music",
    "package",
    "shield",
    "sparkles",
    "star",
    "heart",
    "gem",
    "crown",
    "coffee",
    "gamepad",
    "flask",
    "atom",
    "bug",
    "puzzle",
    "cat",
];

/// The theme colors a badge can take, in the app's order (`BadgeColor::ALL`),
/// which the color a name picks depends on.
const COLORS: [&str; 8] = [
    "accent",
    "info",
    "teal",
    "success",
    "champagne",
    "warning",
    "danger",
    "purple",
];

/// The system, and its own data folder variable.
enum Platform {
    MacOs,
    /// `%APPDATA%`.
    Windows(Option<PathBuf>),
    /// `$XDG_DATA_HOME`.
    Unix(Option<PathBuf>),
}

/// The app's folder: `explicit` (`$GENTLE_SHELL_GPUI_DATA_DIR`), else the
/// platform's data folder and `gentle-shell-gpui`.
fn app_dir(
    explicit: Option<PathBuf>,
    platform: Platform,
    home: Option<PathBuf>,
) -> Option<PathBuf> {
    if let Some(dir) = explicit {
        return Some(dir);
    }
    let data = match platform {
        Platform::MacOs => home?.join("Library/Application Support"),
        Platform::Windows(roaming) => {
            roaming.or_else(|| home.map(|home| home.join("AppData").join("Roaming")))?
        }
        Platform::Unix(xdg) => match xdg.filter(|dir| dir.is_absolute()) {
            Some(dir) => dir,
            None => home?.join(".local/share"),
        },
    };
    Some(data.join("gentle-shell-gpui"))
}

/// This computer's desktop `workspaces.json`; none without a home folder.
pub fn file() -> Option<PathBuf> {
    app_folder().map(|dir| dir.join("workspaces.json"))
}

/// This computer's desktop app folder, where it keeps `workspaces.json`
/// and `favourite-folders.json`; none without a home folder.
pub fn app_folder() -> Option<PathBuf> {
    let var = |name| {
        std::env::var_os(name)
            .filter(|value| !value.is_empty())
            .map(PathBuf::from)
    };
    let platform = if cfg!(windows) {
        Platform::Windows(var("APPDATA"))
    } else if cfg!(target_os = "macos") {
        Platform::MacOs
    } else {
        Platform::Unix(var("XDG_DATA_HOME"))
    };
    app_dir(
        var("GENTLE_SHELL_GPUI_DATA_DIR"),
        platform,
        crate::paths::home(),
    )
}

/// The workspaces in `file`: none when it or its folder is missing, and
/// none, with a warning in the log, when it can't be read.
pub fn read(file: &Path) -> Vec<Value> {
    let mut text = String::new();
    let read = std::fs::File::open(file)
        .and_then(|opened| opened.take(FILE_LIMIT + 1).read_to_string(&mut text));
    let parsed = match read {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Vec::new(),
        Err(error) => Err(error.to_string()),
        Ok(length) if length as u64 > FILE_LIMIT => {
            Err(format!("it is larger than {FILE_LIMIT} bytes"))
        }
        Ok(_) => parse(&text),
    };
    parsed.unwrap_or_else(|why| {
        eprintln!(
            "phone access: the desktop's workspaces in {} do not read: {why}",
            file.display()
        );
        Vec::new()
    })
}

/// The workspaces of the app's `SavedState` in `text`, in its order: each
/// `{name, root, icon?, color}`. One without a name or a root, or with an
/// empty or blank one, is left out;
/// an icon or color this server doesn't know reads as unset, as in the app.
fn parse(text: &str) -> Result<Vec<Value>, String> {
    let state: Value = serde_json::from_str(text).map_err(|error| error.to_string())?;
    if !state.is_object() {
        return Err("it is not a JSON object".into());
    }
    let Some(workspaces) = state["workspaces"].as_array() else {
        return Ok(Vec::new());
    };
    Ok(workspaces.iter().filter_map(workspace).take(MOST).collect())
}

/// One saved workspace as the phone gets it.
fn workspace(saved: &Value) -> Option<Value> {
    let name = saved["name"]
        .as_str()
        .filter(|name| !name.trim().is_empty())?;
    let root = saved["root"]
        .as_str()
        .filter(|root| !root.trim().is_empty() && root.len() <= ROOT_LIMIT)?;
    let badge = &saved["badge"];
    let known = |list: &[&'static str], value: &Value| {
        value
            .as_str()
            .and_then(|value| list.iter().copied().find(|known| *known == value))
    };
    let color = known(&COLORS, &badge["color"]).unwrap_or_else(|| color_for_name(name));
    let mut answer = json!({
        "name": name.chars().take(NAME_LIMIT).collect::<String>(),
        "root": root,
        "color": color,
    });
    if let Some(icon) = known(&ICONS, &badge["icon"]) {
        answer["icon"] = icon.into();
    }
    Some(answer)
}

/// The color a workspace's name picks while none is chosen, as the app's
/// `BadgeColor::for_name` picks it.
fn color_for_name(name: &str) -> &'static str {
    let hash = name
        .bytes()
        .fold(5381u32, |h, b| h.wrapping_mul(33) ^ u32::from(b));
    COLORS[hash as usize % COLORS.len()]
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn the_desktop_folder_follows_the_platform_and_its_override() {
        let home = || Some(PathBuf::from("/home/me"));
        assert_eq!(
            app_dir(None, Platform::Unix(None), home()),
            Some("/home/me/.local/share/gentle-shell-gpui".into())
        );
        // Absolute on the system the test runs on: `/xdg` isn't on Windows.
        let xdg = if cfg!(windows) { "C:\\xdg" } else { "/xdg" };
        assert_eq!(
            app_dir(None, Platform::Unix(Some(xdg.into())), home()),
            Some(PathBuf::from(xdg).join("gentle-shell-gpui"))
        );
        // A relative XDG folder is ignored.
        assert_eq!(
            app_dir(None, Platform::Unix(Some("rel".into())), home()),
            Some("/home/me/.local/share/gentle-shell-gpui".into())
        );
        assert_eq!(
            app_dir(None, Platform::MacOs, home()),
            Some("/home/me/Library/Application Support/gentle-shell-gpui".into())
        );
        assert_eq!(
            app_dir(None, Platform::Windows(Some("/roaming".into())), home()),
            Some(PathBuf::from("/roaming").join("gentle-shell-gpui"))
        );
        assert_eq!(
            app_dir(None, Platform::Windows(None), home()),
            Some(PathBuf::from("/home/me/AppData/Roaming").join("gentle-shell-gpui"))
        );
        // GENTLE_SHELL_GPUI_DATA_DIR is the folder itself.
        assert_eq!(
            app_dir(Some("/copy".into()), Platform::MacOs, None),
            Some("/copy".into())
        );
        assert_eq!(app_dir(None, Platform::Unix(None), None), None);
    }

    /// The app's `BadgeColor::for_name` (crates/app/src/features/workspaces):
    /// the app has no test of its own for it, so these were worked out apart
    /// from this code (djb2 with xor over the name's UTF-8 bytes, modulo the
    /// eight colors in the app's order).
    #[test]
    fn a_workspace_without_a_chosen_color_gets_the_one_its_name_picks_in_the_app() {
        for (name, color) in [
            ("", "warning"),
            ("a", "champagne"),
            ("web", "warning"),
            ("gentle-shell-gpui", "info"),
            ("Configuración local", "accent"),
            ("ANIMATRONIC VIDEO", "success"),
        ] {
            assert_eq!(color_for_name(name), color, "{name:?}");
        }
    }

    #[test]
    fn workspaces_read_in_the_apps_order_with_their_badges() {
        let text = json!({
            "version": 1,
            "current": 1,
            "sidebar_width": 240.0,
            "workspaces": [
                {"name": "gentle-shell-gpui", "root": "E:\\Work\\gentle-shell-gpui",
                 "tabs": [{"layout": {"leaf": {"kind": "agent", "cwd": "E:\\Work"}}}],
                 "active_tab": 0, "last_active": 1765000000,
                 "badge": {"icon": "rocket", "color": "purple"}, "sidebar_expanded": false},
                {"name": "web", "root": "/home/me/web"},
                {"name": "a", "root": "/a", "badge": {"color": "teal"}},
                {"name": "b", "root": "/b", "badge": {"icon": "cat"}},
            ],
            "recent_folders": ["/secret"],
        })
        .to_string();
        assert_eq!(
            parse(&text).unwrap(),
            [
                json!({"name": "gentle-shell-gpui", "root": "E:\\Work\\gentle-shell-gpui",
                       "icon": "rocket", "color": "purple"}),
                json!({"name": "web", "root": "/home/me/web", "color": "warning"}),
                json!({"name": "a", "root": "/a", "color": "teal"}),
                json!({"name": "b", "root": "/b", "icon": "cat", "color": color_for_name("b")}),
            ]
        );
    }

    #[test]
    fn what_a_newer_app_or_a_damaged_entry_writes_is_dropped_not_an_error() {
        let text = json!({
            "future_key": {"x": 1},
            "workspaces": [
                // An icon or color this app doesn't know reads as unset, as
                // in the app.
                {"name": "web", "root": "/web", "badge": {"icon": "unicorn", "color": "ultraviolet"},
                 "new_field": true},
                {"name": "n", "root": "/n", "badge": {"icon": 3, "color": null}},
                {"name": "o", "root": "/o", "badge": "red"},
                // Without a name or a root, or not an object: skipped.
                {"root": "/no-name"},
                {"name": "no-root"},
                {"name": 5, "root": "/x"},
                {"name": "x", "root": ["/x"]},
                // An empty or blank name or root names nothing: skipped.
                {"name": "", "root": "/empty-name"},
                {"name": "blank-root", "root": "  "},
                {"name": "empty-root", "root": ""},
                "a string",
                null,
                {"name": "last", "root": "/last"},
            ],
        })
        .to_string();
        assert_eq!(
            parse(&text).unwrap(),
            [
                json!({"name": "web", "root": "/web", "color": "warning"}),
                json!({"name": "n", "root": "/n", "color": color_for_name("n")}),
                json!({"name": "o", "root": "/o", "color": color_for_name("o")}),
                json!({"name": "last", "root": "/last", "color": color_for_name("last")}),
            ]
        );
        // No list at all, or one of another kind: none.
        assert_eq!(parse("{}").unwrap(), Vec::<Value>::new());
        assert_eq!(
            parse(r#"{"workspaces": {"a": 1}}"#).unwrap(),
            Vec::<Value>::new()
        );
        // Not JSON, or not an object: a reason, never a panic.
        for corrupt in ["", "{", "not json", "[]", "7", "\"x\""] {
            assert!(parse(corrupt).is_err(), "{corrupt:?}");
        }
    }

    #[test]
    fn the_list_and_its_text_are_capped() {
        let long = "é".repeat(NAME_LIMIT + 50);
        let mut workspaces = vec![
            json!({"name": long, "root": "/long"}),
            json!({"name": "deep", "root": format!("/{}", "d".repeat(ROOT_LIMIT))}),
        ];
        workspaces.extend((0..MOST + 20).map(|n| json!({"name": format!("w{n}"), "root": "/w"})));
        let read = parse(&json!({"workspaces": workspaces}).to_string()).unwrap();
        assert_eq!(read.len(), MOST);
        // A name is cut on a character; a root too long to be whole is
        // dropped with its workspace, since a cut path would be another.
        assert_eq!(read[0]["name"], "é".repeat(NAME_LIMIT));
        assert_eq!(read[0]["color"], color_for_name(&long));
        assert_eq!(read[1]["name"], "w0");
        assert_eq!(read[MOST - 1]["name"], format!("w{}", MOST - 2));
    }

    fn scratch(name: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("gss-workspaces-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn a_missing_corrupt_or_oversized_file_reads_as_none() {
        let dir = scratch("read");
        let file = dir.join("workspaces.json");
        // Neither the file nor its folder.
        assert_eq!(read(&file), Vec::<Value>::new());
        assert_eq!(
            read(&dir.join("gone").join("workspaces.json")),
            Vec::<Value>::new()
        );
        std::fs::write(&file, r#"{"workspaces": [{"name": "w", "root": "/w"}]}"#).unwrap();
        assert_eq!(read(&file).len(), 1);
        // Changed on the desktop: the next read sees it.
        std::fs::write(&file, r#"{"workspaces": []}"#).unwrap();
        assert_eq!(read(&file), Vec::<Value>::new());
        std::fs::write(&file, "{\"workspaces\": [").unwrap();
        assert_eq!(read(&file), Vec::<Value>::new());
        let huge = format!(
            r#"{{"workspaces": [{{"name": "w", "root": "/w"}}], "pad": "{}"}}"#,
            "x".repeat(FILE_LIMIT as usize)
        );
        std::fs::write(&file, huge).unwrap();
        assert_eq!(read(&file), Vec::<Value>::new());
        // Nothing was written in the app's folder.
        let names: Vec<_> = std::fs::read_dir(&dir)
            .unwrap()
            .map(|entry| entry.unwrap().file_name())
            .collect();
        assert_eq!(names, ["workspaces.json"]);
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
