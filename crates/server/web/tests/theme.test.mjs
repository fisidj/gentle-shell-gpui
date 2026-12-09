// The desktop theme on the phone (S16): the colours of the theme chosen in
// the desktop app on the host computer, read when the machines stream opens
// (`GET api/theme`) and again on its `theme` event, applied without a
// reload: `node --test crates/server/web/tests/*.mjs`.
import test from 'node:test';
import assert from 'node:assert/strict';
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
  doc.documentElement.style = { setProperty: (name, value) => { style[name] = value; } };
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
