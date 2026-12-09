// The phone client's keyboard handling, run against a fake page:
// `node --test crates/server/web/tests/*.test.mjs`.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const js = readFileSync(new URL('../app.js', import.meta.url), 'utf8');

// A phone 796 tall with nothing focused, and `fitViewport` already run on it.
function harness() {
  const source = js.slice(js.indexOf('const KEYBOARD_MIN'), js.indexOf('function boot()')).replace('export function', 'function');
  const on = { viewport: {}, document: {}, window: {} };
  const listen = (map) => (type, fn) => (map[type] ||= []).push(fn);
  const vars = {};
  const timers = [];
  const scrolls = [];
  const clock = { now: 1000 };
  const viewport = { offsetTop: 0, height: 796, scale: 1, addEventListener: listen(on.viewport) };
  const classes = new Set();
  const classList = { toggle: (name, on) => (on ? classes.add(name) : classes.delete(name)), contains: (name) => classes.has(name) };
  const root = { clientHeight: 796, clientWidth: 440, classList, style: { setProperty: (name, value) => (vars[name] = value) } };
  const document = { activeElement: { tagName: 'BODY' }, documentElement: root, addEventListener: listen(on.document) };
  const window = { visualViewport: viewport, scrollY: 0, scrollTo: (x, y) => scrolls.push([x, y]), addEventListener: listen(on.window) };
  const context = { window, document, Math, Date: { now: () => clock.now }, setTimeout: (fn, ms) => timers.push({ fn, ms }) };
  vm.runInContext(`${source}\nfitViewport();`, vm.createContext(context));
  return {
    viewport,
    root,
    document,
    window,
    vars,
    timers,
    scrolls,
    clock,
    fire: (type) => on.viewport[type].forEach((fn) => fn()),
    resize: () => on.window.resize.forEach((fn) => fn()),
    // The waits still pending, and running those of one length.
    waits: (ms) => timers.filter((timer) => timer.ms === ms).length,
    run(ms) {
      const due = timers.filter((timer) => timer.ms === ms);
      for (const timer of due) timers.splice(timers.indexOf(timer), 1);
      due.forEach((timer) => timer.fn());
    },
    focus(tagName) {
      document.activeElement = { tagName };
      on.document.focusin.forEach((fn) => fn());
    },
    blur(next = { tagName: 'BODY' }) {
      on.document.focusout.forEach((fn) => fn());
      document.activeElement = next;
    },
    // A newer iOS with the keyboard open: the layout shrunk, the page panned.
    pan() {
      root.clientHeight = 447;
      Object.assign(viewport, { offsetTop: 98, height: 349 });
      window.scrollY = 98;
    },
  };
}

test('a layout left at full height: the shell follows the visible area and the page is never scrolled', () => {
  const h = harness();
  assert.deepEqual(h.vars, { '--app-top': '0px', '--app-height': '796px' });
  h.focus('TEXTAREA');
  Object.assign(h.viewport, { offsetTop: 211.4, height: 497.6 });
  h.window.scrollY = 211.4;
  h.fire('resize');
  assert.deepEqual(h.vars, { '--app-top': '211px', '--app-height': '497px' });
  // Pinch-zoomed: left as it was.
  Object.assign(h.viewport, { scale: 2, offsetTop: 10, height: 300 });
  h.fire('scroll');
  assert.deepEqual(h.vars, { '--app-top': '211px', '--app-height': '497px' });
  assert.deepEqual(h.scrolls, []);
});

test('a layout shrunk for the keyboard and panned: the shell fills it and the page is slid back once', () => {
  const h = harness();
  h.focus('TEXTAREA');
  h.pan();
  h.fire('resize');
  assert.deepEqual(h.vars, { '--app-top': '0px', '--app-height': '447px' });
  assert.deepEqual(h.scrolls, [[0, 0]]);
  // A second event right away waits its turn instead of scrolling again.
  h.fire('scroll');
  h.fire('scroll');
  assert.deepEqual(h.scrolls, [[0, 0]]);
  assert.equal(h.waits(250), 1);
  // The page back in place: nothing more to do.
  Object.assign(h.viewport, { offsetTop: 0, height: 447 });
  h.window.scrollY = 0;
  h.clock.now += 250;
  h.run(250);
  h.fire('scroll');
  assert.deepEqual(h.scrolls, [[0, 0]]);
  assert.deepEqual(h.vars, { '--app-top': '0px', '--app-height': '447px' });
});

test('a page that keeps panning: after twelve slides the shell follows the visible area, until the next focus', () => {
  const h = harness();
  h.focus('TEXTAREA');
  h.pan();
  for (let slide = 0; slide < 12; slide += 1) {
    h.fire('scroll');
    h.clock.now += 250;
  }
  assert.equal(h.scrolls.length, 12);
  assert.deepEqual(h.vars, { '--app-top': '0px', '--app-height': '447px' });
  h.fire('scroll');
  assert.equal(h.scrolls.length, 12);
  assert.deepEqual(h.vars, { '--app-top': '98px', '--app-height': '349px' });
  h.clock.now += 250;
  h.focus('TEXTAREA');
  assert.equal(h.scrolls.length, 13);
  assert.deepEqual(h.vars, { '--app-top': '0px', '--app-height': '447px' });
});

test('a keyboard that settles with no event from the visible area is still caught', () => {
  // By the window's resize.
  const resized = harness();
  resized.focus('TEXTAREA');
  Object.assign(resized.viewport, { offsetTop: 98, height: 349 });
  resized.window.scrollY = 98;
  resized.fire('resize');
  assert.deepEqual(resized.vars, { '--app-top': '98px', '--app-height': '349px' });
  resized.root.clientHeight = 447;
  resized.resize();
  assert.deepEqual(resized.vars, { '--app-top': '0px', '--app-height': '447px' });
  assert.equal(resized.scrolls.length, 1);
  // By the looks that follow a focus.
  const silent = harness();
  silent.focus('TEXTAREA');
  assert.deepEqual([300, 600, 1000].map(silent.waits), [1, 1, 1]);
  silent.pan();
  silent.run(300);
  assert.deepEqual(silent.vars, { '--app-top': '0px', '--app-height': '447px' });
  assert.equal(silent.scrolls.length, 1);
});

test('a rotation forgets the tallest layout of the other width', () => {
  const h = harness();
  Object.assign(h.root, { clientWidth: 956, clientHeight: 400 });
  Object.assign(h.viewport, { offsetTop: 50, height: 350 });
  h.resize();
  assert.deepEqual(h.vars, { '--app-top': '50px', '--app-height': '350px' });
});

test('a layout read short while it still changes is looked at again as it settles, so the shell is not left a header tall', () => {
  // On its side with the keyboard up the layout is 150 tall; turned upright,
  // the window's resize can come while the layout still reads that, and the
  // portrait height (keyboard still up) arrives with no event of its own.
  const h = harness();
  Object.assign(h.root, { clientWidth: 844, clientHeight: 150 });
  Object.assign(h.viewport, { offsetTop: 0, height: 150 });
  h.resize();
  h.focus('TEXTAREA');
  h.run(300);
  h.run(600);
  h.run(1000);
  h.clock.now += 5000;
  h.root.clientWidth = 390;
  h.resize();
  assert.deepEqual(h.vars, { '--app-top': '0px', '--app-height': '150px' });
  Object.assign(h.root, { clientHeight: 470 });
  Object.assign(h.viewport, { offsetTop: 0, height: 470 });
  assert.deepEqual([300, 600, 1000].map(h.waits), [1, 1, 1]);
  h.run(300);
  assert.deepEqual(h.vars, { '--app-top': '0px', '--app-height': '470px' });
});

test('the keyboard closing gives the shell back the whole layout, whichever comes first, with no event of its own too', () => {
  for (const order of ['viewport', 'layout', 'none']) {
    const h = harness();
    h.focus('TEXTAREA');
    h.pan();
    h.fire('resize');
    assert.deepEqual(h.vars, { '--app-top': '0px', '--app-height': '447px' }, order);
    h.blur();
    const viewport = () => Object.assign(h.viewport, { offsetTop: 0, height: 796 });
    const layout = () => { h.root.clientHeight = 796; };
    if (order === 'viewport') { viewport(); h.fire('resize'); layout(); h.resize(); }
    if (order === 'layout') { layout(); h.resize(); viewport(); h.fire('resize'); }
    if (order === 'none') { layout(); viewport(); }
    h.window.scrollY = 0;
    h.run(150);
    assert.deepEqual(h.vars, { '--app-top': '0px', '--app-height': '796px' }, order);
    assert.equal(h.root.classList.contains('keyboard'), false, order);
  }
});

test('the panel is never scrolled away from its content, and a question card gives up height before the composer', () => {
  // The panel clips its corners without being a box the browser can scroll:
  // with the keyboard up, a question card and the composer taller than the
  // panel had iOS scroll it to the caret, and that offset stayed once the
  // keyboard went (the composer mid-screen, the panel empty under it).
  const css = readFileSync(new URL('../app.css', import.meta.url), 'utf8');
  const rule = (selector) => new RegExp(`^${selector.replace('.', '\\.')} \\{([^}]*)\\}`, 'm').exec(css)?.[1] ?? '';
  assert.match(rule('.panel'), /overflow: hidden; overflow: clip/);
  // The questions scroll in what is left; the composer keeps its height.
  assert.match(rule('.asks'), /flex: 0 1 auto; min-height: 0;/);
  assert.match(rule('.asks'), /overflow-y: auto/);
  assert.match(rule('.composer'), /flex: none/);
});

test('the keyboard handling starts with the app', () => {
  assert.match(js, /function boot\(\) \{\r?\n\s*fitViewport\(\);/);
});

test('the room kept for the home indicator goes while the keyboard is up', () => {
  // A layout shrunk for the keyboard.
  const shrunk = harness();
  assert.equal(shrunk.root.classList.contains('keyboard'), false);
  shrunk.focus('TEXTAREA');
  shrunk.pan();
  shrunk.fire('resize');
  assert.equal(shrunk.root.classList.contains('keyboard'), true);
  // The keyboard gone.
  shrunk.root.clientHeight = 796;
  Object.assign(shrunk.viewport, { offsetTop: 0, height: 796 });
  shrunk.window.scrollY = 0;
  shrunk.fire('resize');
  assert.equal(shrunk.root.classList.contains('keyboard'), false);
  // A layout left at full height with a shorter visible area.
  const kept = harness();
  Object.assign(kept.viewport, { offsetTop: 211, height: 497 });
  kept.fire('resize');
  assert.equal(kept.root.classList.contains('keyboard'), true);
  // A browser bar is not a keyboard.
  const bar = harness();
  Object.assign(bar.viewport, { height: 756 });
  bar.fire('resize');
  assert.equal(bar.root.classList.contains('keyboard'), false);
});

test('a panned page is not slid back unless a field has the focus', () => {
  const h = harness();
  h.pan();
  h.fire('resize');
  assert.deepEqual(h.scrolls, []);
});

test('leaving a field puts the page back after 150 ms, unless another field took the focus', () => {
  for (const [next, count] of [
    [{ tagName: 'BODY' }, 1],
    [{ tagName: 'BUTTON' }, 1],
    [null, 1],
    [{ tagName: 'TEXTAREA' }, 0],
    [{ tagName: 'INPUT' }, 0],
    [{ tagName: 'SELECT' }, 0],
    [{ tagName: 'IFRAME' }, 0],
    [{ tagName: 'DIV', isContentEditable: true }, 0],
  ]) {
    const h = harness();
    h.blur(next);
    assert.deepEqual(h.timers.map((timer) => timer.ms), [150]);
    assert.deepEqual(h.scrolls, []);
    h.timers.splice(0).forEach((timer) => timer.fn());
    assert.equal(h.scrolls.length, count, String(next?.tagName));
  }
});

test('a home-screen app: the room for the home indicator goes with the keyboard and comes back', () => {
  const h = harness();
  h.root.clientHeight = 894;
  h.viewport.height = 894;
  h.resize();
  h.focus('TEXTAREA');
  h.root.clientHeight = 541;
  h.viewport.height = 541;
  h.fire('resize');
  assert.equal(h.root.classList.contains('keyboard'), true);
  h.blur();
  h.root.clientHeight = 894;
  h.viewport.height = 894;
  h.run(150);
  assert.equal(h.root.classList.contains('keyboard'), false);
});

test('an accessory bar under the threshold is not a keyboard', () => {
  const h = harness();
  h.focus('TEXTAREA');
  h.root.clientHeight = 726;
  h.viewport.height = 726;
  h.fire('resize');
  assert.equal(h.root.classList.contains('keyboard'), false);
});

test('only the keyboard takes away the bottom inset', () => {
  assert.match(readFileSync(new URL('../app.css', import.meta.url), 'utf8'), /html\.keyboard \.app \{ padding-bottom: 0 \}/);
});

test('form fields are 16px, so iOS does not zoom on focus and stop the keyboard handling', () => {
  const css = readFileSync(new URL('../app.css', import.meta.url), 'utf8');
  const rule = css.match(/^\.kb-move select, \.gform select, \.gform input, \.gform textarea \{([^}]*)\}/m)?.[1] ?? '';
  assert.match(rule, /font: inherit; font-size: var\(--title-size\)/);
  assert.match(css, /--title-size: 1rem;/);
});

test('an installed app asks for the whole screen with a root taller than its short viewport', () => {
  const css = readFileSync(new URL('../app.css', import.meta.url), 'utf8');
  assert.match(
    css,
    /@media \(display-mode: standalone\) \{\r?\n\s*html \{ min-height: min\(100lvh, calc\(100% \+ env\(safe-area-inset-top\)\)\) \}\r?\n\}/,
  );
});
