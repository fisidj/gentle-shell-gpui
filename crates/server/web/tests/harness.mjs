// The fake page and fake host the conversation, drawers, machines and i18n
// tests drive the phone client through: app.js run in a fake DOM with a fake
// `fetch`, history and clock. Not a test file: it registers no tests.
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import * as i18n from '../i18n.js';
import { COPIED_MS } from '../rich.js';

const js = readFileSync(new URL('../app.js', import.meta.url), 'utf8')
  .replace(/^import .*$/gm, '')
  .replace(/^export /gm, '')
  .replace(/^if \(globalThis\.document\) boot\(\);\s*$/m, '');
// rich.js's own markdown, run on the fake page when a test asks for it.
const richJs = readFileSync(new URL('../rich.js', import.meta.url), 'utf8')
  .replace(/^import .*$/gm, '')
  .replace(/^export /gm, '');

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
  get childNodes() { return this.children; }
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
  replaceWith(n) { const p = this.parent; if (!p) return; n.parent?._rm(n); p.children[p.children.indexOf(this)] = n; n.parent = p; this.parent = null; }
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
  // A tap, or with `{ detail: 0 }` a click from the keyboard (Enter or Space).
  click(init = {}) { for (const fn of this.listeners?.click || []) fn({ type: 'click', currentTarget: this, target: this, preventDefault() {}, ...init }); }
  // The page's focus, as `document.activeElement` reads it.
  focus() { if (this.doc) this.doc.activeElement = this; }
  blur() { if (this.doc?.activeElement === this) this.doc.activeElement = null; }
  querySelector() { return null; }
  // Where it sits: the page's `layout(el)` places it (`{ top }`), else the
  // whole page.
  getBoundingClientRect() { return { left: 0, top: 0, right: 390, bottom: 800, width: 390, height: 800, ...this.doc?.layout?.(this) }; }
  get scrollHeight() { return 0; }
  find(pred) { for (const c of this.children) { if (!(c instanceof FakeElement)) continue; if (pred(c)) return c; const r = c.find(pred); if (r) return r; } return null; }
}

export const MODELS = {
  opus: { provider: 'anthropic', id: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
  mythos: { provider: 'anthropic', id: 'claude-mythos-5-2', name: 'Claude Mythos 5.2' },
};

// A read the session's extension refuses, as its line says it: the host
// server passes that line on as is, with HTTP 200.
export class Refusal {
  constructor(code, message) { Object.assign(this, { code, message }); }
}
// A request the host server itself refuses with `status`, before or without
// asking the session (its allowlist answers 403).
export class ServerRefusal {
  constructor(status, message) { Object.assign(this, { status, message }); }
}

// A conversation on session `s` of machine `m`, through the client's own
// `request` and a fake `fetch` that answers as the host server does. The host
// answers `host.stats` for the session's stats when set, runs `host.model`, answers `host.binding` for the session's profile, and
// `host.permission` and `host.review` for its modes (refused as
// `unsupported_method`, as by a Gentle Shell too old for them, while either
// is not set). Its subagents are `host.agents`, its background processes
// `host.jobs`, the subagents' threads `host.threads` by id, and the agents
// defined `host.definitions` (refused the same way while not set). The
// project's conversations are `host.sessions`, an answer or a function of
// the `list_sessions` params that gives one, and a switch answers
// `host.switched` (each refused the same way while not set). The mode
// changes answer `host.setPermission`, `host.setReview`,
// `host.setBackground` and `host.cleared` (`clear_profile_binding`), the
// background policy reads `host.background`, and a profile applied answers
// `host.applied`: each an answer or a function of the params that gives one,
// the setters and the policy refused the same way while not set. The
// session feed's snapshot (`get_snapshot`) answers `host.feed`, an answer or
// a function of the params that gives one (refused the same way while not
// set). The
// screen's session stream reopened (to read the session anew) is counted in
// `reopens`. An answer may be a `Refusal`, a `ServerRefusal`, or an
// `Error`: a read the session never answers (502, as the server says it). It
// may also be a promise: the read waits for it. The session's repository
// answers `GET api/git` with `host.git`, an answer or a function of the view
// asked for that gives one, the same kinds as above but for a `Refusal`
// (its own refusal is `{ error }` with HTTP 200, as the server passes it
// on); a folder answers `GET api/browse` with `host.browse` and a file
// `GET api/file` with `host.file`, each an answer or a function of the `path`
// asked for, the same kinds; the desktop's workspaces answer
// `GET api/workspaces` with `host.workspaces`, an answer or a function that
// gives one, the same kinds (404, as on a host too old for them, while not
// set), and the desktop theme `GET api/theme` with `host.theme` the same
// way; each GET is in `gets`, and any other GET is 404. An icon is drawn as
// an `svg` naming it in `data-icon`. The phone asks for reduced
// motion while `host.reducedMotion` is set, and is a computer (a mouse or a
// trackpad: a fine pointer that hovers) while `host.pointer` is `'fine'`. Its texts are in `host.language`,
// English unless set. `clear_queue` answers what it took out of the queue,
// `host.queue` (`{ steering, followUp }`), and `abort` fails with
// `host.abort` when it is an `Error`. `host.layout(el)`, when set, says
// where an element sits (`{ top }`). What the reader copies goes in
// `copied`; the clipboard refuses it while `host.copyFails` is set. The
// session's commands (`get_commands`) answer `host.commands`, a list of them
// or a function that gives one, as Pi does; an `Error` is a read the session
// never answers (502), a string Pi's refusal (`success: false`); while not
// set the answer has no list. The page carries the bots' texts the host
// writes into it (index.html's `bot-text`) when `host.botText` is set: the
// catalogs by language, or the element's text as is when a string. Markdown
// is drawn by rich.js's own `markdown` while `host.rich` is set (a mermaid
// fence as plain code), else by a stand-in that shows the text as it came.
// The page lays nothing out: `resize(el)` tells the observers watching `el`
// that its size changed, as a browser does once a layout moved it.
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
    title: 'Gentle Shell', activeElement: null, documentElement: root, visibilityState: 'visible',
    getElementById: (id) => (id === 'screen' ? screen : id === 'banner' ? app.children[1]
      : id === 'bot-text' && host.botText !== undefined ? { textContent: typeof host.botText === 'string' ? host.botText : JSON.stringify(host.botText) } : null),
    querySelector: (selector) => (selector === '.app' ? app : null),
    get layout() { return host.layout; },
    ...listen('document'),
  };
  // The conversation's place in the browser's history: its entries, each with
  // its state and address, and the one shown (`host.history`, when set,
  // as a page reloaded on one of its entries). Going back or forward lands a
  // moment later, as `popstate`, as in a browser: until then the history
  // still stands where it was, and a second `go` asked for meanwhile is
  // queued and goes on from where the first one lands.
  const location = { hash: '#/s/m/s' };
  const history = {
    entries: [{ state: null, url: '#/s/m/s' }],
    at: 0,
    traversals: [],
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
      this.traversals.push(n);
      if (this.traversals.length === 1) setImmediate(() => this.land());
    },
    land() {
      const n = this.traversals.shift();
      const to = this.at + n;
      if (n !== 0 && to >= 0 && to < this.entries.length) {
        this.at = to;
        location.hash = this.entries[this.at].url;
        dispatch('window', 'popstate', { state: this.state });
      }
      if (this.traversals.length) setImmediate(() => this.land());
    },
    back() { this.go(-1); },
  };
  if (host.history) {
    history.entries = host.history.entries.map((entry) => ({ ...entry }));
    history.at = host.history.at;
    location.hash = history.entries[history.at].url;
  }
  const append = (el, children) => { for (const c of [children].flat(Infinity)) if (c != null && c !== false) el.append(c instanceof FakeElement || c instanceof FakeText ? c : String(c)); };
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
  // The resize observers the screen made, each with what it watches.
  const observers = [];
  class ResizeObserver {
    constructor(fn) { Object.assign(this, { fn, watched: [] }); observers.push(this); }
    observe(el) { this.watched.push(el); }
    disconnect() { this.watched = []; }
  }
  // The waits the screen set, by id, its repeating ones, and the time
  // `Date.now()` reads while `clock.now` is set.
  const timers = new Map();
  const intervals = new Map();
  let timerId = 0;
  const copied = [];
  const clock = { now: null };
  class FakeDate extends Date { static now() { return clock.now ?? super.now(); } }
  // Stand-ins for app.js's imports (stripped above), then what the screen
  // asks of the page.
  const context = {
    ...i18n,
    h, append, icon: (name) => Object.assign(new FakeElement('svg'), { attrs: { 'data-icon': name } }), surface: () => null, snapshotOf: () => null,
    markdown: (text) => { const el = new FakeElement('div'); el.append(String(text)); return el; },
    linkify: (text) => [String(text)],
    copyText: async (text) => { copied.push(text); return !host.copyFails; }, COPIED_MS,
    eventMessage: () => '', kindName: () => '', diffBlock: () => new FakeElement('div'),
    document, requestAnimationFrame: (f) => frames.push(f), cancelAnimationFrame() {}, ResizeObserver,
    setInterval: (fn, ms) => { intervals.set(++timerId, { fn, ms }); return timerId; },
    clearInterval: (id) => { intervals.delete(id); },
    setTimeout: (fn, ms) => { timers.set(++timerId, { fn, ms }); return timerId; },
    clearTimeout: (id) => { timers.delete(id); },
    Date: FakeDate,
    location, history, ...listen('window'),
    matchMedia: (query) => ({
      matches: (query === '(prefers-reduced-motion: reduce)' && Boolean(host.reducedMotion))
        || (query === '(hover: hover) and (pointer: fine)' && host.pointer === 'fine'),
    }),
  };
  context.globalThis = context;
  context.window = context;
  vm.createContext(context);
  if (host.rich) {
    Object.assign(context, { mermaidDiagram: () => null, diagramView: () => null });
    context.markdown = vm.runInContext(`(() => {\n${richJs}\nreturn markdown;\n})()`, context);
  }
  vm.runInContext(`${js}\n;globalThis.__t = { conversation, state, openEvents, setStream: (f) => { stream = f; }, setView: (v) => { view = v; } };`, context);
  const t = context.__t;
  // A picked image, as the page reads it (named by its file).
  context.readImage = async (file) => ({ type: 'image', mimeType: 'image/png', data: file.name, url: `data:image/png;base64,${file.name}` });
  t.state.machines = [{ id: 'm', name: 'pc', status: 'connected', sessions: [{ id: 's', title: 'T', cwd: '/w', state: 'idle' }] }];
  let handlers;
  let linkStatus; // what the stream says of its link: (up, refusals)
  const asked = [];
  const sent = []; // each Desktop request with its params
  const reopens = [];
  t.setStream((url, hs, status) => { handlers = hs; linkStatus = status; return { close() {}, revive() {}, reopen(next) { reopens.push(next || url); } }; });
  // An HTTP answer with a JSON body.
  const reply = (status, body) => ({ ok: status >= 200 && status < 300, status, statusText: status === 200 ? 'OK' : '', json: async () => body });
  // Each prompt or steer sent, waiting until the test accepts it, fails it
  // with the host's message (502, as when the machine does not answer in
  // time) or has the session refuse it (HTTP 200, `success: false`).
  const commands = [];
  const ran = []; // the type of each command sent
  const gets = []; // the address of each GET
  context.fetch = async (url, init) => {
    if (init?.body === undefined) {
      gets.push(url);
      const [route, query = ''] = url.split('?');
      const fake = { 'api/git': ['git', 'view'], 'api/browse': ['browse', 'path'], 'api/file': ['file', 'path'], 'api/workspaces': ['workspaces', null], 'api/theme': ['theme', null] }[route];
      if (!fake || host[fake[0]] === undefined && (fake[0] === 'workspaces' || fake[0] === 'theme')) return reply(404, { error: 'no such API' });
      const [name, param] = fake;
      const asked = new URLSearchParams(query).get(param);
      const answer = await (typeof host[name] === 'function' ? host[name](asked) : host[name]);
      if (answer instanceof Error) return reply(502, { error: answer.message });
      if (answer instanceof ServerRefusal) return reply(answer.status, { error: answer.message });
      return reply(200, answer ?? { error: 'no answer' });
    }
    const body = JSON.parse(init.body);
    if (url === 'api/command') ran.push(body.command.type);
    if (url === 'api/command' && (body.command.type === 'prompt' || body.command.type === 'steer')) {
      return new Promise((resolve) => commands.push({
        command: body.command,
        accept: () => resolve(reply(200, { type: 'response', command: body.command.type, success: true, data: { disposition: 'started' } })),
        fail: (message) => resolve(reply(502, { error: message })),
        refuse: (message) => resolve(reply(200, { type: 'response', command: body.command.type, success: false, error: message })),
      }));
    }
    if (url === 'api/command') {
      if (body.command.type === 'get_state') {
        await host.hold;
        return reply(200, { type: 'response', command: 'get_state', success: true, data: { model: host.model, thinkingLevel: 'high' } });
      }
      if (body.command.type === 'clear_queue' && host.queue) {
        return reply(200, { type: 'response', command: 'clear_queue', success: true, data: host.queue });
      }
      if (body.command.type === 'abort' && host.abort instanceof Error) return reply(502, { error: host.abort.message });
      if (body.command.type === 'get_commands' && host.commands !== undefined) {
        const answer = await (typeof host.commands === 'function' ? host.commands() : host.commands);
        if (answer instanceof Error) return reply(502, { error: answer.message });
        if (typeof answer === 'string') return reply(200, { type: 'response', command: 'get_commands', success: false, error: answer });
        return reply(200, { type: 'response', command: 'get_commands', success: true, data: { commands: answer } });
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
    const of = (answer) => (typeof answer === 'function' ? answer(body.params) : answer);
    const answers = {
      list_subagents: { agents: host.agents || [] }, list_jobs: { jobs: host.jobs || [] }, get_changes: { files: [], roots: [] },
      get_config: { value: { active: 'Clau-Normal', profiles: { 'Clau-Normal': {}, 'Clau-Experto': {} } } },
      get_profile_binding: host.binding,
      get_permission_mode: host.permission,
      get_review_mode: host.review,
      list_agent_definitions: host.definitions,
      get_subagent_thread: host.threads?.[body.params?.id],
      list_sessions: body.method === 'list_sessions' && typeof host.sessions === 'function' ? host.sessions(body.params) : host.sessions,
      switch_session: host.switched,
      set_permission_mode: body.method === 'set_permission_mode' && of(host.setPermission),
      set_review_mode: body.method === 'set_review_mode' && of(host.setReview),
      get_background_subagents: host.background,
      set_background_subagents: body.method === 'set_background_subagents' && of(host.setBackground),
      clear_profile_binding: body.method === 'clear_profile_binding' && of(host.cleared),
      apply_profile: body.method === 'apply_profile' && of(host.applied),
      get_snapshot: body.method === 'get_snapshot' && of(host.feed),
    };
    const answer = (await answers[body.method]) || undefined;
    if (answer instanceof Error) return reply(502, { error: answer.message });
    if (answer instanceof ServerRefusal) return reply(answer.status, { error: answer.message });
    if (answer instanceof Refusal) return line({ ok: false, error: { code: answer.code, message: answer.message } });
    // The extension's answer to a method it does not offer.
    const offered = !body.method.endsWith('_mode') && !['list_agent_definitions', 'list_sessions', 'switch_session', 'get_background_subagents', 'set_background_subagents', 'clear_profile_binding', 'get_snapshot'].includes(body.method) && (body.method !== 'get_subagent_thread' || host.threads);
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
  // message as `you` or `agent`, a message on its way or not sent marked so,
  // one on its way that says what it waits for marked with that text,
  // the images it carries counted, as thumbnails or as a count), the queued
  // list, the working line, the images waiting, and whether Send and Stop can
  // be tapped.
  const said = (el) => {
    if (!(el instanceof FakeElement) || el.hidden) return [];
    if (el.className === 'outbox') return el.children.flatMap(said);
    const images = (bubble) => {
      const shots = bubble.find((e) => e.className === 'shots');
      return shots ? i18n.t('count.images', { n: shots.children.length }) : bubble.find((e) => e.className === 'imgs')?.textContent;
    };
    const text = (bubble) => [bubble.children.find((e) => e.tag === 'span')?.textContent, images(bubble) && `[${images(bubble)}]`].filter(Boolean).join(' ');
    if (el.className === 'prompt') return [`you: ${text(el)}`];
    if (el.className === 'prompt pending') return [`you (${el.find((e) => e.className === 'pwait')?.textContent || 'sending'}): ${text(el)}`];
    // A steer waiting for the agent's step to end: its mark and actions.
    if (el.className === 'steer') {
      const buttons = el.find((e) => e.className === 'acts').children.map((b) => b.textContent);
      return [`you (${el.find((e) => e.className === 'pnote').textContent}): ${text(el.find((e) => e.className === 'prompt pending'))} [${buttons.join(', ')}]`];
    }
    if (el.className === 'unsent') {
      const bubble = el.find((e) => e.className === 'prompt failed');
      const buttons = el.find((e) => e.className === 'acts').children.map((b) => b.textContent);
      return [`you (${el.find((e) => e.className === 'fail').textContent}): ${text(bubble)} [${buttons.join(', ')}]`];
    }
    if (el.className === 'say') return [`agent: ${el.textContent}`];
    return [el.className];
  };
  const seen = () => {
    const thinking = screen.find((e) => /^thinking\b/.test(e.className));
    const phase = thinking.find((e) => e.className === 'phase');
    return {
      field: field().value,
      transcript: screen.find((e) => e.className === 'tx').children.flatMap(said),
      queued: screen.find((e) => e.className === 'queued').children.map((li) => li.textContent),
      working: thinking.hidden ? '' : [thinking.children[0].textContent, phase.children[1].textContent].filter(Boolean).join(' '),
      images: screen.find((e) => e.className === 'thumbs').children.length,
      send: screen.find((e) => e.className === 'round send').disabled ? 'blocked' : 'open',
      stop: thinking.hidden ? '' : thinking.find((e) => e.tag === 'button' && e.className === 'stop').disabled ? 'blocked' : 'open',
    };
  };
  // Run the waits of `ms` the screen set.
  const wait = async (ms) => {
    for (const [id, timer] of [...timers]) if (timer.ms === ms) { timers.delete(id); timer.fn(); }
    await settle();
  };
  // Run once each repeating wait of `ms` the screen set: one period passes.
  const interval = async (ms) => {
    for (const timer of [...intervals.values()]) if (timer.ms === ms) timer.fn();
    await settle();
  };
  return {
    document, view, screen, settle, chip, open, sheet, row, errors, asked, sent, run, button, tap, defined,
    context, commands, ran, gets, timers, clock, field, type, pick, send, seen, wait, interval, reopens, copied,
    snapshot: (snap) => handlers.snapshot(snap),
    record: (r) => handlers.record(r),
    ended: (data) => handlers.ended(data),
    // The host's machines stream's list, once `openEvents` opened it.
    machinesEvent: (list) => handlers.machines(list),
    link: (up, refusals) => linkStatus(up, refusals),
    where: () => screen.find((e) => e.className === 'where').textContent,
    app, state: t.state, history, location,
    // A key pressed on the page, and the system's Back.
    key: async (key) => { dispatch('document', 'keydown', { key, preventDefault() {} }); await settle(); },
    // A finger or the mouse put down on `el`, as the page hears it first.
    pointer: async (el) => { dispatch('document', 'pointerdown', { target: el }); await settle(); },
    // A key pressed in the composer's field (`mods`: shiftKey, ctrlKey,
    // metaKey, altKey, isComposing, keyCode), and whether the page kept the
    // key from the field (a new line not written).
    press: async (key, mods = {}) => {
      let prevented = false;
      for (const fn of field().listeners.keydown) fn({ key, shiftKey: false, ctrlKey: false, metaKey: false, altKey: false, isComposing: false, ...mods, target: field(), preventDefault() { prevented = true; } });
      await settle();
      return prevented;
    },
    back: async () => { history.back(); await settle(); },
    resize: async (el) => {
      for (const o of observers) if (o.watched.includes(el)) o.fn([{ target: el }]);
      await settle();
    },
  };
}
