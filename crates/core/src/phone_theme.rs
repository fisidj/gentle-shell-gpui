//! The desktop theme as the phone's colour tokens (`crates/server/web/app.css`
//! `:root`), for `gentle-shell-server` to send the phone the theme chosen in
//! the desktop app on that computer.
//!
//! A theme file (Pi's format: `vars` and `colors`; the app's own themes may
//! also put `bg`, `text` and `accent` at the top) is resolved as the app
//! resolves it: its roles as `themes::parse_pi_theme` reads them, then the UI
//! roles as `ui::Palette::new` makes them (crates/app/src/shared), at the
//! default glass of macOS and Windows (transparency 0.6, blur 0, opacity 0,
//! `themes::Glass::DEFAULT`). The app's crate links GPUI, so the formulas
//! are copied here; the tests keep them in step: every Gentle Shell theme
//! must draw `docs/design-tokens.svg` (generated from `Palette::new` and
//! checked on every pull request) and EGDEV Pulso the phone's own tokens.
//! A theme's backdrop (`background`) is not read: the phone keeps its own.

use serde_json::Value;

use crate::contrast::{AA_TEXT, AA_UI, Rgb, WORST_BACKDROPS, readable};
use crate::design_board::{Swatch, Tokens};

/// The theme the app falls back to when nothing else is chosen
/// (`themes::DEFAULT_THEME`).
pub const DEFAULT_THEME: &str = "Gentleman-Cute";

/// How much shows through the glass by default (`themes::DEFAULT_TRANSPARENCY`
/// on macOS and Windows).
const TRANSPARENCY: f32 = 0.6;

/// How much of a glass text area ink is made to read over
/// (`ui::INK_COVERAGE`).
const INK_COVERAGE: f64 = 0.92;

/// How strong the panels' neutral edge is (`panel_borders::NEUTRAL_ALPHA`).
const EDGE_ALPHA: f32 = 0.14;

/// A theme's roles as the desktop resolves them at the default glass.
#[derive(Debug, Clone, PartialEq)]
pub struct PhoneTheme {
    pub name: String,
    pub light: bool,
    /// `"solid": true`: every surface opaque.
    pub solid: bool,
    /// The theme's background.
    pub bg: u32,
    /// The window's ground (`Palette::window_bg`).
    pub window: Swatch,
    /// The roles named as the app's `ui` functions are.
    pub tokens: Tokens,
    /// Text selection (`Palette::selection`).
    pub selection: Swatch,
}

/// The theme's `name`, trimmed; none when the text is not a JSON object with
/// a name, as the app skips such a file.
pub fn name_of(text: &str) -> Option<String> {
    let value: Value = serde_json::from_str(text).ok()?;
    let name = value.get("name")?.as_str()?.trim();
    (!name.is_empty()).then(|| name.to_string())
}

/// The theme in `text`, or none when it is no theme (see [`name_of`]).
/// `app`: one of the app's own themes (its themes folder and the examples it
/// ships), whose top-level `bg`, `text` and `accent` count.
pub fn resolve(text: &str, app: bool) -> Option<PhoneTheme> {
    let theme = Theme::parse(text, app)?;
    Some(theme.palette())
}

impl PhoneTheme {
    /// The phone's colour tokens, as app.css names them: `#rrggbb`, or
    /// `rgb(r g b / alpha)` for glass.
    pub fn css_vars(&self) -> Vec<(&'static str, String)> {
        let t = &self.tokens;
        let edge = if self.light { 0x000000 } else { 0xffffff };
        vec![
            ("--bg", format!("#{:06x}", self.bg)),
            ("--fg", css(t.fg)),
            ("--muted", css(t.muted)),
            ("--faint", css(t.faint)),
            ("--petal", css(t.accent)),
            ("--petal-active", css(t.petal_active)),
            ("--on-accent", css(t.on_accent)),
            ("--raised", css(t.raised)),
            ("--warning", css(t.warning)),
            ("--success", css(t.success)),
            ("--info", css(t.info)),
            ("--error", css(t.danger)),
            ("--champagne", css(t.champagne)),
            ("--purple", css(t.purple)),
            ("--teal", css(t.teal)),
            ("--window", css(t.screen_bg)),
            ("--popover", css(t.popover_bg)),
            ("--panel", css(t.panel)),
            ("--surface", css(t.surface)),
            ("--hover", css(t.surface_hover)),
            ("--well", css(t.well)),
            ("--border", css(t.border)),
            ("--border-strong", css(t.border_strong)),
            (
                "--edge",
                css(Swatch {
                    rgb: edge,
                    alpha: EDGE_ALPHA,
                }),
            ),
            ("--selection", css(self.selection)),
        ]
    }
}

/// `#rrggbb` when opaque, else `rgb(r g b / alpha)` with the alpha to three
/// decimals.
fn css(swatch: Swatch) -> String {
    if swatch.alpha >= 1. {
        return format!("#{:06x}", swatch.rgb);
    }
    let alpha = format!("{:.3}", swatch.alpha);
    let alpha = alpha.trim_end_matches('0').trim_end_matches('.');
    let [r, g, b] = [16, 8, 0].map(|shift| (swatch.rgb >> shift) & 0xff);
    format!("rgb({r} {g} {b} / {alpha})")
}

// ── The theme file (themes::parse_pi_theme) ──────────────────────────────

/// The roles of a theme file the UI roles are made from (`themes::Theme`).
struct Theme {
    name: String,
    light: bool,
    solid: bool,
    bg: u32,
    fg: u32,
    muted: u32,
    faint: u32,
    accent: u32,
    accent_active: u32,
    raised: u32,
    border: u32,
    heading: u32,
    info: u32,
    success: u32,
    danger: u32,
    warning: u32,
    selection: u32,
}

/// Linear blend of two `0xRRGGBB` colors: `t = 0` is `a`, `t = 1` is `b`
/// (`themes::mix`).
fn mix(a: u32, b: u32, t: f32) -> u32 {
    let channel = |shift: u32| {
        let x = ((a >> shift) & 0xff) as f32;
        let y = ((b >> shift) & 0xff) as f32;
        ((x + (y - x) * t).round().clamp(0., 255.) as u32) << shift
    };
    channel(16) | channel(8) | channel(0)
}

/// Good enough to tell light from dark (`themes::luminance`).
fn luminance(c: u32) -> f32 {
    let r = ((c >> 16) & 0xff) as f32 / 255.;
    let g = ((c >> 8) & 0xff) as f32 / 255.;
    let b = (c & 0xff) as f32 / 255.;
    0.2126 * r + 0.7152 * g + 0.0722 * b
}

/// xterm's default 256-color table (`themes::xterm256`).
fn xterm256(index: u8) -> u32 {
    const BASE: [u32; 16] = [
        0x000000, 0xcd0000, 0x00cd00, 0xcdcd00, 0x0000ee, 0xcd00cd, 0x00cdcd, 0xe5e5e5, 0x7f7f7f,
        0xff0000, 0x00ff00, 0xffff00, 0x5c5cff, 0xff00ff, 0x00ffff, 0xffffff,
    ];
    match index {
        0..=15 => BASE[index as usize],
        16..=231 => {
            let i = index - 16;
            let level = |v: u8| if v == 0 { 0 } else { 55 + v as u32 * 40 };
            (level(i / 36) << 16) | (level((i / 6) % 6) << 8) | level(i % 6)
        }
        232..=255 => {
            let v = 8 + (index - 232) as u32 * 10;
            (v << 16) | (v << 8) | v
        }
    }
}

fn parse_hex(text: &str) -> Option<u32> {
    let hex = text.strip_prefix('#')?;
    match hex.len() {
        6 => u32::from_str_radix(hex, 16).ok(),
        3 => {
            let v = u32::from_str_radix(hex, 16).ok()?;
            let (r, g, b) = ((v >> 8) & 0xf, (v >> 4) & 0xf, v & 0xf);
            Some(((r * 0x11) << 16) | ((g * 0x11) << 8) | (b * 0x11))
        }
        _ => None,
    }
}

/// A color value: a hex color, a 256-color index, or a var naming one.
fn resolve_color(value: &Value, vars: &Value, depth: u8) -> Option<u32> {
    match value {
        Value::Number(n) => n.as_u64().filter(|i| *i < 256).map(|i| xterm256(i as u8)),
        Value::String(s) if s.starts_with('#') => parse_hex(s),
        Value::String(s) if !s.is_empty() && depth < 8 => {
            resolve_color(vars.get(s.as_str())?, vars, depth + 1)
        }
        _ => None,
    }
}

/// The blue of the hand-tuned terminal tables of Gentle Shell's own themes
/// (`themes::gentle_ansi`, entry 4), which a theme by that name without a
/// blue of its own takes for `info`.
fn gentle_blue(name: &str) -> Option<u32> {
    Some(match name {
        "Gentleman-Cute" | "Gentleman-Sexy" => 0xa9c7ee,
        "Gentle" => 0x7fb4ca,
        "Studio" => 0x7c9cbf,
        "Studio Light" => 0x3f6a9a,
        "Clay" => 0x9fb3c8,
        "Clay Light" => 0x4a6d8c,
        _ => return None,
    })
}

impl Theme {
    fn parse(text: &str, app: bool) -> Option<Self> {
        let value: Value = serde_json::from_str(text).ok()?;
        let name = value.get("name")?.as_str()?.trim();
        if name.is_empty() {
            return None;
        }
        let vars = value.get("vars").cloned().unwrap_or(Value::Null);
        let colors = value.get("colors").cloned().unwrap_or(Value::Null);
        let export = value.get("export").cloned().unwrap_or(Value::Null);
        let color = |key: &str| colors.get(key).and_then(|v| resolve_color(v, &vars, 0));
        let var = |key: &str| vars.get(key).and_then(|v| resolve_color(v, &vars, 0));
        let top = |key: &str| {
            app.then(|| value.get(key).and_then(|v| resolve_color(v, &vars, 0)))
                .flatten()
        };

        let fg_guess = color("text").or_else(|| top("text"));
        let bg = export
            .get("pageBg")
            .and_then(|v| resolve_color(v, &vars, 0))
            .or_else(|| var("bg"))
            .or_else(|| top("bg"));
        let light = match (bg, fg_guess) {
            (Some(bg), _) => luminance(bg) > 0.5,
            (None, Some(fg)) => luminance(fg) < 0.5,
            (None, None) => false,
        };
        let bg = bg.unwrap_or(if light { 0xffffff } else { 0x0e0e11 });
        let fg = fg_guess.unwrap_or(if light { 0x1f2328 } else { 0xe6e6e6 });
        let accent = color("accent").or_else(|| top("accent")).unwrap_or(fg);
        let warning = color("warning").unwrap_or(0xe5c07b);
        // `parse_pi_theme`'s `info`: `vars.blue`, else `syntaxFunction`, else
        // the terminal table's blue, which is the Gentle table's for those
        // names and otherwise `syntaxFunction` or the accent.
        let info = var("blue")
            .or_else(|| color("syntaxFunction"))
            .or_else(|| gentle_blue(name))
            .unwrap_or(accent);
        Some(Self {
            name: name.to_string(),
            light,
            solid: value.get("solid").and_then(Value::as_bool).unwrap_or(false),
            bg,
            fg,
            muted: color("muted").unwrap_or_else(|| mix(fg, bg, 0.35)),
            faint: color("dim").unwrap_or_else(|| mix(fg, bg, 0.55)),
            accent,
            accent_active: color("borderAccent")
                .filter(|c| *c != accent)
                .unwrap_or_else(|| mix(accent, fg, 0.3)),
            raised: color("userMessageBg").unwrap_or_else(|| mix(bg, accent, 0.14)),
            border: color("border").unwrap_or_else(|| mix(bg, fg, 0.25)),
            heading: color("toolTitle")
                .or_else(|| color("mdHeading"))
                .unwrap_or(warning),
            info,
            success: color("success").unwrap_or(0x8ccf7e),
            danger: color("error").unwrap_or(0xe06c75),
            warning,
            selection: color("selectedBg").unwrap_or_else(|| mix(bg, accent, 0.25)),
        })
    }

    // ── The UI roles (ui::Palette::new) ───────────────────────────────────

    /// `ui::Palette::new(self, Glass::DEFAULT)`: never OLED (no theme file
    /// is), opaque only when solid (`gentle_core::glass::opaque` at 0.6).
    fn palette(&self) -> PhoneTheme {
        let t = self;
        let clear = TRANSPARENCY;
        let fade = |solid: f32, floor: f32| solid - (solid - floor) * clear;
        let opaque = t.solid;
        let tint = mix(t.fg, t.accent, 0.6);
        let tinted = |amount: f32| mix(t.bg, tint, amount);
        let accent_deep = mix(t.accent, t.bg, 0.2);

        let window_c = mix(t.bg, t.fg, 0.03);
        let panel_c = tinted(0.045);
        let surface_c = tinted(0.09);
        let hover_c = tinted(0.15);
        let raised_c = t.raised;
        let well_c = if t.light {
            mix(t.bg, t.fg, 0.035)
        } else {
            tinted(0.02)
        };
        let popover_c = tinted(0.065);
        let screen_c = tinted(0.055);

        let worst = WORST_BACKDROPS.map(Rgb::hex);
        let coverage = if opaque { 1. } else { INK_COVERAGE };
        let mut backings: Vec<Rgb> = [popover_c, screen_c].map(Rgb::hex).to_vec();
        for c in [panel_c, surface_c, hover_c, raised_c, well_c] {
            backings.extend(worst.map(|under| Rgb::hex(c).over(coverage, under)));
        }
        let ink = |hex: u32, target: f64| readable(Rgb::hex(hex), &backings, target).to_hex();
        let fg = ink(t.fg, AA_TEXT);
        let muted = ink(t.muted, AA_TEXT);
        let accent = ink(t.accent, AA_TEXT);
        let faint = ink(t.faint, AA_UI);
        let info = ink(t.info, AA_UI);
        let success = ink(t.success, AA_UI);
        let danger = ink(t.danger, AA_UI);
        let warning = ink(t.warning, AA_UI);
        let input = ink(t.border, AA_UI);
        let on_accent = readable(
            Rgb::hex(if t.light {
                0xffffff
            } else {
                mix(t.bg, t.accent, 0.08)
            }),
            &[Rgb::hex(accent)],
            AA_TEXT,
        )
        .to_hex();

        let window_a = if opaque {
            1.
        } else {
            fade(if t.light { 0.92 } else { 0.9 }, 0.3)
        };
        // Opacity is 0 by default: a text area keeps the transparency's fade.
        let text_alpha = |faded: f32| if opaque { 1. } else { faded };
        let solid = |hex| swatch(hex, 1.);
        let border_a = if t.solid {
            1.
        } else if t.light {
            0.8
        } else {
            0.69
        };
        PhoneTheme {
            name: t.name.clone(),
            light: t.light,
            solid: t.solid,
            bg: t.bg,
            window: swatch(window_c, window_a),
            tokens: Tokens {
                fg: solid(fg),
                muted: solid(muted),
                faint: solid(faint),
                accent: solid(accent),
                on_accent: solid(on_accent),
                petal: solid(accent),
                petal_active: solid(t.accent_active),
                champagne: solid(t.heading),
                info: solid(info),
                success: solid(success),
                danger: solid(danger),
                warning: solid(warning),
                purple: with_hue(info, 275.),
                teal: with_hue(info, 172.),
                panel: swatch(panel_c, text_alpha(fade(0.93, 0.16))),
                surface: swatch(surface_c, text_alpha(fade(0.94, 0.4))),
                surface_hover: swatch(hover_c, text_alpha(fade(0.96, 0.55))),
                raised: swatch(raised_c, text_alpha(fade(0.96, 0.7))),
                well: swatch(well_c, text_alpha(fade(0.92, 0.45))),
                screen_bg: solid(screen_c),
                popover_bg: solid(popover_c),
                backdrop: swatch(0x000000, if t.light { 0.25 } else { 0.44 }),
                border: swatch(tinted(0.2), border_a),
                border_strong: solid(t.border),
                input: solid(input),
            },
            selection: swatch(mix(t.selection, accent_deep, 0.5), 0.6),
        }
    }
}

// ── GPUI's colors (gpui `Rgba` and `Hsla`) ───────────────────────────────

/// `hex` as GPUI's `Hsla` holds it (`rgb(hex).into()`): hue, saturation and
/// lightness, each 0–1.
fn hsl(hex: u32) -> [f32; 3] {
    let [_, r, g, b] = hex.to_be_bytes().map(|b| f32::from(b) / 255.0);
    let max = r.max(g.max(b));
    let min = r.min(g.min(b));
    let delta = max - min;
    let l = (max + min) / 2.0;
    let s = if l == 0.0 || l == 1.0 {
        0.0
    } else if l < 0.5 {
        delta / (2.0 * l)
    } else {
        delta / (2.0 - 2.0 * l)
    };
    let h = if delta == 0.0 {
        0.0
    } else if max == r {
        ((g - b) / delta).rem_euclid(6.0) / 6.0
    } else if max == g {
        ((b - r) / delta + 2.0) / 6.0
    } else {
        ((r - g) / delta + 4.0) / 6.0
    };
    [h, s, l]
}

/// GPUI's `Hsla` back to its channels (`Rgba::from(Hsla)`), as the board
/// reads a palette color.
fn swatch_hsl([h, s, l]: [f32; 3], alpha: f32) -> Swatch {
    let c = (1.0 - (2.0 * l - 1.0).abs()) * s;
    let x = c * (1.0 - ((h * 6.0) % 2.0 - 1.0).abs());
    let m = l - c / 2.0;
    let (cm, xm) = (c + m, x + m);
    let (r, g, b) = match (h * 6.0).floor() as i32 {
        0 | 6 => (cm, xm, m),
        1 => (xm, cm, m),
        2 => (m, cm, xm),
        3 => (m, xm, cm),
        4 => (xm, m, cm),
        _ => (cm, m, xm),
    };
    Swatch::from_unit(r, g, b, alpha)
}

/// `ui::color(hex, alpha)` as its channels.
fn swatch(hex: u32, alpha: f32) -> Swatch {
    swatch_hsl(hsl(hex), alpha)
}

/// `ui::with_hue`: `hex` turned to `degrees` of hue, its saturation and
/// lightness kept.
fn with_hue(hex: u32, degrees: f32) -> Swatch {
    let [_, s, l] = hsl(hex);
    swatch_hsl([degrees / 360., s, l], 1.)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::design_board::{self, Board, GlassValues, Surfaces, ThemeTokens};

    const PULSO: &str = include_str!("../../app/themes/examples/egdev-pulso.json");
    /// The themes `docs/design-tokens.svg` shows, in its order (the app's
    /// `themes::EMBEDDED`).
    const GENTLE: [&str; 7] = [
        include_str!("../../app/themes/Gentleman-Cute.json"),
        include_str!("../../app/themes/Gentleman-Sexy.json"),
        include_str!("../../app/themes/Gentle.json"),
        include_str!("../../app/themes/Studio.json"),
        include_str!("../../app/themes/Studio-Light.json"),
        include_str!("../../app/themes/Clay.json"),
        include_str!("../../app/themes/Clay-Light.json"),
    ];

    fn var(theme: &PhoneTheme, name: &str) -> String {
        theme
            .css_vars()
            .into_iter()
            .find(|(n, _)| *n == name)
            .map(|(_, v)| v)
            .unwrap_or_else(|| panic!("no {name}"))
    }

    /// EGDEV Pulso is the theme the phone's stylesheet was drawn in: its
    /// `:root` holds these values (design/system.md, Colors).
    #[test]
    fn egdev_pulso_gives_the_phones_own_tokens() {
        let theme = resolve(PULSO, true).unwrap();
        assert_eq!((theme.name.as_str(), theme.light), ("EGDEV Pulso", false));
        let expected = [
            ("--bg", "#141518"),
            ("--fg", "#ffffff"),
            ("--muted", "#adadae"),
            ("--faint", "#818183"),
            ("--petal", "#ff7390"),
            ("--petal-active", "#ff4d72"),
            ("--on-accent", "#27131a"),
            ("--raised", "rgb(53 18 28 / 0.804)"),
            ("--warning", "#e5c07b"),
            ("--success", "#8ccf7e"),
            ("--info", "#ff0f42"),
            ("--error", "#e06c75"),
            ("--champagne", "#e5c07b"),
            ("--purple", "#9b0fff"),
            ("--teal", "#0fffdf"),
            ("--window", "#21191e"),
            ("--popover", "#231a1f"),
            ("--panel", "rgb(31 25 29 / 0.468)"),
            ("--surface", "rgb(41 28 34 / 0.616)"),
            ("--hover", "rgb(55 33 41 / 0.714)"),
            ("--well", "rgb(25 23 26 / 0.638)"),
            ("--border", "rgb(67 37 46 / 0.69)"),
            ("--border-strong", "#4f5052"),
            ("--edge", "rgb(255 255 255 / 0.14)"),
            ("--selection", "rgb(144 10 40 / 0.6)"),
        ];
        let vars = theme.css_vars();
        let vars: Vec<(&str, &str)> = vars.iter().map(|(n, v)| (*n, v.as_str())).collect();
        assert_eq!(vars, expected);
    }

    /// `docs/design-tokens.svg` is generated from the app's
    /// `ui::Palette::new` at the default glass and checked on every pull
    /// request (`crates/app/src/shared/design_tokens.rs`): the same board
    /// drawn from this module's roles must be that file, byte for byte.
    #[test]
    fn every_gentle_theme_resolves_as_the_desktop_palette_draws_it() {
        let themes = GENTLE
            .iter()
            .map(|text| {
                let theme = resolve(text, false).unwrap();
                ThemeTokens {
                    name: theme.name.clone(),
                    light: theme.light,
                    surfaces: if theme.solid {
                        Surfaces::Solid
                    } else {
                        Surfaces::Glass
                    },
                    backdrop: theme.bg,
                    window: theme.window,
                    tokens: theme.tokens,
                }
            })
            .collect();
        let board = design_board::svg(&Board {
            glass: GlassValues {
                transparency: 0.6,
                blur: 0.,
                opacity: 0.,
            },
            glass_note: "the macOS and Windows defaults; Linux starts at 0.15".to_string(),
            regenerate: "UPDATE_DESIGN_TOKENS=1 cargo test -p gentle-shell-gpui --bin \
                         gentle-shell-gpui design_tokens"
                .to_string(),
            themes,
        });
        let committed = include_str!("../../../docs/design-tokens.svg").replace("\r\n", "\n");
        assert!(
            board == committed,
            "the phone's roles differ from Palette::new"
        );
    }

    #[test]
    fn a_light_theme_is_light_with_a_dark_edge_and_a_solid_one_has_no_glass() {
        let studio = resolve(GENTLE[4], false).unwrap();
        assert_eq!((studio.name.as_str(), studio.light), ("Studio Light", true));
        assert_eq!(var(&studio, "--bg"), "#f7f6f3");
        assert_eq!(var(&studio, "--edge"), "rgb(0 0 0 / 0.14)");
        // Solid: every surface opaque, so written as a plain colour.
        assert_eq!(var(&studio, "--panel"), "#eeeeed");
        assert_eq!(var(&studio, "--raised"), "#ebe9e4");
        assert_eq!(var(&studio, "--border"), "#d0d4d7");
        let cute = resolve(GENTLE[0], false).unwrap();
        assert!(!cute.light);
        assert_eq!(var(&cute, "--fg"), "#f6eff3");
        assert_eq!(var(&cute, "--panel"), "rgb(17 12 16 / 0.468)");
    }

    /// The top-level `bg`, `text` and `accent` (claude-desktop-themes' shape)
    /// count only in the app's own themes, as in the app.
    #[test]
    fn the_app_shape_counts_only_in_app_themes() {
        let text =
            r##"{"name": " Paper ", "bg": "#ffffff", "text": "#111111", "accent": "#0000ff"}"##;
        let app = resolve(text, true).unwrap();
        assert_eq!((app.name.as_str(), app.light), ("Paper", true));
        assert_eq!(var(&app, "--bg"), "#ffffff");
        assert_eq!(var(&app, "--fg"), "#111111");
        let pi = resolve(text, false).unwrap();
        assert!(!pi.light);
        assert_eq!(var(&pi, "--bg"), "#0e0e11");
        assert_eq!(var(&pi, "--fg"), "#e6e6e6");
    }

    /// `export.pageBg` first, then `vars.bg`; colours may be `#rrggbb`, `#rgb`,
    /// a 256-colour index or a var naming one of those.
    #[test]
    fn the_background_and_colours_resolve_as_pi_writes_them() {
        let bg = |json: &str| var(&resolve(json, false).unwrap(), "--bg");
        assert_eq!(
            bg(r##"{"name": "x", "vars": {"bg": "#000000"}, "export": {"pageBg": "page"}}"##),
            "#000000",
            "an export naming a var that isn't there is skipped"
        );
        assert_eq!(
            bg(
                r##"{"name": "x", "vars": {"bg": "#000", "page": "#fff"}, "export": {"pageBg": "page"}}"##
            ),
            "#ffffff"
        );
        assert_eq!(bg(r#"{"name": "x", "vars": {"bg": 231}}"#), "#ffffff");
        assert_eq!(
            bg(r#"{"name": "x", "vars": {"bg": "a", "a": "b", "b": 16}}"#),
            "#000000"
        );
    }

    /// Without `vars.blue` or a `syntaxFunction`, Gentle Shell's own theme
    /// names take the blue of their terminal table, any other the accent.
    #[test]
    fn info_falls_back_to_the_gentle_blue_then_the_accent() {
        let named = |name: &str| {
            let text = format!(r##"{{"name": "{name}", "colors": {{"accent": "#ff8800"}}}}"##);
            var(&resolve(&text, false).unwrap(), "--info")
        };
        assert_eq!(named("Clay"), "#9fb3c8");
        assert_eq!(named("Other"), "#ff8800");
    }

    #[test]
    fn a_text_without_a_name_is_no_theme() {
        for text in [
            "",
            "not json",
            "[]",
            r#"{"vars": {}}"#,
            r#"{"name": ""}"#,
            r#"{"name": "  "}"#,
            r#"{"name": 5}"#,
        ] {
            assert!(resolve(text, true).is_none(), "{text:?}");
            assert_eq!(name_of(text), None, "{text:?}");
        }
        assert_eq!(name_of(PULSO).as_deref(), Some("EGDEV Pulso"));
        assert_eq!(name_of(r#"{"name": " a "}"#).as_deref(), Some("a"));
    }
}
