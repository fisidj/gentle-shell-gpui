// The conversation screen's header and chips, run against a fake page and a
// fake host: `node --test crates/server/web/tests/*.mjs`. drawers.test.mjs
// drives the same page: it imports `page` from here, and these tests run
// only when this file is the one run.
import nodeTest from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';
import * as i18n from '../i18n.js';

const test = pathToFileURL(process.argv[1] ?? '').href === import.meta.url ? nodeTest : () => {};

const js = readFileSync(new URL('../app.js', import.meta.url), 'utf8')
  .replace(/^import .*$/gm, '')
  .replace(/^export /gm, '')
  .replace(/^if \(globalThis\.document\) boot\(\);\s*$/m, '');

// Just enough of a DOM for the conversation screen: a tree, text, attributes,
// classes, taps, focus, hiding, removal, and whether a node is still on the
// page.
class FakeText {
  constructor(text) { this.text = text; this.parent = null; }
  get textContent() { return this.text; }
}
export class FakeElement {
  constructor(tag) {
    Object.assign(this, { tag, children: [], parent: null, attrs: {}, className: '', style: {} });
    if (tag === 'textarea' || tag === 'input') this.value = '';
    const names = () => this.className.split(/\s+/).filter(Boolean);
    this.classList = {
      contains: (name) => names().includes(name),
      toggle: (name, force) => {
        const has = names().includes(name);
        const want = force === undefined ? !has : Boolean(force);
        if (want !== has) this.className = (want ? [...names(), name] : names().filter((n) => n !== name)).join(' ');
        return want;
      },
    };
  }
  get tagName() { return this.tag.toUpperCase(); }
  get lastElementChild() { return this.children.findLast((c) => c instanceof FakeElement) || null; }
  get isConnected() { let n = this; while (n.parent) n = n.parent; return n.tag === 'html'; }
  append(...nodes) { for (const c of nodes) { const n = typeof c === 'string' ? new FakeText(c) : c; n.parent?._rm(n); n.parent = this; this.children.push(n); } }
  _rm(n) { this.children.splice(this.children.indexOf(n), 1); n.parent = null; }
  replaceChildren(...nodes) { for (const c of this.children) c.parent = null; this.children = []; this.append(...nodes); }
  set textContent(v) { this.replaceChildren(new FakeText(String(v))); }
  get textContent() { return this.children.map((c) => c.textContent).join(''); }
  setAttribute(k, v) { this.attrs[k] = v; }
  removeAttribute(k) { delete this.attrs[k]; }
  hasAttribute(k) { return k in this.attrs; }
  get hidden() { return 'hidden' in this.attrs; }
  set hidden(on) { if (on) this.attrs.hidden = ''; else delete this.attrs.hidden; }
  remove() { this.parent?._rm(this); }
  contains(n) { while (n && n !== this) n = n.parent; return n === this; }
  // The nearest of this element and its ancestors that a selector list of
  // tag names and `.class`es names.
  closest(selectors) {
    const names = selectors.split(',').map((s) => s.trim());
    for (let n = this; n instanceof FakeElement; n = n.parent) {
      if (names.some((s) => (s.startsWith('.') ? n.classList.contains(s.slice(1)) : n.tag === s))) return n;
    }
    return null;
  }
  addEventListener(type, fn) { ((this.listeners ||= {})[type] ||= []).push(fn); }
  removeEventListener(type, fn) { const list = this.listeners?.[type]; if (list?.includes(fn)) list.splice(list.indexOf(fn), 1); }
  click() { for (const fn of this.listeners?.click || []) fn({ type: 'click', currentTarget: this, target: this, preventDefault() {} }); }
  // The page's focus, as `document.activeElement` reads it.
  focus() { if (this.doc) this.doc.activeElement = this; }
  blur() { if (this.doc?.activeElement === this) this.doc.activeElement = null; }
  querySelector() { return null; }
  getBoundingClientRect() { return { left: 0, top: 0, right: 390, bottom: 800, width: 390, height: 800 }; }
  get scrollHeight() { return 0; }
  find(pred) { for (const c of this.children) { if (!(c instanceof FakeElement)) continue; if (pred(c)) return c; const r = c.find(pred); if (r) return r; } return null; }
}

export const MODELS = {
  opus: { provider: 'anthropic', id: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
  mythos: { provider: 'anthropic', id: 'claude-mythos-5-2', name: 'Claude Mythos 5.2' },
};

// A read the session's extension refuses, as its line says it: the host
// server passes that line on as is, with HTTP 200.
class Refusal {
  constructor(code, message) { Object.assign(this, { code, message }); }
}
// A request the host server itself refuses with `status`, before or without
// asking the session (its allowlist answers 403).
class ServerRefusal {
  constructor(status, message) { Object.assign(this, { status, message }); }
}

// A conversation on session `s` of machine `m`, through the client's own
// `request` and a fake `fetch` that answers as the host server does. The host
// answers `host.stats` for the session's stats when set, runs `host.model`, answers `host.binding` for the session's profile, and
// `host.permission` and `host.review` for its modes (refused as
// `unsupported_method`, as by a Gentle Shell too old for them, while either
// is not set). Its subagents are `host.agents`, their threads `host.threads`
// by id, and the agents defined `host.definitions` (refused the same way
// while not set). An answer may be a `Refusal`, a `ServerRefusal`, or an
// `Error`: a read the session never answers (502, as the server says it). It
// may also be a promise: the read waits for it. The phone asks for reduced
// motion while `host.reducedMotion` is set. Its texts are in `host.language`,
// English unless set.
export function page(host) {
  i18n.setLanguage(host.language ?? 'en');
  const root = new FakeElement('html');
  const app = new FakeElement('div');
  const screen = new FakeElement('div');
  root.append(app);
  app.append(screen, new FakeElement('div'));
  // What the page listens for, on the document and on the window.
  const listeners = { document: {}, window: {} };
  const listen = (on) => ({
    addEventListener: (type, fn) => { (listeners[on][type] ||= []).push(fn); },
    removeEventListener: (type, fn) => { listeners[on][type] = (listeners[on][type] || []).filter((f) => f !== fn); },
  });
  const dispatch = (on, type, event) => { for (const fn of [...(listeners[on][type] || [])]) fn(event); };
  const document = {
    title: 'Gentle Shell', activeElement: null, documentElement: root,
    getElementById: (id) => (id === 'screen' ? screen : id === 'banner' ? app.children[1] : null),
    querySelector: (selector) => (selector === '.app' ? app : null),
    ...listen('document'),
  };
  // The conversation's place in the browser's history: its entries, each with
  // its state and address, and the one shown. Going back or forward lands a
  // moment later, as `popstate`.
  const location = { hash: '#/s/m/s' };
  const history = {
    entries: [{ state: null, url: '#/s/m/s' }],
    at: 0,
    get state() { return this.entries[this.at].state; },
    pushState(state, _title, url) {
      this.entries.splice(this.at + 1, Infinity, { state, url: url ?? this.entries[this.at].url });
      this.at++;
      location.hash = this.entries[this.at].url;
    },
    replaceState(state, _title, url) {
      this.entries[this.at] = { state, url: url ?? this.entries[this.at].url };
      location.hash = this.entries[this.at].url;
    },
    go(n) {
      const to = Math.max(0, Math.min(this.entries.length - 1, this.at + n));
      if (to === this.at) return;
      this.at = to;
      Promise.resolve().then(() => {
        location.hash = this.entries[this.at].url;
        dispatch('window', 'popstate', { state: this.state });
      });
    },
    back() { this.go(-1); },
  };
  const append = (el, children) => { for (const c of [children].flat(Infinity)) if (c != null && c !== false) el.append(c instanceof FakeElement ? c : String(c)); };
  const h = (tag, attrs, ...children) => {
    const el = new FakeElement(tag);
    el.doc = document;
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
  // The waits the screen set, by id, and the time `Date.now()` reads while
  // `clock.now` is set.
  const timers = new Map();
  let timerId = 0;
  const clock = { now: null };
  class FakeDate extends Date { static now() { return clock.now ?? super.now(); } }
  // Stand-ins for app.js's imports (stripped above), then what the screen
  // asks of the page.
  const context = {
    ...i18n,
    h, append, icon: () => new FakeElement('svg'), surface: () => null, snapshotOf: () => null,
    markdown: (text) => { const el = new FakeElement('div'); el.append(String(text)); return el; },
    eventMessage: () => '', kindName: () => '', diffBlock: () => new FakeElement('div'),
    document, requestAnimationFrame: (f) => frames.push(f), cancelAnimationFrame() {}, ResizeObserver: class { observe() {} disconnect() {} },
    setInterval: () => 1, clearInterval() {},
    setTimeout: (fn, ms) => { timers.set(++timerId, { fn, ms }); return timerId; },
    clearTimeout: (id) => { timers.delete(id); },
    Date: FakeDate,
    location, history, ...listen('window'),
    matchMedia: (query) => ({ matches: query === '(prefers-reduced-motion: reduce)' && Boolean(host.reducedMotion) }),
  };
  context.globalThis = context;
  context.window = context;
  vm.runInContext(`${js}\n;globalThis.__t = { conversation, state, setStream: (f) => { stream = f; }, setView: (v) => { view = v; } };`, vm.createContext(context));
  const t = context.__t;
  // A picked image, as the page reads it (named by its file).
  context.readImage = async (file) => ({ type: 'image', mimeType: 'image/png', data: file.name, url: `data:image/png;base64,${file.name}` });
  t.state.machines = [{ id: 'm', name: 'pc', status: 'connected', sessions: [{ id: 's', title: 'T', cwd: '/w', state: 'idle' }] }];
  let handlers;
  const asked = [];
  const sent = []; // each Desktop request with its params
  t.setStream((url, hs) => { handlers = hs; return { close() {}, revive() {} }; });
  // An HTTP answer with a JSON body.
  const reply = (status, body) => ({ ok: status >= 200 && status < 300, status, statusText: status === 200 ? 'OK' : '', json: async () => body });
  // Each prompt or steer sent, waiting until the test accepts it or fails it
  // with the host's message.
  const commands = [];
  const ran = []; // the type of each command sent
  context.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    if (url === 'api/command') ran.push(body.command.type);
    if (url === 'api/command' && (body.command.type === 'prompt' || body.command.type === 'steer')) {
      return new Promise((resolve) => commands.push({
        command: body.command,
        accept: () => resolve(reply(200, { type: 'response', command: body.command.type, success: true, data: { disposition: 'started' } })),
        fail: (message) => resolve(reply(502, { error: message })),
      }));
    }
    if (url === 'api/command') {
      if (body.command.type === 'get_state') {
        await host.hold;
        return reply(200, { type: 'response', command: 'get_state', success: true, data: { model: host.model, thinkingLevel: 'high' } });
      }
      if (body.command.type === 'get_session_stats' && host.stats) {
        return reply(200, { type: 'response', command: 'get_session_stats', success: true, data: host.stats });
      }
      return reply(200, { type: 'response', command: body.command.type, success: true, data: {} });
    }
    asked.push(body.method);
    sent.push({ method: body.method, params: body.params });
    // The extension's line, as the host server passes it on.
    const line = (answer) => reply(200, { schema: 'gentle-shell.desktop-rpc/v1', kind: 'response', requestId: `web-desktop-${sent.length}`, ...answer });
    const answers = {
      list_subagents: { agents: host.agents || [] }, list_jobs: { jobs: [] }, get_changes: { files: [], roots: [] },
      get_config: { value: { active: 'Clau-Normal', profiles: { 'Clau-Normal': {}, 'Clau-Experto': {} } } },
      get_profile_binding: host.binding,
      get_permission_mode: host.permission,
      get_review_mode: host.review,
      list_agent_definitions: host.definitions,
      get_subagent_thread: host.threads?.[body.params?.id],
    };
    const answer = await answers[body.method];
    if (answer instanceof Error) return reply(502, { error: answer.message });
    if (answer instanceof ServerRefusal) return reply(answer.status, { error: answer.message });
    if (answer instanceof Refusal) return line({ ok: false, error: { code: answer.code, message: answer.message } });
    // The extension's answer to a method it does not offer.
    const offered = !body.method.endsWith('_mode') && body.method !== 'list_agent_definitions' && (body.method !== 'get_subagent_thread' || host.threads);
    if (!offered && answer === undefined) {
      return line({ ok: false, error: { code: 'unsupported_method', message: `${body.method} is not supported` } });
    }
    if (body.method === 'get_subagent_thread' && answer === undefined) {
      return line({ ok: false, error: { code: 'not_found', message: 'No such subagent' } });
    }
    return line({ ok: true, data: answer ?? null });
  };
  const view = t.conversation('m', 's');
  t.setView(view);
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
  // The open Subagents sheet's row for the subagent named `name`, a button
  // reading `text` within `el`, and a tap on one that lets what it reads land.
  const run = (name) => app.find((e) => e.tag === 'li' && e.children.some((c) => c.className === 'rh' && c.children[0]?.textContent === name));
  const button = (el, text) => el.find((e) => e.tag === 'button' && e.textContent === text);
  const tap = async (el) => { el.click(); await settle(); };
  // The Subagents sheet's section of the agents defined for the session.
  const defined = () => app.find((e) => e.className === 'defs');
  // The composer: its field, typing into it, picking images and tapping Send.
  const field = () => screen.find((e) => e.tag === 'textarea');
  const type = (text) => { field().value = text; };
  const pick = async (...names) => {
    const picker = screen.find((e) => e.tag === 'input' && e.attrs.type === 'file');
    for (const fn of picker.listeners.change) fn({ target: { files: names.map((name) => ({ name, type: 'image/png' })), value: '' } });
    await settle();
  };
  const send = async () => {
    const form = screen.find((e) => e.tag === 'form' && e.className === 'composer');
    for (const fn of form.listeners.submit) fn({ preventDefault() {} });
    await settle();
  };
  // What the reader sees of the conversation: the field, the transcript (each
  // message as `you` or `agent`, a message on its way or not sent marked so),
  // the queued list, the working line, the images waiting, and whether Send
  // and Stop can be tapped.
  const said = (el) => {
    if (!(el instanceof FakeElement) || el.hidden) return [];
    if (el.className === 'outbox') return el.children.flatMap(said);
    const images = (bubble) => bubble.find((e) => e.className === 'imgs')?.textContent;
    const text = (bubble) => [bubble.children[0].textContent, images(bubble) && `[${images(bubble)}]`].filter(Boolean).join(' ');
    if (el.className === 'prompt') return [`you: ${text(el)}`];
    if (el.className === 'prompt pending') return [`you (sending): ${text(el)}`];
    if (el.className === 'unsent') {
      const bubble = el.find((e) => e.className === 'prompt failed');
      const buttons = el.find((e) => e.className === 'acts').children.map((b) => b.textContent);
      return [`you (${el.find((e) => e.className === 'fail').textContent}): ${text(bubble)} [${buttons.join(', ')}]`];
    }
    if (el.className === 'say') return [`agent: ${el.textContent}`];
    return [el.className];
  };
  const seen = () => {
    const thinking = screen.find((e) => e.className === 'thinking');
    const phase = thinking.find((e) => e.className === 'phase');
    return {
      field: field().value,
      transcript: screen.find((e) => e.className === 'tx').children.flatMap(said),
      queued: screen.find((e) => e.className === 'queued').children.map((li) => li.textContent),
      working: thinking.hidden ? '' : [thinking.children[0].textContent, phase.children[1].textContent].filter(Boolean).join(' '),
      images: screen.find((e) => e.className === 'thumbs').children.length,
      send: screen.find((e) => e.className === 'round send').disabled ? 'blocked' : 'open',
      stop: thinking.hidden ? '' : thinking.find((e) => e.attrs['aria-label'] === 'Stop the agent').disabled ? 'blocked' : 'open',
    };
  };
  // Run the waits of `ms` the screen set.
  const wait = async (ms) => {
    for (const [id, timer] of [...timers]) if (timer.ms === ms) { timers.delete(id); timer.fn(); }
    await settle();
  };
  return {
    document, view, screen, settle, chip, open, sheet, row, errors, asked, sent, run, button, tap, defined,
    context, commands, ran, timers, clock, field, type, pick, send, seen, wait,
    snapshot: (snap) => handlers.snapshot(snap),
    record: (r) => handlers.record(r),
    where: () => screen.find((e) => e.className === 'where').textContent,
    app, state: t.state, history, location,
    // A key pressed on the page, and the system's Back.
    key: async (key) => { dispatch('document', 'keydown', { key, preventDefault() {} }); await settle(); },
    back: async () => { history.back(); await settle(); },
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

test('a mode answered with a value the desktop app does not name clears the mode shown and shows no error', async () => {
  const host = {
    model: MODELS.mythos,
    binding: { kind: 'inherited', profile: null, origin: null },
    permission: { mode: 'yolo', default_mode: 'normal' },
    review: { effective: 'enabled', source: 'default', scopes: { global: 'unset', clone: 'unset' } },
  };
  const p = page(host);
  p.snapshot({ state: { model: MODELS.opus }, messages: [] });
  await p.settle();
  await p.open('Context used');
  assert.equal(p.row('Permission mode'), 'YOLO');
  assert.equal(p.row('Review mode'), 'On');
  // The turn's end reads modes this phone has no name for.
  host.permission = { mode: 'paranoid', default_mode: 'normal' };
  host.review = { effective: 'sometimes', source: 'clone', scopes: { global: 'unset', clone: 'sometimes' } };
  p.record({ type: 'agent_settled' });
  await p.settle();
  assert.equal(p.asked.filter((m) => m === 'get_permission_mode').length, 2);
  assert.equal(p.asked.filter((m) => m === 'get_review_mode').length, 2);
  await p.open('Context used');
  assert.equal(p.row('Permission mode'), undefined);
  assert.equal(p.row('Review mode'), undefined);
  assert.deepEqual(p.errors(), []);
});

test('a review mode read the extension refuses alone keeps the permission mode row and shows no error', async () => {
  const host = {
    model: MODELS.mythos,
    binding: { kind: 'inherited', profile: null, origin: null },
    permission: { mode: 'auto', default_mode: 'normal' },
    review: new Refusal('unsupported_method', 'get_review_mode is not supported'),
  };
  const p = page(host);
  p.snapshot({ state: { model: MODELS.opus }, messages: [] });
  await p.settle();
  await p.open('Context used');
  assert.equal(p.row('Permission mode'), 'Auto');
  assert.equal(p.row('Review mode'), undefined);
  assert.deepEqual(p.errors(), []);
});

test('a mode read that fails once does not stop the next refresh from reading it and showing it', async () => {
  const host = {
    model: MODELS.mythos,
    binding: { kind: 'inherited', profile: null, origin: null },
    permission: new Error('the session did not answer the request'),
    review: { effective: 'enabled', source: 'default', scopes: { global: 'unset', clone: 'unset' } },
  };
  const p = page(host);
  p.snapshot({ state: { model: MODELS.opus }, messages: [] });
  await p.settle();
  // It answers from now on; the turn's end reads it again.
  host.permission = { mode: 'super-yolo', default_mode: 'normal' };
  p.record({ type: 'agent_settled' });
  await p.settle();
  assert.equal(p.asked.filter((m) => m === 'get_permission_mode').length, 2);
  await p.open('Context used');
  assert.equal(p.row('Permission mode'), 'Super YOLO');
  assert.equal(p.row('Review mode'), 'On');
  assert.deepEqual(p.errors(), []);
});

test('a refresh asked for while a mode read is pending is not lost: one more pass runs after it', async () => {
  const host = {
    model: MODELS.mythos,
    binding: { kind: 'inherited', profile: null, origin: null },
    permission: { mode: 'normal', default_mode: 'normal' },
    review: { effective: 'enabled', source: 'default', scopes: { global: 'unset', clone: 'unset' } },
  };
  const p = page(host);
  p.snapshot({ state: { model: MODELS.opus }, messages: [] });
  await p.settle();
  const reads = () => p.asked.filter((m) => m === 'get_permission_mode').length;
  // The turn's end starts a pass whose permission read stays pending.
  let release;
  host.permission = new Promise((resolve) => { release = resolve; });
  p.record({ type: 'agent_settled' });
  await p.settle();
  assert.equal(reads(), 2);
  // Another turn ends meanwhile, after the mode changed again: no second
  // pass while one runs.
  host.permission = { mode: 'super-yolo', default_mode: 'normal' };
  p.record({ type: 'agent_settled' });
  await p.settle();
  assert.equal(reads(), 2);
  release({ mode: 'yolo', default_mode: 'normal' });
  await p.settle();
  assert.equal(reads(), 3);
  await p.open('Context used');
  assert.equal(p.row('Permission mode'), 'Super YOLO');
  assert.deepEqual(p.errors(), []);
});

test('a slow review mode read no longer holds the chips: the profile, subagents and changes show as their reads land', async () => {
  let release;
  let bind;
  const host = {
    model: MODELS.mythos,
    binding: new Promise((resolve) => { bind = resolve; }),
    agents: AGENTS,
    permission: { mode: 'auto', default_mode: 'normal' },
    review: new Promise((resolve) => { release = resolve; }),
  };
  const p = page(host);
  p.snapshot({ state: { model: MODELS.opus }, messages: [] });
  await p.settle();
  // Every read was asked at once, and those that landed are shown.
  assert.deepEqual([...p.asked].sort(), ['get_changes', 'get_config', 'get_permission_mode', 'get_profile_binding', 'get_review_mode', 'list_jobs', 'list_subagents']);
  assert.equal(p.chip('Subagents'), '1');
  assert.equal(p.chip('Changes'), '0');
  // The binding lands while the review mode is still out: the chip names it
  // at once, with nothing else to redraw the bar.
  bind({ kind: 'explicit', profile: 'Clau-Experto', origin: 'session' });
  await p.settle();
  assert.equal(p.chip('Profiles'), 'Clau-Experto');
  await p.open('Context used');
  assert.equal(p.row('Permission mode'), 'Auto');
  assert.equal(p.row('Review mode'), undefined);
  // The pass is still running: a refresh asked now waits for it, then runs once.
  p.record({ type: 'agent_settled' });
  p.record({ type: 'agent_settled' });
  await p.settle();
  assert.equal(p.asked.filter((m) => m === 'get_review_mode').length, 1);
  release({ effective: 'enabled', source: 'default', scopes: { global: 'unset', clone: 'unset' } });
  await p.settle();
  assert.equal(p.asked.filter((m) => m === 'get_review_mode').length, 2);
  await p.open('Context used');
  assert.equal(p.row('Review mode'), 'On');
  assert.deepEqual(p.errors(), []);
});

test('the phone never asks to change a mode, and the mode rows do nothing when tapped', async () => {
  const host = {
    model: MODELS.mythos,
    binding: { kind: 'inherited', profile: null, origin: null },
    permission: { mode: 'yolo', default_mode: 'normal' },
    review: { effective: 'disabled', source: 'global', scopes: { global: 'disabled', clone: 'unset' } },
  };
  const p = page(host);
  p.snapshot({ state: { model: MODELS.opus }, messages: [] });
  await p.settle();
  p.record({ type: 'agent_settled' });
  await p.settle();
  await p.open('Context used');
  // Neither row, nor anything in it, listens for a tap.
  const listens = (el) => Boolean(el.listeners) || el.children.some((c) => c instanceof FakeElement && listens(c));
  for (const label of ['Permission mode', 'Review mode']) {
    const row = p.sheet('Session').find((e) => e.className === 'kv' && e.children[0]?.textContent === label);
    assert.ok(row, label);
    assert.equal(listens(row), false, label);
    for (const el of [row, ...row.children]) el.click?.();
  }
  await p.settle();
  assert.ok(p.sheet('Session'), 'the session sheet stays open');
  assert.deepEqual(p.sent.filter((r) => r.method.startsWith('set_')), []);
});

// Two subagents, as `list_subagents` answers them: one still running, one done.
const AGENTS = [
  { id: 'a1', agent: 'gentle-ai-worker', status: 'running', model: 'anthropic/claude-opus-5-5', thinking: 'high', lastStep: 'running', turns: 3, toolCalls: 2, activeTool: 'bash', usage: { cost: 0.2 } },
  { id: 'a2', agent: 'gentle-ai-explore', status: 'completed', model: null, thinking: null, lastStep: 'completed', turns: 1, toolCalls: 1, activeTool: null, usage: { cost: 0.01 } },
];
// The running one's thread, as `get_subagent_thread` answers it.
const THREAD = {
  id: 'a1',
  version: 4,
  items: [
    { kind: 'text', text: 'Mapping the repository layout.' },
    { kind: 'tool', name: 'read', args: '{"path":"crates/server/src/web.rs"}', running: false, isError: false, output: 'fn main() {}' },
    { kind: 'note', text: 'retrying (2/3)' },
    { kind: 'text', text: 'The allowlist lives in web.rs.' },
  ],
  dropped: 0,
  truncated: false,
};
// The agents defined for the session, as `list_agent_definitions` answers them.
const DEFINITIONS = {
  agents: [
    { name: 'explore', description: 'Global explorer.', scope: 'global', model: 'openai-codex/gpt-5.6-terra', thinking: 'high', mode: null, tools: ['read'], toolsTruncated: false },
    { name: 'worker', description: null, scope: 'project', model: null, thinking: null, mode: 'background', tools: [], toolsTruncated: false },
  ],
  truncated: false,
  problems: { invalid: 0, notices: 0 },
  subagentDefaults: { model: null, thinking: null, mode: 'task' },
  defaultOrchestrator: { status: 'unset' },
};
const INHERITED = { kind: 'inherited', profile: null, origin: null };

test('opening a subagent in the Subagents sheet shows its thread and asks for that subagent’s thread only', async () => {
  const host = { model: MODELS.mythos, binding: INHERITED, agents: AGENTS, threads: { a1: THREAD, a2: { ...THREAD, id: 'a2' } }, definitions: DEFINITIONS };
  const p = page(host);
  p.snapshot({ state: { model: MODELS.opus }, messages: [] });
  await p.settle();
  p.record({ type: 'agent_settled' });
  await p.settle();
  // The refresh passes read neither the threads nor the definitions.
  assert.deepEqual(p.asked.filter((m) => m === 'get_subagent_thread' || m === 'list_agent_definitions'), []);
  await p.open('Subagents');
  assert.ok(p.sheet('Subagents'), 'the subagents sheet is open');
  assert.deepEqual(p.asked.filter((m) => m === 'get_subagent_thread'), []);
  const row = p.run('gentle-ai-worker');
  await p.tap(p.button(row, 'Thread'));
  assert.deepEqual(p.sent.filter((r) => r.method === 'get_subagent_thread'), [{ method: 'get_subagent_thread', params: { id: 'a1' } }]);
  const thread = row.find((e) => e.className === 'tool-detail');
  assert.equal(thread.hidden, false);
  assert.match(thread.textContent, /Mapping the repository layout\./);
  assert.match(thread.textContent, /Read.*web\.rs.*Read 1 line/);
  assert.match(thread.textContent, /retrying \(2\/3\)/);
  assert.match(thread.textContent, /The allowlist lives in web\.rs\./);
  // The other subagent's thread stays closed, and Cancel stays on the running one.
  const other = p.run('gentle-ai-explore').find((e) => e.className === 'tool-detail');
  assert.equal(other.hidden, true);
  assert.equal(other.children.length, 0);
  assert.ok(p.button(row, 'Cancel'), 'Cancel stays');
  assert.equal(p.button(p.run('gentle-ai-explore'), 'Cancel'), null);
  assert.deepEqual(p.errors(), []);
  // Tapped again, the thread folds away without another read.
  await p.tap(p.button(row, 'Thread'));
  assert.equal(thread.hidden, true);
  assert.equal(p.asked.filter((m) => m === 'get_subagent_thread').length, 1);
});

test('the Subagents sheet lists the agents defined for the session with their description, model and effort', async () => {
  const host = { model: MODELS.mythos, binding: INHERITED, agents: [], threads: {}, definitions: DEFINITIONS };
  const p = page(host);
  p.snapshot({ state: { model: MODELS.opus }, messages: [] });
  await p.settle();
  await p.open('Subagents');
  assert.equal(p.asked.filter((m) => m === 'list_agent_definitions').length, 1);
  assert.match(p.sheet('Subagents').textContent, /No subagents in this session\./);
  const defined = p.defined();
  assert.equal(defined.children[0].textContent, 'Defined agents');
  const listed = defined.children[1].children.map((li) => li.children.map((c) => c.textContent));
  assert.deepEqual(listed, [['explore', 'Global explorer.', 'openai-codex/gpt-5.6-terra · high'], ['worker']]);
  assert.deepEqual(p.errors(), []);

  // None defined: the section says so.
  const none = page({ ...host, definitions: { ...DEFINITIONS, agents: [] } });
  none.snapshot({ state: { model: MODELS.opus }, messages: [] });
  await none.settle();
  await none.open('Subagents');
  assert.deepEqual(none.defined().children.map((c) => c.textContent), ['Defined agents', 'No agents defined for this session.']);
});

test('a thread or definitions read the session never answers shows the error in the Subagents sheet and nothing else changes', async () => {
  const silent = new Error('the session did not answer the request');
  const host = { model: MODELS.mythos, binding: INHERITED, agents: AGENTS, threads: { a1: silent }, definitions: silent };
  const p = page(host);
  p.snapshot({ state: { model: MODELS.opus }, messages: [] });
  await p.settle();
  await p.open('Subagents');
  // The definitions say why under their heading; the subagents are listed.
  assert.deepEqual(p.defined().children.map((c) => [c.className, c.textContent]), [['eyebrow', 'Defined agents'], ['err', 'the session did not answer the request']]);
  assert.ok(p.run('gentle-ai-worker'));
  assert.ok(p.run('gentle-ai-explore'));
  const chip = p.chip('Subagents');
  const before = p.asked.length;
  const row = p.run('gentle-ai-worker');
  await p.tap(p.button(row, 'Thread'));
  assert.deepEqual(p.asked.slice(before), ['get_subagent_thread']);
  const thread = row.find((e) => e.className === 'tool-detail');
  assert.deepEqual(thread.children.map((c) => [c.className, c.textContent]), [['err', 'the session did not answer the request']]);
  // Nothing else changed: both rows, their buttons, the section and the chip.
  assert.equal(p.run('gentle-ai-worker'), row);
  assert.ok(p.button(row, 'Cancel'));
  assert.ok(p.button(row, 'Thread'));
  assert.ok(p.button(p.run('gentle-ai-explore'), 'Thread'));
  assert.deepEqual(p.defined().children.map((c) => c.textContent), ['Defined agents', 'the session did not answer the request']);
  assert.equal(p.chip('Subagents'), chip);
  assert.deepEqual(p.errors(), ['the session did not answer the request', 'the session did not answer the request']);
});

test('a thread read that fails after one that worked keeps the thread last shown under the error', async () => {
  const host = { model: MODELS.mythos, binding: INHERITED, agents: AGENTS, threads: { a1: THREAD }, definitions: DEFINITIONS };
  const p = page(host);
  p.snapshot({ state: { model: MODELS.opus }, messages: [] });
  await p.settle();
  await p.open('Subagents');
  const row = p.run('gentle-ai-worker');
  await p.tap(p.button(row, 'Thread'));
  await p.tap(p.button(row, 'Thread'));
  // Opened again, its read fails this time.
  host.threads.a1 = new Error('the session did not answer the request');
  await p.tap(p.button(row, 'Thread'));
  assert.equal(p.asked.filter((m) => m === 'get_subagent_thread').length, 2);
  const thread = row.find((e) => e.className === 'tool-detail');
  assert.equal(thread.children[0].className, 'err');
  assert.equal(thread.children[0].textContent, 'the session did not answer the request');
  assert.match(thread.textContent, /Mapping the repository layout\..*The allowlist lives in web\.rs\./);
});

test('a thread the extension refuses as not found shows the extension’s message and keeps the thread last shown', async () => {
  const host = { model: MODELS.mythos, binding: INHERITED, agents: AGENTS, threads: { a1: THREAD }, definitions: DEFINITIONS };
  const p = page(host);
  p.snapshot({ state: { model: MODELS.opus }, messages: [] });
  await p.settle();
  await p.open('Subagents');
  const row = p.run('gentle-ai-worker');
  await p.tap(p.button(row, 'Thread'));
  await p.tap(p.button(row, 'Thread'));
  // Opened again, the extension no longer knows it.
  host.threads.a1 = new Refusal('not_found', 'No subagent a1 in this session.');
  await p.tap(p.button(row, 'Thread'));
  const thread = row.find((e) => e.className === 'tool-detail');
  assert.deepEqual([thread.children[0].className, thread.children[0].textContent], ['err', 'No subagent a1 in this session.']);
  assert.match(thread.textContent, /Mapping the repository layout\..*The allowlist lives in web\.rs\./);
  assert.deepEqual(p.errors(), ['No subagent a1 in this session.']);
  // Only a Gentle Shell too old for threads takes the button away.
  assert.ok(p.button(row, 'Thread'));
});

test('a read the host server refuses shows the server’s own message, as before', async () => {
  const host = {
    model: MODELS.mythos, binding: INHERITED, agents: AGENTS,
    threads: { a1: new ServerRefusal(403, 'the phone reads a subagent’s thread by its id only') },
    definitions: new ServerRefusal(403, 'list_agent_definitions is not offered to the phone'),
  };
  const p = page(host);
  p.snapshot({ state: { model: MODELS.opus }, messages: [] });
  await p.settle();
  await p.open('Subagents');
  assert.deepEqual(p.defined().children.map((c) => [c.className, c.textContent]), [['eyebrow', 'Defined agents'], ['err', 'list_agent_definitions is not offered to the phone']]);
  const row = p.run('gentle-ai-worker');
  await p.tap(p.button(row, 'Thread'));
  const thread = row.find((e) => e.className === 'tool-detail');
  assert.deepEqual(thread.children.map((c) => [c.className, c.textContent]), [['err', 'the phone reads a subagent’s thread by its id only']]);
  assert.ok(p.button(row, 'Thread'));
});

test('a Gentle Shell too old for threads and definitions leaves the Subagents sheet as it is today, with no Thread button left', async () => {
  const host = { model: MODELS.mythos, binding: INHERITED, agents: AGENTS };
  const p = page(host);
  p.snapshot({ state: { model: MODELS.opus }, messages: [] });
  await p.settle();
  await p.open('Subagents');
  assert.deepEqual(p.defined().children, []);
  await p.tap(p.button(p.run('gentle-ai-worker'), 'Thread'));
  assert.deepEqual(p.sent.filter((r) => r.method === 'get_subagent_thread'), [{ method: 'get_subagent_thread', params: { id: 'a1' } }]);
  // The refusal takes every Thread button away and says nothing.
  assert.equal(p.button(p.sheet('Subagents'), 'Thread'), null);
  assert.equal(p.sheet('Subagents').find((e) => e.className === 'tool-detail'), null);
  assert.ok(p.button(p.run('gentle-ai-worker'), 'Cancel'), 'Cancel stays');
  assert.ok(p.run('gentle-ai-explore'));
  assert.deepEqual(p.errors(), []);
  // Opened again, the sheet offers none either.
  await p.open('Subagents');
  assert.equal(p.button(p.sheet('Subagents'), 'Thread'), null);
  assert.deepEqual(p.defined().children, []);
  assert.equal(p.asked.filter((m) => m === 'get_subagent_thread').length, 1);
});

test('the conversation has the desktop’s layout: the header back to the Inbox, the status line with Stop, and the composer card with every chip, the output tokens and Send', async () => {
  const host = { model: MODELS.mythos, binding: INHERITED, stats: { contextUsage: { percent: 15 }, tokens: { output: 3300 } } };
  const p = page(host);
  p.snapshot({ state: { model: MODELS.opus, isStreaming: true }, messages: [] });
  await p.settle();
  const find = (el, pred) => el.find(pred);
  const labelled = (el, label) => find(el, (e) => e.attrs['aria-label'] === label);
  // The header: the session's name links back to the Inbox; Close beside it.
  const head = find(p.screen, (e) => e.className === 'convhead');
  const back = labelled(head, 'Back to Inbox');
  assert.equal(back.attrs.href, '#/');
  assert.equal(find(back, (e) => e.tag === 'h1').textContent, 'T');
  assert.ok(find(back, (e) => e.className === 'where'));
  assert.ok(labelled(head, 'Close this session'));
  // The status line above the composer, with Stop, while the agent works.
  const status = find(p.screen, (e) => e.className === 'thinking');
  assert.equal(status.hidden, false);
  assert.ok(labelled(status, 'Stop the agent'));
  // The composer card: the text, then attach, the chips and Send in one row.
  const card = find(p.screen, (e) => e.tag === 'form' && e.className === 'composer');
  assert.ok(find(card, (e) => e.tag === 'textarea'));
  const row = find(card, (e) => e.className === 'ctrls');
  assert.equal(row.children[0].attrs['aria-label'], 'Attach images');
  assert.equal(row.children.at(-1).attrs['aria-label'], 'Send to the running agent');
  const chips = labelled(row, 'Session').children.filter((e) => e.tag === 'button').map((e) => e.attrs['aria-label'].split(':')[0]);
  assert.deepEqual(chips, ['Model', 'Effort', 'Context used', 'Profiles', 'Subagents', 'Background processes', 'Changes']);
  const model = find(row, (e) => String(e.attrs['aria-label']).startsWith('Model'));
  assert.ok(find(model, (e) => e.className === 'dot'), 'the provider dot');
  assert.equal(p.chip('Model'), 'Claude Mythos 5.2');
  const context = find(row, (e) => String(e.attrs['aria-label']).startsWith('Context used'));
  assert.ok(find(context, (e) => e.className === 'ring ok'), 'the context ring');
  assert.equal(p.chip('Context used'), '15%');
  assert.equal(find(row, (e) => e.className === 'usage').textContent, 'out 3.3k');
  // Every chip still opens the sheet it opened.
  for (const [chip, title] of [['Model', 'Model'], ['Effort', 'Effort'], ['Context used', 'Session'], ['Profiles', 'Profiles'], ['Subagents', 'Subagents'], ['Background processes', 'Background processes'], ['Changes', 'Changes']]) {
    await p.open(chip);
    assert.ok(p.sheet(title), chip);
  }
});

test('without output tokens in the session’s stats the composer shows no output figure', async () => {
  const p = page({ model: MODELS.mythos, binding: INHERITED, stats: { contextUsage: { percent: 92 } } });
  p.snapshot({ state: { model: MODELS.opus }, messages: [] });
  await p.settle();
  assert.equal(p.screen.find((e) => e.className === 'usage'), null);
  assert.ok(p.screen.find((e) => e.className === 'ring bad'));
  // Idle: no status line.
  assert.equal(p.screen.find((e) => e.className === 'thinking').hidden, true);
});

// S9: what the reader sends shows the moment Send is tapped.
const HISTORY = [{ role: 'user', content: 'Hello' }, { role: 'assistant', content: [{ type: 'text', text: 'Hi' }] }];
const SAID = ['you: Hello', 'agent: Hi'];
const IDLE = { field: '', transcript: SAID, queued: [], working: '', images: 0, send: 'open', stop: '' };
const userRecord = (text) => ({ type: 'message_start', message: { role: 'user', content: [{ type: 'text', text }] } });
const image = (name) => ({ type: 'image', mimeType: 'image/png', data: name });

// A conversation with one exchange, idle unless `streaming`, its clock stopped.
async function conversationWith({ streaming = false } = {}) {
  const p = page({ model: MODELS.mythos, binding: INHERITED });
  p.clock.now = 1_000_000;
  p.snapshot({ state: { model: MODELS.opus, isStreaming: streaming }, messages: HISTORY });
  await p.settle();
  return p;
}

test('a prompt shows at once: the message marked as sending, an empty field and the working line counted from the tap, before the host answers', async () => {
  const p = await conversationWith();
  const trace = [];
  p.type('Fix the bug');
  await p.send();
  trace.push(['tap', p.seen()]);
  p.clock.now += 1000;
  p.commands[0].accept();
  await p.settle();
  trace.push(['accepted', p.seen()]);
  p.clock.now += 2000;
  p.record({ type: 'agent_start' });
  await p.settle();
  trace.push(['agent_start', p.seen()]);
  p.record(userRecord('Fix the bug'));
  await p.settle();
  trace.push(['user record', p.seen()]);
  const onItsWay = [...SAID, 'you (sending): Fix the bug'];
  assert.deepEqual(trace, [
    ['tap', { ...IDLE, transcript: onItsWay, working: '0s Thinking…', send: 'blocked', stop: 'blocked' }],
    ['accepted', { ...IDLE, transcript: onItsWay, working: '1s Thinking…', send: 'blocked', stop: 'blocked' }],
    ['agent_start', { ...IDLE, transcript: onItsWay, working: '3s Thinking…', send: 'open', stop: 'open' }],
    ['user record', { ...IDLE, transcript: [...SAID, 'you: Fix the bug'], working: '3s Thinking…', send: 'open', stop: 'open' }],
  ]);
  assert.deepEqual(p.commands.map((x) => x.command), [{ type: 'prompt', message: 'Fix the bug' }]);
});

test('a snapshot reloaded while the message is on its way, or just after it arrived, still shows it once', async () => {
  const p = await conversationWith();
  p.type('Fix the bug');
  await p.send();
  p.commands[0].accept();
  await p.settle();
  // Reconnected before Gentle Shell echoed it.
  p.snapshot({ state: { model: MODELS.opus }, messages: HISTORY });
  await p.settle();
  assert.deepEqual(p.seen(), { ...IDLE, transcript: [...SAID, 'you (sending): Fix the bug'], working: '0s Thinking…', send: 'blocked', stop: 'blocked' });
  p.record({ type: 'agent_start' });
  p.record(userRecord('Fix the bug'));
  await p.settle();
  assert.deepEqual(p.seen().transcript, [...SAID, 'you: Fix the bug']);
  // Reconnected just after.
  p.snapshot({ state: { model: MODELS.opus, isStreaming: true }, messages: [...HISTORY, { role: 'user', content: 'Fix the bug' }] });
  await p.settle();
  assert.deepEqual(p.seen().transcript, [...SAID, 'you: Fix the bug']);

  // The echo came while this phone was cut off: the snapshot holds it.
  const q = await conversationWith();
  q.type('Fix the bug');
  await q.send();
  q.snapshot({ state: { model: MODELS.opus, isStreaming: true }, messages: [...HISTORY, { role: 'user', content: 'Fix the bug' }] });
  await q.settle();
  assert.deepEqual(q.seen().transcript, [...SAID, 'you: Fix the bug']);
  q.commands[0].accept();
  await q.settle();
  assert.deepEqual(q.seen().transcript, [...SAID, 'you: Fix the bug']);
});

test('a message the host does not take stays as not sent, with the error, Retry and Edit; Edit gives its text and images back', async () => {
  const p = await conversationWith();
  await p.pick('a.png', 'b.png');
  p.type('Fix the bug');
  await p.send();
  assert.deepEqual(p.seen(), { ...IDLE, transcript: [...SAID, 'you (sending): Fix the bug [2 images]'], working: '0s Thinking…', send: 'blocked', stop: 'blocked' });
  p.commands[0].fail('pc is not reachable');
  await p.settle();
  assert.deepEqual(p.seen(), { ...IDLE, transcript: [...SAID, 'you (Not sent: pc is not reachable): Fix the bug [2 images] [Retry, Edit]'] });
  // What was typed meanwhile stays, after the text given back.
  p.type('and the test');
  await p.tap(p.button(p.screen, 'Edit'));
  assert.deepEqual(p.seen(), { ...IDLE, field: 'Fix the bug\nand the test', images: 2 });
  await p.send();
  assert.deepEqual(p.commands[1].command, { type: 'prompt', message: 'Fix the bug\nand the test', images: [image('a.png'), image('b.png')] });
});

test('Retry sends the same text and images again, marked as sending, and the real message takes its place', async () => {
  const p = await conversationWith();
  await p.pick('a.png');
  p.type('Fix the bug');
  await p.send();
  p.commands[0].fail('pc is not reachable');
  await p.settle();
  await p.tap(p.button(p.screen, 'Retry'));
  assert.equal(p.commands.length, 2);
  assert.deepEqual(p.commands[1].command, { type: 'prompt', message: 'Fix the bug', images: [image('a.png')] });
  assert.deepEqual(p.commands[1].command, p.commands[0].command);
  assert.deepEqual(p.seen(), { ...IDLE, transcript: [...SAID, 'you (sending): Fix the bug [1 image]'], working: '0s Thinking…', send: 'blocked', stop: 'blocked' });
  p.commands[1].accept();
  p.record({ type: 'agent_start' });
  p.record(userRecord('Fix the bug'));
  await p.settle();
  assert.deepEqual(p.seen().transcript, [...SAID, 'you: Fix the bug']);
});

test('a command the host takes that starts no turn ends the wait after the desktop’s grace: 1.5 s for slash text, which draws no message, 8 s otherwise', async () => {
  const p = await conversationWith();
  p.type('/handoff');
  await p.send();
  assert.deepEqual(p.seen(), { ...IDLE, working: '0s Thinking…', send: 'blocked', stop: 'blocked' });
  p.commands[0].accept();
  await p.settle();
  assert.deepEqual([...p.timers.values()].map((x) => x.ms), [1500]);
  assert.deepEqual(p.seen(), { ...IDLE, working: '0s Thinking…', send: 'blocked', stop: 'blocked' });
  await p.wait(1500);
  assert.deepEqual(p.seen(), IDLE);

  p.type('Fix the bug');
  await p.send();
  p.commands[1].accept();
  await p.settle();
  assert.deepEqual([...p.timers.values()].map((x) => x.ms), [8000]);
  assert.deepEqual(p.seen().transcript, [...SAID, 'you (sending): Fix the bug']);
  await p.wait(8000);
  assert.deepEqual(p.seen(), IDLE);
});

test('the wait for a message on its way ends when the screen is left', async () => {
  const p = await conversationWith();
  p.type('Fix the bug');
  await p.send();
  p.commands[0].accept();
  await p.settle();
  assert.equal(p.timers.size, 1);
  p.view.leave();
  assert.equal(p.timers.size, 0);
});

test('a message sent while the agent works shows at once in the queued list as sending, never in the transcript, until the queue lists it', async () => {
  const p = await conversationWith({ streaming: true });
  const working = { ...IDLE, working: '0s Thinking…', stop: 'open' };
  p.type('Use rg instead');
  await p.send();
  assert.deepEqual(p.seen(), { ...working, queued: ['Sending · Use rg instead'], send: 'blocked' });
  p.record({ type: 'queue_update', steering: ['Use rg instead'], followUp: [] });
  await p.settle();
  assert.deepEqual(p.seen(), { ...working, queued: ['Queued · Use rg instead'], send: 'blocked' });
  p.commands[0].accept();
  await p.settle();
  assert.deepEqual(p.seen(), { ...working, queued: ['Queued · Use rg instead'] });
  assert.deepEqual(p.commands.map((x) => x.command), [{ type: 'steer', message: 'Use rg instead' }]);
  // One the host refuses: its text back in the field, and the error.
  p.type('Stop editing');
  await p.send();
  p.commands[1].fail('pc is not reachable');
  await p.settle();
  assert.deepEqual(p.seen(), { ...working, field: 'Stop editing', queued: ['Queued · Use rg instead'] });
  assert.deepEqual(p.errors(), ['pc is not reachable']);
});

test('a second Send while a message is on its way is blocked and keeps what was typed', async () => {
  const p = await conversationWith();
  p.type('Fix the bug');
  await p.send();
  p.type('And the docs');
  await p.send();
  assert.equal(p.commands.length, 1);
  assert.equal(p.field().value, 'And the docs');
  assert.equal(p.field().placeholder, 'Message the agent…');
  p.commands[0].accept();
  await p.settle();
  await p.send();
  assert.equal(p.commands.length, 1);
  assert.equal(p.seen().send, 'blocked');
  // The turn started: Send steers it.
  p.record({ type: 'agent_start' });
  await p.settle();
  await p.send();
  assert.deepEqual(p.commands.map((x) => x.command), [{ type: 'prompt', message: 'Fix the bug' }, { type: 'steer', message: 'And the docs' }]);
});

test('while the agent works, Stop stays open and stops it, and the composer still steers, as before', async () => {
  const p = await conversationWith({ streaming: true });
  const stop = p.screen.find((e) => e.attrs['aria-label'] === 'Stop the agent');
  assert.equal(Boolean(stop.disabled), false);
  await p.tap(stop);
  assert.deepEqual(p.ran.filter((type) => type === 'abort'), ['abort']);
  assert.equal(Boolean(stop.disabled), false);
  assert.equal(p.field().placeholder, 'Steer the agent…');
  assert.equal(p.screen.find((e) => e.className === 'round send').attrs['aria-label'], 'Send to the running agent');
});

test('in Spanish the conversation’s own texts are Spanish, and what the reader and the agent wrote stays as it came', async () => {
  const p = page({
    language: 'es', model: MODELS.mythos, binding: { kind: 'inherited', profile: null, origin: null },
    stats: { contextUsage: { percent: 15 }, tokens: { output: 3300 } },
    permission: { mode: 'yolo', default_mode: 'normal' },
    review: { effective: 'enabled', source: 'default', scopes: { global: 'unset', clone: 'unset' } },
  });
  p.snapshot({ state: { model: MODELS.opus, thinkingLevel: 'high' }, messages: [
    { role: 'user', content: 'Fix the bug' },
    { role: 'assistant', content: [{ type: 'thinking', thinking: 'hmm' }, { type: 'text', text: 'Done, the tests pass.' }, { type: 'toolCall', id: 'b1', name: 'bash', arguments: { command: 'cargo test' } }] },
    { role: 'toolResult', toolCallId: 'b1', isError: true, content: [{ type: 'text', text: 'boom\nexited with code 2' }] },
  ] });
  await p.settle();
  const text = (cls) => p.screen.find((e) => e.className === cls)?.textContent;
  assert.equal(p.seen().transcript[0], 'you: Fix the bug');
  assert.equal(text('tl'), 'Pensamiento');
  assert.equal(text('md'), 'Done, the tests pass.');
  assert.deepEqual(['name', 'arg', 'res bad'].map(text), ['Bash', 'cargo test', 'Código de salida 2']);
  assert.equal(p.field().placeholder, 'Escribe al agente…');
  assert.equal(p.screen.find((e) => e.className === 'round send').attrs['aria-label'], 'Enviar');
  assert.equal(p.screen.find((e) => e.className === 'round attach').attrs['aria-label'], 'Adjuntar imágenes');
  assert.equal(p.chip('Modelo: '), 'Claude Mythos 5.2');
  assert.equal(p.chip('Contexto usado'), '15%');
  assert.equal(p.chip('Perfiles'), 'Clau-Normal');
  assert.equal(text('usage'), 'salida 3.3k');
  assert.equal(p.document.title, 'T · Gentle Shell');
  await p.open('Contexto usado');
  assert.ok(p.sheet('Sesión'), 'the session panel is open');
  assert.equal(p.row('Modo de permisos'), 'YOLO');
  assert.equal(p.row('Modo de revisión'), 'Activada');
  assert.equal(p.row('Contexto'), '15%');
  assert.ok(p.button(p.sheet('Sesión'), 'Compactar el contexto ahora'));
  p.record({ type: 'agent_start' });
  await p.settle();
  assert.equal(p.screen.find((e) => e.className === 'phase').textContent, '✻Pensando…');
  assert.equal(p.screen.find((e) => e.className === 'stop').attrs['aria-label'], 'Detener al agente');
  assert.equal(p.field().placeholder, 'Guía al agente…');
  assert.equal(p.screen.find((e) => e.className === 'round send').attrs['aria-label'], 'Enviar al agente que está trabajando');
});
