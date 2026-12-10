// The desktop theme on the phone (S16): the colours of the theme chosen in
// the desktop app on the host computer, read when the machines stream opens
// (`GET api/theme`) and again on its `theme` event, applied without a
// reload: `node --test crates/server/web/tests/*.mjs`.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { applyTheme } from '../app.js';
import { page } from './harness.mjs';

// The theme as the host answers it (`theme.rs`), with a few of its tokens.
const PULSO = { name: 'EGDEV Pulso', light: false, vars: { '--bg': '#141518', '--fg': '#ffffff', '--panel': 'rgb(31 25 29 / 0.468)' } };
const PAPER = { name: 'Studio Light', light: true, vars: { '--bg': '#f7f6f3', '--fg': '#1f1f1f', '--panel': '#eeeeed' } };

// A meta tag with its attributes.
function meta(content) {
  const attrs = { content };
  return {
    attrs,
    getAttribute: (name) => (name in attrs ? attrs[name] : null),
    setAttribute: (name, value) => { attrs[name] = String(value); },
    hasAttribute: (name) => name in attrs,
  };
}

// What the theme touches on `doc`: the root's style properties and the two
// meta tags of index.html, as they start (`#060103`, `dark`). `doc` may be
// the harness's page, whose other lookups are kept.
function themeable(doc) {
  const style = {};
  const metas = { 'meta[name="theme-color"]': meta('#060103'), 'meta[name="color-scheme"]': meta('dark') };
  doc.documentElement.style = {
    setProperty: (name, value) => { style[name] = value; },
    removeProperty: (name) => { delete style[name]; },
  };
  const before = doc.querySelector;
  doc.querySelector = (selector) => metas[selector] ?? before?.(selector) ?? null;
  // What the reader sees of it.
  return () => ({
    vars: { ...style },
    bar: metas['meta[name="theme-color"]'].attrs.content,
    scheme: metas['meta[name="color-scheme"]'].attrs.content,
  });
}

test('applyTheme sets each colour token, and a light theme turns the page and the bar light', () => {
  const doc = { documentElement: {} };
  const seen = themeable(doc);
  assert.equal(applyTheme(doc, PULSO), true);
  assert.deepEqual(seen(), { vars: { ...PULSO.vars, 'color-scheme': 'dark' }, bar: '#060103', scheme: 'dark' });
  assert.equal(applyTheme(doc, PAPER), true);
  assert.deepEqual(seen(), { vars: { ...PAPER.vars, 'color-scheme': 'light' }, bar: '#f7f6f3', scheme: 'light' });
  // Dark again: the bar goes back to the backdrop's own colour.
  applyTheme(doc, PULSO);
  assert.deepEqual(seen(), { vars: { ...PULSO.vars, 'color-scheme': 'dark' }, bar: '#060103', scheme: 'dark' });
});

// A theme with its scene's colours (`phone_theme::scene_vars`), sent with the
// rest of its tokens.
const MOONLIT = {
  name: 'Moonlit',
  light: false,
  vars: { '--bg': '#0d1530', '--fg': '#dbe2f5', '--panel': 'rgb(20 28 50 / 0.468)', '--sky-1': '#040301', '--scene-neon': '#d9c98f', '--scene-block-top': '#4a5370' },
};

test('applyTheme sets the scene’s colours, and gives back to the stylesheet those the next theme does not send', () => {
  const doc = { documentElement: {} };
  const seen = themeable(doc);
  applyTheme(doc, MOONLIT);
  assert.deepEqual(seen(), { vars: { ...MOONLIT.vars, 'color-scheme': 'dark' }, bar: '#060103', scheme: 'dark' });
  // A theme that names no colours of its own sends no scene: app.css's own
  // comes back, not the last theme's.
  applyTheme(doc, PULSO);
  assert.deepEqual(seen(), { vars: { ...PULSO.vars, 'color-scheme': 'dark' }, bar: '#060103', scheme: 'dark' });
  applyTheme(doc, MOONLIT);
  applyTheme(doc, { ...PAPER, vars: { ...PAPER.vars, '--sky-1': '#fcfdfd' } });
  assert.deepEqual(seen(), { vars: { ...PAPER.vars, '--sky-1': '#fcfdfd', 'color-scheme': 'light' }, bar: '#f7f6f3', scheme: 'light' });
  // An answer that is no theme takes nothing away.
  const shown = seen();
  assert.equal(applyTheme(doc, { light: false, vars: {} }), false);
  assert.deepEqual(seen(), shown);
});

// The stylesheet without its comments, and the declarations of each rule.
const css = readFileSync(new URL('../app.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, selector, body]) => [selector.trim(), body]);

test('the backdrop writes no colour of its own: each comes from a scene token whose default is in the stylesheet', () => {
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const svg = /<div class="backdrop" aria-hidden="true">([\s\S]*?)<\/div>/.exec(html)?.[1] || '';
  assert.match(svg, /<svg[\s\S]*<\/svg>/);
  // Each paint is none or one of its own gradients; no colour anywhere.
  for (const [, attr, value] of svg.matchAll(/\b(fill|stroke|stop-color|color|style)="([^"]*)"/g)) {
    assert.match(value, /^(none|url\(#bd-[\w-]+\))$/, `${attr}="${value}"`);
  }
  assert.doesNotMatch(svg, /#[0-9a-f]{3,8}\b|\b(rgba?|hsla?)\(|\b(white|black|red)\b/i);
  // The stylesheet paints each part of it, by class or by gradient, only with tokens.
  const backdrop = rules.filter(([selector]) => selector.startsWith('.backdrop'));
  const parts = [...svg.matchAll(/class="([\w-]+)"/g)].map((m) => `.${m[1]}`);
  const gradients = [...svg.matchAll(/<(?:radial|linear)Gradient id="([\w-]+)"/g)].map((m) => `#${m[1]}`);
  assert.ok(parts.length > 10 && gradients.length === 3, `${parts.length} ${gradients.length}`);
  for (const part of [...new Set(parts), ...gradients]) {
    assert.ok(backdrop.some(([selector]) => selector.split(/[\s,]+/).includes(part)), `nothing paints ${part}`);
  }
  const root = rules.find(([selector]) => selector === ':root')[1];
  const used = new Set();
  for (const [selector, body] of backdrop) {
    for (const [, prop, value] of body.matchAll(/([\w-]+)\s*:\s*([^;]+)/g)) {
      if (!/^(fill|stroke|stop-color|background)$/.test(prop)) continue;
      assert.doesNotMatch(value, /#|\b(rgba?|hsla?)\(/, `${selector} ${prop}: ${value}`);
      for (const [, name] of value.matchAll(/var\((--[\w-]+)\)/g)) used.add(name);
    }
  }
  for (const name of ['--sky-1', '--sky-2', '--sky-3', '--scene-halo', '--scene-neon', '--scene-beam', '--scene-rombo', '--scene-cube-top', '--scene-block-top', '--scene-edge', '--scene-vignette', '--bg']) {
    assert.ok(used.has(name), `${name} is not used`);
  }
  for (const name of used) assert.match(root, new RegExp(`(^|;)\\s*${name}: #[0-9a-f]{6};`), name);
  // Still, and painted once on its own layer.
  const own = backdrop.find(([selector]) => selector === '.backdrop')[1];
  assert.match(own, /contain: strict/);
  assert.doesNotMatch(own, /animation|transition/);
});

test('an answer that is no theme changes nothing', () => {
  const doc = { documentElement: {} };
  const seen = themeable(doc);
  applyTheme(doc, PAPER);
  const shown = seen();
  for (const answer of [null, undefined, 'x', {}, { light: true }, { light: true, vars: 'x' }, { light: 'yes', vars: PULSO.vars }, { light: false, vars: {} }, { light: false, vars: { bg: '#000', '--fg': 5 } }]) {
    assert.equal(applyTheme(doc, answer), false, JSON.stringify(answer));
    assert.deepEqual(seen(), shown, JSON.stringify(answer));
  }
});

test('the phone reads the theme when the machines stream opens, follows its theme event, and keeps the colours when a read fails', async () => {
  const host = { theme: PULSO };
  const p = page(host);
  const seen = themeable(p.document);
  let handlers;
  let link;
  p.context.__t.setStream((url, hs, onLink) => {
    if (url === 'api/events') [handlers, link] = [hs, onLink];
    return { close() {}, revive() {}, reopen() {} };
  });
  p.context.__t.openEvents();
  link(true, 0);
  await p.settle();
  assert.ok(p.gets.includes('api/theme'), p.gets.join());
  assert.equal(seen().vars['--bg'], '#141518');
  // Changed on the computer: the stream says so, no reload.
  handlers.theme(PAPER);
  assert.deepEqual(seen(), { vars: { ...PAPER.vars, 'color-scheme': 'light' }, bar: '#f7f6f3', scheme: 'light' });
  const shown = seen();
  // Reconnected while the host can't answer, or a host too old for it: the
  // colours stay.
  host.theme = new Error('the host could not be reached');
  link(true, 0);
  await p.settle();
  assert.deepEqual(seen(), shown);
  delete host.theme;
  link(true, 0);
  await p.settle();
  assert.deepEqual(seen(), shown);
  handlers.theme({ name: 'broken' });
  assert.deepEqual(seen(), shown);
  // A link that drops reads nothing.
  const asked = p.gets.length;
  link(false, 1);
  await p.settle();
  assert.equal(p.gets.length, asked);
});
