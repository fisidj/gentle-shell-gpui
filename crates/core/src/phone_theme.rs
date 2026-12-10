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
//! A theme's backdrop (`background`) is not read: the phone keeps its own
//! still scene, EGDEV Pulso's, in the theme's colours
//! ([`PhoneTheme::scene_vars`]).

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

/// EGDEV Pulso's accent and background, the colours the phone's still scene
/// was drawn from.
const PULSO_ACCENT: u32 = 0xff0036;
const PULSO_GROUND: u32 = 0x141518;

/// The colour of a theme a colour of the scene follows.
#[derive(Debug, Clone, Copy, PartialEq)]
enum Anchor {
    Accent,
    Ground,
}

/// EGDEV Pulso's still scene as the phone draws it
/// (`crates/server/web/index.html`; design/system.md, Backdrop): app.css's
/// token for each colour, the colour, and the anchor its hue and saturation
/// follow, then the one its lightness follows. Its hairlines and vignette
/// are white and black (`scene_vars`); its veil is the theme's background.
const SCENE: [(&str, u32, Anchor, Anchor); 13] = [
    ("--sky-1", 0x060103, Anchor::Accent, Anchor::Ground),
    ("--sky-2", 0x0a0204, Anchor::Accent, Anchor::Ground),
    ("--sky-3", 0x13070a, Anchor::Accent, Anchor::Ground),
    ("--scene-halo", 0xb40a1e, Anchor::Accent, Anchor::Accent),
    ("--scene-beam", 0x950e20, Anchor::Accent, Anchor::Accent),
    ("--scene-neon", 0xff0036, Anchor::Accent, Anchor::Accent),
    ("--scene-rombo", 0xe6001a, Anchor::Accent, Anchor::Accent),
    ("--scene-cube-top", 0xe91b35, Anchor::Accent, Anchor::Accent),
    (
        "--scene-cube-left",
        0xb5142a,
        Anchor::Accent,
        Anchor::Accent,
    ),
    (
        "--scene-cube-right",
        0x800c1d,
        Anchor::Accent,
        Anchor::Accent,
    ),
    (
        "--scene-block-top",
        0x2d2e33,
        Anchor::Ground,
        Anchor::Ground,
    ),
    (
        "--scene-block-left",
        0x232428,
        Anchor::Ground,
        Anchor::Ground,
    ),
    (
        "--scene-block-right",
        0x1b1c20,
        Anchor::Ground,
        Anchor::Ground,
    ),
];

/// The colours of a theme its still scene is recoloured from.
#[derive(Debug, Clone, Copy, PartialEq)]
struct Anchors {
    accent: u32,
    ground: u32,
}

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
    /// What its still scene is recoloured from; none: the phone's own.
    scene: Option<Anchors>,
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

    /// The phone's still scene in this theme's colours, as app.css names
    /// them (`--sky-*`, `--scene-*`; `#rrggbb`): EGDEV Pulso's, each colour
    /// moved as far as the theme's accent or background is from Pulso's
    /// (hue turned, saturation and lightness scaled; the ground never
    /// lighter than Pulso's, which the phone's text was made to read over).
    /// A light theme turns it over: lightness is measured from white, the
    /// top and right faces trade so the light still falls from above, the
    /// hairlines are dark and the vignette light. Empty for a dark theme
    /// that names neither its accent nor its background: the phone keeps its
    /// own scene.
    pub fn scene_vars(&self) -> Vec<(&'static str, String)> {
        let Some(anchors) = self.scene else {
            return Vec::new();
        };
        let pair = |anchor| match anchor {
            Anchor::Accent => (anchors.accent, PULSO_ACCENT),
            Anchor::Ground => (anchors.ground, PULSO_GROUND),
        };
        // How far from the scene's dark end (a light theme's: white) the
        // theme's anchor is, against Pulso's.
        let depth = |anchor| {
            let (theirs, pulso) = pair(anchor);
            let theirs = hsl(theirs)[2];
            let theirs = if self.light { 1. - theirs } else { theirs };
            let scale = theirs / hsl(pulso)[2];
            if anchor == Anchor::Ground {
                scale.min(1.)
            } else {
                scale
            }
        };
        let mut scene: Vec<(&'static str, u32)> = SCENE
            .iter()
            .map(|&(name, art, hue, lightness)| {
                (name, recolour(art, pair(hue), depth(lightness), self.light))
            })
            .collect();
        if self.light {
            for (top, right) in [
                ("--scene-cube-top", "--scene-cube-right"),
                ("--scene-block-top", "--scene-block-right"),
            ] {
                let at = |name: &str| scene.iter().position(|(n, _)| *n == name);
                if let (Some(top), Some(right)) = (at(top), at(right)) {
                    let colour = scene[top].1;
                    scene[top].1 = scene[right].1;
                    scene[right].1 = colour;
                }
            }
        }
        let (edge, vignette) = if self.light {
            (0x000000, 0xffffff)
        } else {
            (0xffffff, 0x000000)
        };
        scene.extend([("--scene-edge", edge), ("--scene-vignette", vignette)]);
        scene
            .into_iter()
            .map(|(name, rgb)| (name, format!("#{rgb:06x}")))
            .collect()
    }
}

/// `art`, a colour of EGDEV Pulso's scene, in a theme: `hue` pairs a colour
/// of the theme with Pulso's, and the hue turns and the saturation scales as
/// they differ; the lightness scales by `depth`, measured from white in a
/// light theme.
fn recolour(art: u32, hue: (u32, u32), depth: f32, light: bool) -> u32 {
    let [h, s, l] = hsl(art);
    let ([theirs_h, theirs_s, _], [pulso_h, pulso_s, _]) = (hsl(hue.0), hsl(hue.1));
    let h = (h + (theirs_h - pulso_h)).rem_euclid(1.);
    let s = (s * (theirs_s / pulso_s)).clamp(0., 1.);
    let l = (l * depth).clamp(0., 1.);
    swatch_hsl([h, s, if light { 1. - l } else { l }], 1.).rgb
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
    scene: Option<Anchors>,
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
        let named_bg = export
            .get("pageBg")
            .and_then(|v| resolve_color(v, &vars, 0))
            .or_else(|| var("bg"))
            .or_else(|| top("bg"));
        let light = match (named_bg, fg_guess) {
            (Some(bg), _) => luminance(bg) > 0.5,
            (None, Some(fg)) => luminance(fg) < 0.5,
            (None, None) => false,
        };
        let bg = named_bg.unwrap_or(if light { 0xffffff } else { 0x0e0e11 });
        let fg = fg_guess.unwrap_or(if light { 0x1f2328 } else { 0xe6e6e6 });
        let named_accent = color("accent").or_else(|| top("accent"));
        let accent = named_accent.unwrap_or(fg);
        // The scene: a light theme's from the colours it resolves to, so it
        // is light; a dark one's from those it names, Pulso's for the one it
        // doesn't, and the phone's own when it names neither.
        let scene = if light {
            Some(Anchors { accent, ground: bg })
        } else if named_accent.is_some() || named_bg.is_some() {
            Some(Anchors {
                accent: named_accent.unwrap_or(PULSO_ACCENT),
                ground: named_bg.unwrap_or(PULSO_GROUND),
            })
        } else {
            None
        };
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
            scene,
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
            scene: t.scene,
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
    use std::path::Path;

    use super::*;
    use crate::contrast::ratio;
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

    /// The phone's own scene: EGDEV Pulso's, as app.css's `:root` holds it.
    const DEFAULT_SCENE: [(&str, &str); 15] = [
        ("--sky-1", "#060103"),
        ("--sky-2", "#0a0204"),
        ("--sky-3", "#13070a"),
        ("--scene-halo", "#b40a1e"),
        ("--scene-beam", "#950e20"),
        ("--scene-neon", "#ff0036"),
        ("--scene-rombo", "#e6001a"),
        ("--scene-cube-top", "#e91b35"),
        ("--scene-cube-left", "#b5142a"),
        ("--scene-cube-right", "#800c1d"),
        ("--scene-block-top", "#2d2e33"),
        ("--scene-block-left", "#232428"),
        ("--scene-block-right", "#1b1c20"),
        ("--scene-edge", "#ffffff"),
        ("--scene-vignette", "#000000"),
    ];

    /// The scene's tokens, as `(name, value)` to compare.
    fn scene(theme: &PhoneTheme) -> Vec<(&'static str, String)> {
        theme.scene_vars()
    }

    fn scene_var(theme: &PhoneTheme, name: &str) -> String {
        scene(theme)
            .into_iter()
            .find(|(n, _)| *n == name)
            .map(|(_, v)| v)
            .unwrap_or_else(|| panic!("no {name}"))
    }

    fn owned(pairs: &[(&'static str, &str)]) -> Vec<(&'static str, String)> {
        pairs.iter().map(|(n, v)| (*n, v.to_string())).collect()
    }

    /// EGDEV Pulso is the theme the phone's scene was drawn in: recoloured
    /// from its own accent and background it is that scene, colour for
    /// colour, and app.css's defaults are those colours.
    #[test]
    fn egdev_pulso_gives_the_phones_own_scene() {
        let theme = resolve(PULSO, true).unwrap();
        assert_eq!(scene(&theme), owned(&DEFAULT_SCENE));
        let css = include_str!("../../server/web/app.css").replace("\r\n", "\n");
        for (name, value) in DEFAULT_SCENE {
            assert!(
                css.contains(&format!("\n  {name}: {value};")),
                "app.css has no {name}: {value}"
            );
        }
    }

    /// A light theme turns the scene over: a light sky and blocks, dark
    /// hairlines and a light vignette; its accent tints the sky and colours
    /// the lines, pale where the dark scene is deep.
    #[test]
    fn a_light_theme_gives_a_light_scene() {
        let studio = resolve(GENTLE[4], false).unwrap();
        assert!(studio.light);
        assert_eq!(
            scene(&studio),
            owned(&[
                ("--sky-1", "#fdfefe"),
                ("--sky-2", "#fcfcfd"),
                ("--sky-3", "#f8f9fa"),
                ("--scene-halo", "#6988bb"),
                ("--scene-beam", "#819ac2"),
                ("--scene-neon", "#3f6a9a"),
                ("--scene-rombo", "#476eae"),
                ("--scene-cube-top", "#93a9cb"),
                ("--scene-cube-left", "#6584b2"),
                ("--scene-cube-right", "#45618e"),
                ("--scene-block-top", "#f4f3ef"),
                ("--scene-block-left", "#f0efeb"),
                ("--scene-block-right", "#ecebe6"),
                ("--scene-edge", "#000000"),
                ("--scene-vignette", "#ffffff"),
            ])
        );
        // Lit from above, as in the dark scene: the top face is the lightest.
        let light = |name: &str| Rgb::hex(hex(&scene_var(&studio, name))).luminance();
        for prefix in ["--scene-cube", "--scene-block"] {
            let [top, left, right] =
                ["top", "left", "right"].map(|face| light(&format!("{prefix}-{face}")));
            assert!(top > left && left > right, "{prefix}: {top} {left} {right}");
        }
        for ground in GROUNDS {
            assert!(light(ground) > 0.7, "{ground} is not light");
        }
    }

    /// The accent the theme names colours the lines, the glows and the small
    /// cube (the neon is the accent itself) and tints the sky; the blocks
    /// follow the background, here EGDEV Pulso's own.
    #[test]
    fn the_scene_takes_a_custom_accent() {
        let blue = r##"{"name": "Blue", "bg": "#141518", "text": "#ffffff", "accent": "#2f78bd"}"##;
        let theme = resolve(blue, true).unwrap();
        assert_eq!(
            scene(&theme),
            owned(&[
                ("--sky-1", "#020405"),
                ("--sky-2", "#040608"),
                ("--sky-3", "#090d11"),
                ("--scene-halo", "#295087"),
                ("--scene-beam", "#264771"),
                ("--scene-neon", "#2f78bd"),
                ("--scene-rombo", "#2a60aa"),
                ("--scene-cube-top", "#3d70b4"),
                ("--scene-cube-left", "#30588a"),
                ("--scene-cube-right", "#203d61"),
                ("--scene-block-top", "#2d2e33"),
                ("--scene-block-left", "#232428"),
                ("--scene-block-right", "#1b1c20"),
                ("--scene-edge", "#ffffff"),
                ("--scene-vignette", "#000000"),
            ])
        );
    }

    /// A dark theme that names neither its accent nor its background keeps
    /// the phone's own scene (nothing is sent, app.css's defaults stay); one
    /// that names only one of them takes EGDEV Pulso's for the other. A
    /// light one gets a light scene all the same, from the white it
    /// resolves to.
    #[test]
    fn a_theme_without_its_colours_keeps_the_default_scene() {
        for bare in [
            r#"{"name": "Bare"}"#,
            r##"{"name": "Bare", "vars": {"accent": "#00ff00"}}"##,
        ] {
            assert_eq!(scene(&resolve(bare, true).unwrap()), vec![], "{bare}");
        }
        // Pi's format: the app's top-level colours don't count there.
        let app_shape = r##"{"name": "P", "bg": "#0d1530", "accent": "#d9c98f"}"##;
        assert_eq!(scene(&resolve(app_shape, false).unwrap()), vec![]);
        let default = |names: &[&str]| -> Vec<(&'static str, String)> {
            owned(&DEFAULT_SCENE)
                .into_iter()
                .filter(|(n, _)| names.iter().any(|p| n.starts_with(p)))
                .collect()
        };
        let only = |theme: &PhoneTheme, names: &[&str]| -> Vec<(&'static str, String)> {
            scene(theme)
                .into_iter()
                .filter(|(n, _)| names.iter().any(|p| n.starts_with(p)))
                .collect()
        };
        let reds = [
            "--scene-halo",
            "--scene-beam",
            "--scene-neon",
            "--scene-rombo",
            "--scene-cube",
        ];
        let navy = resolve(r##"{"name": "Navy", "vars": {"bg": "#0d1530"}}"##, false).unwrap();
        assert_eq!(only(&navy, &reds), default(&reds));
        assert_ne!(only(&navy, &["--scene-block"]), default(&["--scene-block"]));
        let teal = r##"{"name": "Teal", "colors": {"accent": "#00a0a0"}}"##;
        let teal = resolve(teal, false).unwrap();
        assert_eq!(
            only(
                &teal,
                &["--scene-block", "--scene-edge", "--scene-vignette"]
            ),
            default(&["--scene-block", "--scene-edge", "--scene-vignette"])
        );
        assert_eq!(scene_var(&teal, "--scene-neon"), "#00a0a0");
        let ink = resolve(r##"{"name": "Ink", "colors": {"text": "#111111"}}"##, false).unwrap();
        assert!(ink.light);
        assert_eq!(scene_var(&ink, "--scene-vignette"), "#ffffff");
        assert!(Rgb::hex(hex(&scene_var(&ink, "--sky-1"))).luminance() > 0.9);
    }

    /// The scene's large areas, each under the veil (index.html: the theme's
    /// background at 0.2975): the sky, the blocks, and the sky under the
    /// small cube's glow and the halo.
    const GROUNDS: [&str; 6] = [
        "--sky-1",
        "--sky-2",
        "--sky-3",
        "--scene-block-top",
        "--scene-block-left",
        "--scene-block-right",
    ];
    const VEIL: f64 = 0.2975;

    fn hex(css: &str) -> u32 {
        u32::from_str_radix(css.strip_prefix('#').unwrap(), 16).unwrap()
    }

    /// The title bar and the bars of every screen lie on the scene itself,
    /// and the panels are glass over it: the text roles read (AA) on every
    /// large area of the scene of each theme the app ships, bare and under a
    /// panel.
    #[test]
    fn text_reads_over_the_scene_of_every_shipped_theme() {
        let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../app/themes");
        let mut themes = Vec::new();
        for (folder, app) in [(dir.clone(), false), (dir.join("examples"), true)] {
            for entry in std::fs::read_dir(folder).unwrap().flatten() {
                let path = entry.path();
                if path.extension().is_some_and(|e| e == "json") {
                    let text = std::fs::read_to_string(&path).unwrap();
                    themes.push(resolve(&text, app).unwrap());
                }
            }
        }
        assert!(themes.len() >= 27, "{}", themes.len());
        for theme in themes {
            let name = &theme.name;
            assert!(!scene(&theme).is_empty(), "{name} names its colours");
            let color = |n: &str| Rgb::hex(hex(&scene_var(&theme, n)));
            let veil = |c: Rgb| Rgb::hex(theme.bg).over(VEIL, c);
            let mut grounds: Vec<(String, Rgb)> = GROUNDS
                .iter()
                .map(|g| (g.to_string(), veil(color(g))))
                .collect();
            grounds.push((
                "cube glow".into(),
                veil(color("--scene-neon").over(0.2, color("--sky-1"))),
            ));
            grounds.push((
                "halo".into(),
                veil(color("--scene-halo").over(0.1, color("--sky-2"))),
            ));
            let panel = theme.tokens.panel;
            let t = &theme.tokens;
            for (role, ink) in [("fg", t.fg), ("muted", t.muted), ("petal", t.accent)] {
                let ink = Rgb::hex(ink.rgb);
                for (ground, under) in &grounds {
                    let bare = ratio(ink, *under);
                    assert!(bare >= AA_TEXT, "{name}: {role} on {ground}: {bare:.2}");
                    let glass = Rgb::hex(panel.rgb).over(f64::from(panel.alpha), *under);
                    let glass = ratio(ink, glass);
                    assert!(
                        glass >= AA_TEXT,
                        "{name}: {role} on a panel over {ground}: {glass:.2}"
                    );
                }
            }
        }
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
