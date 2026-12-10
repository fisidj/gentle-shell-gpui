// The conversation's layout at each width, read from the stylesheet (the
// fake DOM lays nothing out): the composer's chips, touch targets, themed
// scrollbars, the phase line, the task pill and the PC column:
// `node --test crates/server/web/tests/*.mjs`.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const css = readFileSync(new URL('../app.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

// The text between the braces of the block that `head` opens in `text`.
function block(text, head) {
  const at = text.indexOf(`${head} {`);
  if (at < 0) return '';
  let depth = 0;
  for (let i = text.indexOf('{', at); i < text.length; i += 1) {
    if (text[i] === '{') depth += 1;
    if (text[i] === '}' && (depth -= 1) === 0) return text.slice(text.indexOf('{', at) + 1, i);
  }
  return '';
}
// The stylesheet's top level: every @-block taken out.
function topLevel(text) {
  let out = '';
  let depth = 0;
  let skip = false;
  for (let i = 0; i < text.length; i += 1) {
    if (depth === 0 && text[i] === '@') skip = true;
    if (text[i] === '{') depth += 1;
    if (!skip) out += text[i];
    if (text[i] === '}' && (depth -= 1) === 0) skip = false;
  }
  return out;
}
// The declarations of the rule for exactly `selector` in `text` (one level).
function rule(text, selector) {
  const found = [...text.matchAll(/([^{}]+)\{([^{}]*)\}/g)].find(([, sel]) => sel.split(',').map((s) => s.trim()).includes(selector));
  return found ? found[2].replace(/\s+/g, ' ') : '';
}
const top = topLevel(css);
const LANDSCAPE = '@media (orientation: landscape) and (min-width: 560px) and (max-height: 500px)';
const WIDE_ROW = '@media (min-width: 48rem) and (min-height: 501px), (hover: hover) and (pointer: fine)';
const MOUSE = '@media (hover: hover) and (pointer: fine)';
const PC = '@media (min-width: 64rem)';
const TOUCH = '@media (pointer: coarse)';
const rem = (name) => Number(new RegExp(`${name}: ([\\d.]+)rem`).exec(css)[1]) * 16;

test('on a phone the chips keep a row that ends at Send, beside the + from 320 px up; too short for the model to read, they would take a line of their own beside Send', () => {
  const [gutter, inset] = [rem('--gutter'), rem('--inset')];
  // The controls' row at a phone's width: the panel's and the composer's
  // margins and borders, the composer's padding less the row's own outset;
  // the + and Send take 44 px each.
  const row = (width) => width - 2 * gutter - 2 - 2 * gutter - 2 - 2 * inset + 2 * gutter;
  assert.match(rule(top, '.ctrls'), /flex-wrap: wrap/);
  assert.match(rule(top, '.round'), /width: 44px; height: 44px/);
  // The chips' row is a clipping scroller between the + and Send, never
  // narrower than 10rem: below that the model's name had a letter or two
  // ("C…"), and it took a line of its own (P30, with attach, / and @).
  const cbar = rule(top, '.cbar');
  assert.match(cbar, /flex: 1;/);
  assert.match(cbar, /min-width: 10rem;/);
  assert.match(cbar, /overflow-x: auto/);
  const floor = 10 * 16;
  for (const width of [320, 375, 390, 430]) {
    const beside = row(width) - 2 * 44;
    assert.ok(beside >= floor, `${width} px: ${beside} px beside the +, one line`);
    assert.ok(beside + 2 * 44 <= row(width), `${width} px: the chips row ends where Send starts`);
  }
  // One line at 320 and 375 px: the + leaves the chips 192 and 247 px,
  // where attach, / and @ left them 104 and 159.
  assert.deepEqual([320, 375].map((width) => row(width) - 2 * 44), [192, 247]);
  // Rotated, the composer stays one row (P17): the chips shrink as before.
  assert.match(rule(block(block(css, LANDSCAPE), TOUCH), '.cbar'), /min-width: 0/);
  assert.match(rule(block(block(css, LANDSCAPE), TOUCH), '.ctrls'), /flex: 0 1 55%; min-width: 0; margin: 0/);
});

test('on a tablet or a PC, or with a mouse, every chip shows: the chips wrap to another line instead of scrolling out of reach', () => {
  const wide = block(css, WIDE_ROW);
  assert.match(rule(wide, '.cbar'), /flex-wrap: wrap/);
  // The + and Send stay on the composer's last line.
  assert.match(rule(wide, '.ctrls'), /align-items: flex-end/);
  // A phone on its side (500 px high at most) keeps its one-row composer.
  assert.match(LANDSCAPE, /max-height: 500px/);
  assert.match(WIDE_ROW, /min-height: 501px/);
  // On a phone the row still scrolls by touch, its scrollbar hidden.
  assert.match(rule(top, '.cbar'), /scrollbar-width: none/);
});

// P38: a chip cut at Send's edge, the row giving no sign it goes on.
test('the chips’ row fades out at an edge past which more chips lie: a mask with no colour of its own, so the translucent composer shows through in every theme, nothing laid over the chips, nothing that moves', () => {
  // 2rem of the row at each edge app.js marks (composer.test.mjs: while
  // there is more to scroll that way).
  assert.match(rule(top, '.cbar.fade-l'), /^ ?--fade-l: 2rem ?$/);
  assert.match(rule(top, '.cbar.fade-r'), /^ ?--fade-r: 2rem ?$/);
  const both = [...top.matchAll(/([^{}]+)\{([^{}]*)\}/g)].find(([, sel]) => sel.trim() === '.cbar.fade-l, .cbar.fade-r')?.[2].replace(/\s+/g, ' ') ?? '';
  const fade = 'linear-gradient(to right, transparent, #000 var(--fade-l, 0px), #000 calc(100% - var(--fade-r, 0px)), transparent)';
  assert.ok(both.includes(`-webkit-mask-image: ${fade};`), both);
  assert.ok(both.includes(` mask-image: ${fade}`), both);
  // Only the mask: no colour, no box or layer over the chips to take a tap,
  // no transition, and no scroll-driven animation (reduced motion's
  // `animation: none` would take the fade away with it).
  assert.doesNotMatch(both, /background|color|pointer-events|transition|animation/);
  assert.doesNotMatch(css, /\.cbar[^{]*::?(before|after)/);
  assert.doesNotMatch(css, /animation-timeline|scroll-timeline/);
  // At every width and pointer: where the chips wrap (a tablet, a PC, a
  // mouse) nothing lies past an edge, so nothing is marked.
  assert.doesNotMatch(block(css, WIDE_ROW), /fade/);
});

// P37: a computer's browser window under 501 px high is no phone on its side.
test('the one-row composer is a phone’s on its side, by touch: a short window with a mouse keeps the stacked composer, its + at the field’s left and its chips beside it', () => {
  const land = block(css, LANDSCAPE);
  const touch = block(land, TOUCH);
  // By touch, the text and its controls in one row (P17), as before.
  assert.match(rule(touch, '.composer'), /display: flex; flex-wrap: wrap; align-items: flex-end;/);
  assert.match(rule(touch, '.composer > .thumbs'), /flex: 1 0 100%/);
  assert.match(rule(touch, '.composer textarea'), /flex: 1 1 0; width: auto; min-width: 8rem;/);
  assert.match(rule(touch, '.ctrls'), /flex: 0 1 55%; min-width: 0; margin: 0/);
  assert.match(rule(touch, '.cbar'), /min-width: 0/);
  // Nowhere else in a short window: with a mouse the composer, its row and
  // its chips are the stacked ones (the field on top, the + under its left
  // edge), so the mouse's wrapping chips (P30) never meet the one row: one
  // asks for a fine pointer, the other for a coarse one.
  const short = topLevel(land);
  for (const selector of ['.composer', '.composer > .thumbs', '.ctrls', '.cbar']) assert.equal(rule(short, selector), '', selector);
  assert.match(WIDE_ROW, /\(hover: hover\) and \(pointer: fine\)/);
  // Any short window keeps the field to three lines, so a long prompt leaves
  // the transcript its room; the rest of the block holds for both too.
  assert.match(rule(short, '.composer textarea'), /^ ?max-height: 4\.5em ?$/);
  assert.match(rule(short, '.app'), /--col: 100vw/);
  assert.match(rule(short, '.todo-pill'), /position: static/);
});

// P33: the composer's one + and its menu.
test('the composer’s + is a 44 px target with a 34 px face that turns to × open; its menu sits right above the composer over the conversation, in the / menu’s look, with rows of 52 px that scroll when capped', () => {
  assert.match(rule(top, '.round'), /width: 44px; height: 44px/);
  assert.match(rule(top, '.round.more .face'), /width: 34px; height: 34px;/);
  assert.match(rule(top, '.round.more[aria-expanded=true] svg'), /transform: rotate\(45deg\)/);
  // A zero-height place at the composer's top edge, over the jump button.
  assert.match(rule(top, '.morewrap'), /position: relative; height: 0; z-index: 4/);
  assert.match(rule(top, '.jumpwrap'), /z-index: 3/);
  const menu = rule(top, '.moremenu');
  assert.match(menu, /position: absolute; left: var\(--gutter\); bottom: var\(--gap\);/);
  assert.match(menu, /width: min\(17\.5rem, calc\(100% - 2 \* var\(--gutter\)\)\);/);
  assert.match(menu, /overflow-y: auto; overscroll-behavior: contain;/);
  const material = /background: var\(--popover\); border: 1px solid var\(--border\); border-radius: var\(--card-radius\); box-shadow: var\(--island-shadow\)/;
  assert.match(rule(top, '.cmdmenu'), material);
  assert.match(menu, material);
  assert.match(rule(top, '.mi'), /min-height: 52px;/);
  // It grows in from the + and its rows follow; with reduced motion nothing
  // moves (the page-wide rule).
  assert.match(menu, /animation: more-in /);
  assert.match(rule(top, '.mi'), /animation: more-row /);
  assert.match(rule(block(css, '@media (prefers-reduced-motion: reduce)'), '*'), /animation: none !important; transition: none !important/);
  // attach, / and @'s own looks are gone.
  assert.doesNotMatch(css, /\.round\.(attach|slash|mention)/);
});

test('every control is a 44 px target both ways, the composer’s chips and the small buttons too', () => {
  for (const target of ['.btn.small', '.ask .dismiss', '.gform .opt', '.rv-file summary', '.ck-row', '.kb-move select']) {
    assert.match(rule(top, target), /min-height: 44px/, target);
  }
  assert.doesNotMatch(css, /min-height: (3\d|40|4[0-3])px/);
  // A chip as short as the effort's "high" is still 44 px wide.
  assert.match(rule(top, '.chip-btn'), /min-height: 44px/);
  assert.match(rule(top, '.chip-btn'), /min-width: 44px/);
  assert.match(rule(top, '.surface figcaption .expand'), /width: 44px; height: 44px/);
  // A small mark keeps its look and reaches 44 px with its hit area.
  assert.match(rule(top, 'button.ck::before'), /inset: calc\(\(1\.5em - 44px\) \/ 2\)/);
  assert.match(rule(top, '.thumbs .x::before'), /inset: -10px/);
  assert.match(rule(top, '.thumbs .x'), /width: 24px; height: 24px/);
  // The scroller the remove button sits in leaves its hit area room.
  assert.match(rule(top, '.thumbs'), /padding: 16px 16px var\(--gap\) 0/);
});

test('with a mouse the scrollbars take the theme: thin, in its colours, with no arrows; touch keeps its overlay scrollbars', () => {
  const mouse = block(css, MOUSE);
  assert.match(rule(mouse, '::-webkit-scrollbar'), /width: 10px; height: 10px/);
  assert.match(rule(mouse, '::-webkit-scrollbar-thumb'), /background: var\(--border-strong\)/);
  assert.match(rule(mouse, '::-webkit-scrollbar-track'), /background: transparent/);
  assert.match(rule(mouse, '::-webkit-scrollbar-button'), /display: none/);
  // Where the WebKit parts are not drawn, the standard properties.
  const standard = block(mouse, '@supports not selector(::-webkit-scrollbar)');
  assert.match(rule(standard, '*'), /scrollbar-width: thin; scrollbar-color: var\(--border-strong\) transparent/);
  // Nothing outside a mouse's block styles a scrollbar but the chips' row's.
  const outside = css.replace(`${MOUSE} {${mouse}}`, '');
  assert.doesNotMatch(outside, /scrollbar-color|(^|[\s}])::-webkit-scrollbar/);
});

// P31 (B4): an opened detail never traps a drag.
test('an opened tool row, thought or subagent thread never traps a drag: at its end its scroll goes on to the transcript, and rotated it grows with the transcript', () => {
  // Its own scroll hands on to the list it sits in (the transcript, the
  // drawer's body) at its end: no `contain`, which kept the drag in it.
  const detail = rule(top, '.tool-detail');
  assert.match(detail, /max-height: 50dvh; overflow-y: auto;/);
  assert.doesNotMatch(detail, /overscroll-behavior/);
  assert.match(rule(top, '.tx'), /overflow-y: auto; overflow-x: hidden; overscroll-behavior: contain/);
  assert.match(rule(top, '.dbody'), /overflow-y: auto; overscroll-behavior: contain/);
  // Rotated (a 211 px transcript), it is no box of its own: it grows and the
  // transcript scrolls, as the Files viewer does everywhere.
  assert.match(rule(block(css, LANDSCAPE), '.tool-detail'), /max-height: none; overflow: visible/);
  assert.match(rule(top, '.tbody > .tool-detail'), /max-height: none; overflow: visible/);
});

// P31: a tap on a phone leaves no hover background behind.
test('hover styles apply only where there is hover, so a tap leaves no row lit', () => {
  // The stylesheet less every block of a media query that asks for hover.
  let rest = css;
  for (const head of [...css.matchAll(/@media[^{]*\(hover: hover\)[^{]*\{/g)].map((m) => m[0].slice(0, -1).trim())) {
    rest = rest.replace(`${head} {${block(rest, head)}}`, '');
  }
  const ungated = [...rest.matchAll(/([^{}]*:hover[^{}]*)\{/g)].map((m) => m[1].trim());
  assert.deepEqual(ungated, []);
  // The rows and buttons still light up under a mouse.
  const hover = [...css.matchAll(/@media \(hover: hover\) \{([^{}]*\{[^{}]*\})\s*\}/g)].map((m) => m[1]).join('\n');
  for (const selector of ['.iconbtn:hover', '.tool-line:hover', 'button.think:hover', '.sess:hover', '.dtool:hover:not(:disabled)', '.chip-btn:hover']) {
    assert.match(hover, new RegExp(`(^|[\\s,])${selector.replace(/[.()]/g, '\\$&')}[\\s,{]`), selector);
  }
});

test('the phase’s icon and its label have a gap between them', () => {
  assert.match(rule(top, '.flower'), /margin-inline-end: var\(--gutter\)/);
});

test('the task pill never covers the transcript: the transcript’s box starts under it', () => {
  // The pill: in the title bar's last pixel row plus a gap, 44 px high.
  const pill = rule(top, '.todo-pill');
  assert.match(pill, /position: absolute;/);
  assert.match(pill, /top: calc\(var\(--head\) \+ 1px \+ var\(--gap\)\);/);
  assert.match(pill, /min-height: 44px;/);
  // The panel starts at the bar's foot, its 1 px edge inside.
  assert.match(rule(top, '.panel'), /margin: 0 var\(--gutter\) var\(--gutter\);/);
  assert.match(rule(top, '.panel'), /border: 1px solid/);
  // So the transcript, the panel's first child, starts at the pill's foot:
  // head + 1 + 44 + gap, and no row can scroll under the pill.
  const shift = rule(top, '.has-todo .tx');
  assert.match(shift, /margin-top: calc\(44px \+ var\(--gap\)\)/);
  assert.doesNotMatch(shift, /padding/);
  // Rotated, the pill sits in the bar and the transcript takes the room back.
  const land = block(css, LANDSCAPE);
  assert.match(rule(land, '.todo-pill'), /position: static/);
  assert.match(rule(land, '.has-todo .tx'), /margin-top: 0/);
});

test('on a PC-wide window the conversation’s column grows, its text keeps a reading measure, and the drawers open beside the column', () => {
  const pc = block(css, PC);
  assert.match(rule(pc, '.app:has(> .screen > .convhead)'), /--col: min\(72rem, 100vw - 2 \* var\(--section\)\)/);
  assert.match(rule(pc, '.say'), /max-width: 46rem/);
  assert.match(rule(pc, '.tool-detail.thought'), /max-width: 46rem/);
  // Beside the column's edge where there is room, else from the window's edge.
  assert.match(rule(pc, '.drawer.left'), /left: max\(calc\(env\(safe-area-inset-left\) \+ var\(--gutter\) - var\(--pad-l\)\), -20rem\)/);
  assert.match(rule(pc, '.drawer.right'), /right: max\(calc\(env\(safe-area-inset-right\) \+ var\(--gutter\) - var\(--pad-r\)\), -20rem\)/);
  assert.match(rule(top, '.drawer'), /width: min\(20rem,/);
  // An open tool keeps the phone column's width.
  assert.match(rule(pc, '.drawer.wide'), /width: min\(calc\(100vw - 2 \* var\(--gutter\)\), calc\(40rem - 2 \* var\(--gutter\)\)\)/);
  // Phone widths keep their column: --col is set only on the shell, rotated
  // phones and PC-wide windows, and 64rem is wider than any phone.
  assert.match(rule(top, '.app'), /--col: 40rem;/);
  const sets = [...css.matchAll(/--col:/g)].length;
  assert.equal(sets, 3);
  assert.match(rule(block(css, LANDSCAPE), '.app'), /--col: 100vw/);
});

test('a Markdown file in the Files panel is no wider than the panel: long words and inline code wrap, and a long code line or a wide table scrolls in its own box', () => {
  // The file's box, a grid item of the panel, never grows to its widest line.
  assert.match(rule(top, '.tbody > .tool-detail'), /min-width: 0/);
  assert.match(rule(top, '.md'), /min-width: 0/);
  for (const selector of ['.md p', '.md .md-h', '.md code', '.md-list li']) assert.match(rule(top, selector), /overflow-wrap: anywhere/, selector);
  assert.match(rule(top, '.md .code pre'), /white-space: pre; overflow-x: auto/);
  assert.match(rule(top, '.tbl'), /max-width: 100%; overflow-x: auto/);
});

test('a markdown heading of any level has no browser margin under it: h4 to h6 are past the page’s reset', () => {
  // The page's reset stops at h3.
  assert.match(rule(top, 'h3'), /margin: 0/);
  assert.equal(rule(top, 'h4'), '');
  assert.match(rule(top, '.md .md-h'), /margin: var\(--gutter\) 0 0;/);
});
