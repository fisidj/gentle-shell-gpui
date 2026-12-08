// The conversation screen's header and chips, run against a fake page and a
// fake host: `node --test crates/server/web/tests/*.mjs`.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const js = readFileSync(new URL('../app.js', import.meta.url), 'utf8')
  .replace(/^import .*$/gm, '')
  .replace(/^export /gm, '')
  .replace(/^if \(globalThis\.document\) boot\(\);\s*$/m, '');

// Just enough of a DOM for the conversation screen: a tree, text, attributes,
// taps, focus, and whether a node is still on the page.
class FakeText {
  constructor(text) { this.text = text; this.parent = null; }
  get textContent() { return this.text; }
}
class FakeElement {
  constructor(tag) {
    Object.assign(this, { tag, children: [], parent: null, attrs: {}, className: '' });
    this.classList = { toggle() {} };
  }
  get isConnected() { let n = this; while (n.parent) n = n.parent; return n.tag === 'html'; }
  append(...nodes) { for (const c of nodes) { const n = typeof c === 'string' ? new FakeText(c) : c; n.parent?._rm(n); n.parent = this; this.children.push(n); } }
  _rm(n) { this.children.splice(this.children.indexOf(n), 1); n.parent = null; }
  replaceChildren(...nodes) { for (const c of this.children) c.parent = null; this.children = []; this.append(...nodes); }
  set textContent(v) { this.replaceChildren(new FakeText(String(v))); }
  get textContent() { return this.children.map((c) => c.textContent).join(''); }
  setAttribute(k, v) { this.attrs[k] = v; }
  addEventListener(type, fn) { ((this.listeners ||= {})[type] ||= []).push(fn); }
  click() { for (const fn of this.listeners?.click || []) fn({ type: 'click', currentTarget: this, target: this }); }
  focus() {}
  querySelector() { return null; }
  get scrollHeight() { return 0; }
  find(pred) { for (const c of this.children) { if (!(c instanceof FakeElement)) continue; if (pred(c)) return c; const r = c.find(pred); if (r) return r; } return null; }
}

const MODELS = {
  opus: { provider: 'anthropic', id: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
  mythos: { provider: 'anthropic', id: 'claude-mythos-5-2', name: 'Claude Mythos 5.2' },
};

// A conversation on session `s` of machine `m`; the host runs `host.model`,
// answers `host.binding` for the session's profile, and `host.permission` and
// `host.review` for its modes (refused, as by a Gentle Shell too old for
// them, while either is not set).
function page(host) {
  const root = new FakeElement('html');
  const app = new FakeElement('div');
  const screen = new FakeElement('div');
  root.append(app);
  app.append(screen, new FakeElement('div'));
  const document = {
    title: 'Gentle Shell', activeElement: null,
    getElementById: (id) => (id === 'screen' ? screen : id === 'banner' ? app.children[1] : null),
    querySelector: (selector) => (selector === '.app' ? app : null),
    addEventListener() {}, removeEventListener() {},
  };
  const append = (el, children) => { for (const c of [children].flat(Infinity)) if (c != null && c !== false) el.append(c instanceof FakeElement ? c : String(c)); };
  const h = (tag, attrs, ...children) => {
    const el = new FakeElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue;
      if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (k === 'class') el.className = v;
      else el.setAttribute(k, v === true ? '' : String(v));
    }
    append(el, children);
    return el;
  };
  const frames = [];
  // Stand-ins for app.js's imports (stripped above), then what the screen
  // asks of the page.
  const context = {
    h, append, icon: () => new FakeElement('svg'), markdown: () => new FakeElement('div'), surface: () => null, snapshotOf: () => null,
    eventMessage: () => '', kindName: () => '', diffBlock: () => new FakeElement('div'),
    document, requestAnimationFrame: (f) => frames.push(f), cancelAnimationFrame() {}, ResizeObserver: class { observe() {} disconnect() {} },
    setInterval: () => 1, clearInterval() {},
  };
  context.globalThis = context;
  vm.runInContext(`${js}\n;globalThis.__t = { conversation, state, setStream: (f) => { stream = f; }, setRequest: (f) => { request = f; } };`, vm.createContext(context));
  const t = context.__t;
  t.state.machines = [{ id: 'm', name: 'pc', status: 'connected', sessions: [{ id: 's', title: 'T', cwd: '/w', state: 'idle' }] }];
  let handlers;
  const asked = [];
  t.setStream((url, hs) => { handlers = hs; return { close() {}, revive() {} }; });
  t.setRequest(async (url, body) => {
    if (url === 'api/command') {
      if (body.command.type === 'get_state') { await host.hold; return { data: { model: host.model, thinkingLevel: 'high' } }; }
      return { data: {} };
    }
    asked.push(body.method);
    const answers = {
      list_subagents: { agents: [] }, list_jobs: { jobs: [] }, get_changes: { files: [], roots: [] },
      get_config: { value: { active: 'Clau-Normal', profiles: { 'Clau-Normal': {}, 'Clau-Experto': {} } } },
      get_profile_binding: host.binding,
      get_permission_mode: host.permission,
      get_review_mode: host.review,
    };
    // The extension's answer to a method it does not offer.
    if (body.method.endsWith('_mode') && answers[body.method] === undefined) {
      return { ok: false, error: { code: 'unsupported_method', message: `${body.method} is not supported` } };
    }
    return { ok: true, data: answers[body.method] ?? null };
  });
  const view = t.conversation('m', 's');
  const settle = async () => { for (let i = 0; i < 50; i++) { await new Promise((r) => setImmediate(r)); while (frames.length) frames.shift()(); } };
  const chipButton = (label) => screen.find((e) => e.className.startsWith('chip-btn') && String(e.attrs['aria-label']).startsWith(label));
  const chip = (label) => chipButton(label)?.textContent;
  // Tap the chip labelled `label` and let its sheet open.
  const open = async (label) => { chipButton(label).click(); await settle(); };
  const sheet = (title) => app.find((e) => e.attrs.role === 'dialog' && e.attrs['aria-label'] === title);
  // The value of the open sheet's row named `label`, if it has one.
  const row = (label) => app.find((e) => e.className === 'kv' && e.children[0]?.textContent === label)?.children[1]?.textContent;
  // Every error the page shows.
  const errors = () => { const found = []; app.find((e) => { if (e.className === 'err' && e.textContent) found.push(e.textContent); return false; }); return found; };
  return {
    document, view, screen, settle, chip, open, sheet, row, errors, asked,
    snapshot: (snap) => handlers.snapshot(snap),
    record: (r) => handlers.record(r),
    where: () => screen.find((e) => e.className === 'where').textContent,
  };
}

test('the header and the model chip name the model the session runs, not the snapshot’s; the profile chip names the bound profile', async () => {
  const host = { model: MODELS.mythos, binding: { kind: 'explicit', profile: 'Clau-Experto', origin: 'session' } };
  const p = page(host);
  p.snapshot({ state: { model: MODELS.opus, thinkingLevel: 'high' }, messages: [] });
  await p.settle();
  assert.equal(p.where(), 'pc · /w · claude-mythos-5-2');
  assert.equal(p.chip('Model'), 'Claude Mythos 5.2');
  assert.equal(p.chip('Profiles'), 'Clau-Experto');
});

test('a model read that lands after the screen is left gives the page no title back', async () => {
  const host = { model: MODELS.mythos, binding: { kind: 'inherited', profile: null, origin: null } };
  const p = page(host);
  p.snapshot({ state: { model: MODELS.opus }, messages: [] });
  await p.settle();
  let release;
  host.hold = new Promise((r) => { release = r; });
  p.record({ type: 'agent_settled' });
  await p.settle();
  p.view.leave();
  p.screen.replaceChildren(new FakeElement('main'));
  release();
  await p.settle();
  assert.equal(p.document.title, 'Gentle Shell');
});

test('the session sheet shows the session’s permission mode and review mode as the desktop app names them', async () => {
  const host = {
    model: MODELS.mythos,
    binding: { kind: 'inherited', profile: null, origin: null },
    permission: { mode: 'super-yolo', default_mode: 'normal' },
    review: { effective: 'disabled', source: 'global', scopes: { global: 'disabled', clone: 'unset' } },
  };
  const p = page(host);
  p.snapshot({ state: { model: MODELS.opus }, messages: [] });
  await p.settle();
  await p.open('Context used');
  assert.ok(p.sheet('Session'), 'the session sheet is open');
  assert.equal(p.row('Permission mode'), 'Super YOLO');
  assert.equal(p.row('Review mode'), 'Off');
});

test('a Gentle Shell too old to answer the mode reads leaves the session sheet without modes and shows no error', async () => {
  const host = { model: MODELS.mythos, binding: { kind: 'inherited', profile: null, origin: null } };
  const p = page(host);
  p.snapshot({ state: { model: MODELS.opus }, messages: [] });
  await p.settle();
  assert.deepEqual(p.asked.filter((m) => m.endsWith('_mode')), ['get_permission_mode', 'get_review_mode']);
  await p.open('Context used');
  assert.ok(p.sheet('Session'), 'the session sheet is open');
  assert.equal(p.row('Permission mode'), undefined);
  assert.equal(p.row('Review mode'), undefined);
  assert.deepEqual(p.errors(), []);
});

test('a mode read that fails keeps the modes last shown', async () => {
  const host = {
    model: MODELS.mythos,
    binding: { kind: 'inherited', profile: null, origin: null },
    permission: { mode: 'yolo', default_mode: 'normal' },
    review: { effective: 'enabled', source: 'default', scopes: { global: 'unset', clone: 'unset' } },
  };
  const p = page(host);
  p.snapshot({ state: { model: MODELS.opus }, messages: [] });
  await p.settle();
  // Both reads fail from now on; the turn's end reads them again.
  delete host.permission;
  delete host.review;
  p.record({ type: 'agent_settled' });
  await p.settle();
  assert.equal(p.asked.filter((m) => m === 'get_permission_mode').length, 2);
  assert.equal(p.asked.filter((m) => m === 'get_review_mode').length, 2);
  await p.open('Context used');
  assert.equal(p.row('Permission mode'), 'YOLO');
  assert.equal(p.row('Review mode'), 'On');
  assert.deepEqual(p.errors(), []);
});
