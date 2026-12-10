//! This computer's desktop theme on the phone (`GET /api/theme` and the
//! `theme` event of `GET /api/events` in `web.rs`): the theme chosen in
//! Gentle Shell Desktop, found as the app finds it
//! (`crates/app/src/shared/themes.rs`, `pick_default` and `load_catalog`)
//! and resolved into the phone's colour tokens
//! (`gentle_core::phone_theme`). Only read, never written.
//!
//! The name: the app's `settings.json` `theme`, then Pi's
//! `<agent>/settings.json` `theme`, then Gentleman-Cute; the first one a
//! theme is found for. The theme of that name, the first of: Gentle Shell's
//! own (copies built in, as the app's), the user's in Pi's
//! `<agent>/themes/` and in the app's `<app folder>/themes/`, then the
//! examples the app ships. Not here: the terminal schemes built into the
//! app (Dracula, Nord…), and an installed gentle-pi's themes the app has no
//! copy of; a desktop theme among them answers the next name, with a
//! `note`.

use std::borrow::Cow;
use std::io::Read as _;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

use gentle_core::phone_theme::{self, DEFAULT_THEME};
use serde_json::{Map, Value, json};

/// Gentle Shell's own themes, as the app builds them in (`themes::EMBEDDED`).
const GENTLE: &[&str] = &[
    include_str!("../../app/themes/Gentleman-Cute.json"),
    include_str!("../../app/themes/Gentleman-Sexy.json"),
    include_str!("../../app/themes/Gentle.json"),
    include_str!("../../app/themes/Studio.json"),
    include_str!("../../app/themes/Studio-Light.json"),
    include_str!("../../app/themes/Clay.json"),
    include_str!("../../app/themes/Clay-Light.json"),
];

/// The example themes the app ships (`themes::EXAMPLES`); their scenes are
/// not read.
const EXAMPLES: &[&str] = &[
    include_str!("../../app/themes/examples/aurora.json"),
    include_str!("../../app/themes/examples/petals.json"),
    include_str!("../../app/themes/examples/moonlit.json"),
    include_str!("../../app/themes/examples/koi-pond.json"),
    include_str!("../../app/themes/examples/sakura-dusk.json"),
    include_str!("../../app/themes/examples/neon-rain.json"),
    include_str!("../../app/themes/examples/jellyfish.json"),
    include_str!("../../app/themes/examples/lantern-night.json"),
    include_str!("../../app/themes/examples/fireflies.json"),
    include_str!("../../app/themes/examples/snow-cabin.json"),
    include_str!("../../app/themes/examples/star-voyage.json"),
    include_str!("../../app/themes/examples/honu-lagoon.json"),
    include_str!("../../app/themes/examples/cloud-drift.json"),
    include_str!("../../app/themes/examples/rosefall.json"),
    include_str!("../../app/themes/examples/rosefall-pink.json"),
    include_str!("../../app/themes/examples/heavy-rain-forest.json"),
    include_str!("../../app/themes/examples/tube-amp.json"),
    include_str!("../../app/themes/examples/context-rain.json"),
    include_str!("../../app/themes/examples/egdev-pulso.json"),
    include_str!("../../app/themes/examples/panda.json"),
];

/// The largest settings file read; a larger one chooses nothing.
const SETTINGS_LIMIT: u64 = 4 * 1024 * 1024;
/// The largest theme file read (a shared theme carries its picture); a
/// larger one is skipped.
const THEME_LIMIT: u64 = 16 * 1024 * 1024;

/// Each file a change of theme touches, with its size and when it changed:
/// the two settings files and the files of the two themes folders.
pub type Stamp = Vec<(PathBuf, u64, Option<SystemTime>)>;

/// Where this computer keeps what its desktop theme is read from.
#[derive(Debug, Clone, Default)]
pub struct Places {
    /// The app's `settings.json`.
    pub settings: Option<PathBuf>,
    /// The app's own themes folder.
    pub app_themes: Option<PathBuf>,
    /// Pi's agent folder: its `settings.json` and `themes/`.
    pub agent: Option<PathBuf>,
}

impl Places {
    /// This computer's: the app folder `workspaces.rs` finds, and Pi's agent
    /// folder as the app resolves it.
    pub fn this_computer() -> Self {
        let app = crate::workspaces::app_folder();
        Self {
            settings: app.as_ref().map(|dir| dir.join("settings.json")),
            app_themes: app.map(|dir| dir.join("themes")),
            agent: Some(pi_rpc::resolve_homes().agent),
        }
    }

    fn pi_themes(&self) -> Option<PathBuf> {
        self.agent.as_ref().map(|agent| agent.join("themes"))
    }

    /// The settings files the name is read from, in order.
    fn settings_files(&self) -> [Option<PathBuf>; 2] {
        [
            self.settings.clone(),
            self.agent.as_ref().map(|agent| agent.join("settings.json")),
        ]
    }

    /// What the theme is read from now, cheaply: a change of choice or of a
    /// theme file changes it.
    pub fn stamp(&self) -> Stamp {
        let mut stamp: Stamp = self
            .settings_files()
            .into_iter()
            .flatten()
            .map(|file| {
                let meta = std::fs::metadata(&file).ok();
                let size = meta.as_ref().map_or(0, std::fs::Metadata::len);
                let changed = meta.and_then(|meta| meta.modified().ok());
                (file, size, changed)
            })
            .collect();
        for dir in [self.pi_themes(), self.app_themes.clone()]
            .into_iter()
            .flatten()
        {
            let Ok(entries) = std::fs::read_dir(&dir) else {
                continue;
            };
            let mut files: Stamp = entries
                .flatten()
                .filter_map(|entry| {
                    let meta = entry.metadata().ok().filter(std::fs::Metadata::is_file)?;
                    Some((entry.path(), meta.len(), meta.modified().ok()))
                })
                .collect();
            files.sort();
            stamp.extend(files);
        }
        stamp
    }
}

/// The desktop theme as the phone takes it: `{name, light, vars}`, `vars`
/// the phone's colour tokens by name, and a `note` when the desktop's
/// choice is not one the phone can show.
pub fn current(places: &Places) -> Value {
    let chosen: Vec<String> = places
        .settings_files()
        .into_iter()
        .flatten()
        .filter_map(|file| theme_key(&file))
        .collect();
    let theme = chosen
        .iter()
        .map(String::as_str)
        .chain([DEFAULT_THEME])
        .find_map(|name| find(places, name))
        .expect("Gentleman-Cute is built in");
    let vars: Map<String, Value> = theme
        .css_vars()
        .into_iter()
        .chain(theme.scene_vars())
        .map(|(name, value)| (name.to_string(), value.into()))
        .collect();
    let mut answer = json!({"name": theme.name, "light": theme.light, "vars": vars});
    if let Some(wanted) = chosen.first().filter(|name| !same_name(name, &theme.name)) {
        answer["note"] = format!(
            "the desktop's theme {wanted:?} is not one the phone can show; it shows {:?}",
            theme.name
        )
        .into();
    }
    answer
}

/// The settings file's `theme`, when it reads and names one.
fn theme_key(file: &Path) -> Option<String> {
    let value: Value = serde_json::from_str(&read(file, SETTINGS_LIMIT)?).ok()?;
    let name = value.get("theme")?.as_str()?.trim();
    (!name.is_empty()).then(|| name.to_string())
}

/// `file`'s text, when it reads and is at most `limit` bytes.
fn read(file: &Path, limit: u64) -> Option<String> {
    let mut text = String::new();
    let length = std::fs::File::open(file)
        .and_then(|opened| opened.take(limit + 1).read_to_string(&mut text))
        .ok()?;
    (length as u64 <= limit).then_some(text)
}

/// Names compare trimmed and without ASCII letter case, as the app's.
fn same_name(a: &str, b: &str) -> bool {
    a.trim().eq_ignore_ascii_case(b.trim())
}

/// The theme named `name`, the first in the app's order; each text with
/// whether it is one of the app's own themes (whose top-level colours count).
fn find(places: &Places, name: &str) -> Option<phone_theme::PhoneTheme> {
    let built_in = |texts: &'static [&'static str], app: bool| {
        texts.iter().map(move |text| (Cow::Borrowed(*text), app))
    };
    built_in(GENTLE, false)
        .chain(folder(places.pi_themes(), &["json"]).map(|text| (Cow::Owned(text), false)))
        .chain(
            folder(places.app_themes.clone(), &["json", "gentletheme"])
                .map(|text| (Cow::Owned(text), true)),
        )
        .chain(built_in(EXAMPLES, true))
        .find(|(text, _)| phone_theme::name_of(text).is_some_and(|found| same_name(&found, name)))
        .and_then(|(text, app)| phone_theme::resolve(&text, app))
}

/// The texts of the files in `dir` with one of `extensions`, read only as
/// they are asked for; unreadable ones are skipped.
fn folder(
    dir: Option<PathBuf>,
    extensions: &'static [&'static str],
) -> impl Iterator<Item = String> {
    dir.and_then(|dir| std::fs::read_dir(dir).ok())
        .into_iter()
        .flatten()
        .flatten()
        .map(|entry| entry.path())
        .filter(move |path| {
            path.extension()
                .is_some_and(|extension| extensions.iter().any(|known| extension == *known))
        })
        .filter_map(|path| read(&path, THEME_LIMIT))
}

#[cfg(test)]
mod tests {
    use std::path::Path;

    use serde_json::json;

    use super::*;

    /// A scratch app folder and Pi agent folder, removed when dropped.
    struct Computer {
        dir: PathBuf,
        places: Places,
    }

    impl Computer {
        fn new(name: &str) -> Self {
            let dir = std::env::temp_dir().join(format!("gss-theme-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            for folder in ["app/themes", "agent/themes"] {
                std::fs::create_dir_all(dir.join(folder)).unwrap();
            }
            let places = Places {
                settings: Some(dir.join("app/settings.json")),
                app_themes: Some(dir.join("app/themes")),
                agent: Some(dir.join("agent")),
            };
            Self { dir, places }
        }

        fn write(&self, file: &str, text: &str) {
            std::fs::write(self.dir.join(file), text).unwrap();
        }

        fn choose(&self, settings: &str, theme: &str) {
            self.write(
                settings,
                &json!({"theme": theme, "transparency": 0.3}).to_string(),
            );
        }

        /// The name the phone gets, and its note.
        fn shown(&self) -> (String, Option<String>) {
            let answer = current(&self.places);
            (
                answer["name"].as_str().unwrap().to_string(),
                answer["note"].as_str().map(str::to_string),
            )
        }

        /// Every file under the scratch folder with its contents.
        fn files(&self) -> Vec<(PathBuf, Vec<u8>)> {
            fn walk(dir: &Path, found: &mut Vec<(PathBuf, Vec<u8>)>) {
                for entry in std::fs::read_dir(dir).unwrap().flatten() {
                    let path = entry.path();
                    if path.is_dir() {
                        walk(&path, found);
                    } else {
                        found.push((path.clone(), std::fs::read(&path).unwrap()));
                    }
                }
            }
            let mut found = Vec::new();
            walk(&self.dir, &mut found);
            found.sort();
            found
        }
    }

    impl Drop for Computer {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    const APP: &str = "app/settings.json";
    const PI: &str = "agent/settings.json";

    #[test]
    fn the_desktops_choice_then_pis_then_gentleman_cute() {
        let pc = Computer::new("order");
        // Nothing chosen anywhere, or no settings at all.
        assert_eq!(pc.shown(), ("Gentleman-Cute".into(), None));
        pc.choose(PI, "Gentle");
        assert_eq!(pc.shown(), ("Gentle".into(), None));
        // The app's own choice wins, matched as the app matches names.
        pc.choose(APP, " egdev pulso ");
        assert_eq!(pc.shown(), ("EGDEV Pulso".into(), None));
        // A blank choice, or a file that is not JSON, chooses nothing.
        pc.choose(APP, "  ");
        assert_eq!(pc.shown(), ("Gentle".into(), None));
        pc.write(APP, "{");
        assert_eq!(pc.shown(), ("Gentle".into(), None));
    }

    #[test]
    fn a_theme_the_phone_does_not_have_falls_through_with_a_note() {
        let pc = Computer::new("unknown");
        // The app's built-in terminal schemes are not theme files.
        pc.choose(APP, "Dracula");
        assert_eq!(
            pc.shown(),
            (
                "Gentleman-Cute".into(),
                Some(
                    "the desktop's theme \"Dracula\" is not one the phone can show; it shows \
                     \"Gentleman-Cute\""
                        .into()
                )
            )
        );
        pc.choose(PI, "Clay");
        assert_eq!(pc.shown().0, "Clay");
        assert!(pc.shown().1.unwrap().contains("\"Dracula\""));
    }

    #[test]
    fn the_answer_is_the_phones_tokens_and_whether_the_theme_is_light() {
        let pc = Computer::new("answer");
        pc.choose(APP, "Studio Light");
        let answer = current(&pc.places);
        assert_eq!(answer["name"], "Studio Light");
        assert_eq!(answer["light"], true);
        assert_eq!(answer["vars"]["--bg"], "#f7f6f3");
        assert_eq!(answer["vars"]["--edge"], "rgb(0 0 0 / 0.14)");
        // With its still scene's 15, turned light.
        assert_eq!(answer["vars"].as_object().unwrap().len(), 25 + 15);
        assert_eq!(answer["vars"]["--scene-edge"], "#000000");
        assert_eq!(answer["vars"]["--scene-vignette"], "#ffffff");
        pc.choose(APP, "EGDEV Pulso");
        let answer = current(&pc.places);
        assert_eq!(answer["light"], false);
        assert_eq!(answer["vars"]["--petal"], "#ff7390");
        assert_eq!(answer["vars"]["--raised"], "rgb(53 18 28 / 0.804)");
        assert_eq!(answer["vars"]["--sky-1"], "#060103");
        assert_eq!(answer["vars"]["--scene-neon"], "#ff0036");
        // A theme that names none of its colours sends no scene: the phone
        // keeps its own.
        pc.write("app/themes/bare.json", r#"{"name": "Bare"}"#);
        pc.choose(APP, "Bare");
        let answer = current(&pc.places);
        assert_eq!(answer["name"], "Bare");
        assert_eq!(answer["vars"].as_object().unwrap().len(), 25);
    }

    /// The user's themes: Pi's folder (Pi's format only), then the app's
    /// (`*.json` and shared `*.gentletheme`, which may use the app's
    /// top-level shape); Gentle Shell's own names stay its own, and a user
    /// theme takes an example's name.
    #[test]
    fn custom_themes_are_found_in_pis_folder_and_the_apps() {
        let pc = Computer::new("custom");
        let paper =
            r##"{"name": "Paper", "bg": "#ffffff", "text": "#111111", "accent": "#0000ff"}"##;
        pc.write("app/themes/paper.gentletheme", paper);
        pc.choose(APP, "paper");
        let answer = current(&pc.places);
        assert_eq!(
            (answer["name"].as_str(), answer["light"].as_bool()),
            (Some("Paper"), Some(true))
        );
        assert_eq!(answer["vars"]["--bg"], "#ffffff");
        // The same file in Pi's folder: Pi's format has no top-level colours.
        pc.write("agent/themes/paper.json", paper);
        let answer = current(&pc.places);
        assert_eq!(answer["light"], false);
        assert_eq!(answer["vars"]["--bg"], "#0e0e11");
        // Not a theme, or another kind of file: skipped.
        pc.write(
            "agent/themes/broken.json",
            r##"{"name": "Broken", "vars": "##,
        );
        pc.write("agent/themes/notes.txt", r##"{"name": "Notes"}"##);
        pc.choose(APP, "Notes");
        assert_eq!(pc.shown().0, "Gentleman-Cute");
        pc.choose(APP, "Broken");
        assert_eq!(pc.shown().0, "Gentleman-Cute");
        // Gentle Shell's own theme keeps its name; an example gives way.
        pc.write(
            "app/themes/cute.json",
            r##"{"name": "Gentleman-Cute", "bg": "#ffffff"}"##,
        );
        pc.write(
            "app/themes/pulso.json",
            r##"{"name": "EGDEV Pulso", "bg": "#ffffff"}"##,
        );
        pc.choose(APP, "Gentleman-Cute");
        assert_eq!(current(&pc.places)["light"], false);
        pc.choose(APP, "EGDEV Pulso");
        assert_eq!(current(&pc.places)["light"], true);
    }

    #[test]
    fn reading_the_theme_writes_nothing() {
        let pc = Computer::new("read-only");
        pc.choose(APP, "Clay");
        pc.choose(PI, "Gentle");
        pc.write("app/themes/mine.json", r##"{"name": "Mine"}"##);
        let before = pc.files();
        let _ = current(&pc.places);
        let _ = pc.places.stamp();
        assert_eq!(pc.files(), before);
    }

    #[test]
    fn the_stamp_changes_with_the_choice_and_the_theme_files() {
        let pc = Computer::new("stamp");
        let first = pc.places.stamp();
        assert_eq!(pc.places.stamp(), first, "nothing changed");
        pc.choose(APP, "Clay");
        let chosen = pc.places.stamp();
        assert_ne!(chosen, first);
        pc.choose(PI, "Gentle");
        let pi = pc.places.stamp();
        assert_ne!(pi, chosen);
        pc.write("agent/themes/mine.json", r##"{"name": "Mine"}"##);
        let added = pc.places.stamp();
        assert_ne!(added, pi);
        pc.write("app/themes/mine.json", r##"{"name": "Mine!"}"##);
        assert_ne!(pc.places.stamp(), added);
    }
}
