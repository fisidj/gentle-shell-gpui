// Gentle Shell on the phone: the host's sessions across every machine, by
// state; a session's conversation; and new sessions. It speaks the host
// server's HTTP API: Server-Sent Events in (api/events, api/session) and JSON
// POSTs out (api/command, api/answer, api/open), plus api/browse, api/file
// and api/git.
// Agent text is untrusted: it only ever reaches the page as text nodes.

import { h, append, icon } from './dom.js';
import { markdown, linkify, copyText, COPIED_MS } from './rich.js';
import { surface, snapshotOf, eventMessage, kindName, diffBlock } from './surfaces.js';
import { t, locale, language, setLanguage, pickLanguage, phoneLanguages, readChoice, saveChoice } from './i18n.js';

// Absent when the unit tests import the pure helpers below.
const screen = globalThis.document?.getElementById('screen');
const banner = globalThis.document?.getElementById('banner');

// ---------------------------------------------------------------------------
// Formatting

function basename(path) {
  if (!path) return '';
  const trimmed = String(path).replace(/[\\/]+$/, '');
  return trimmed.split(/[\\/]/).pop() || trimmed || '/';
}

function clip(text, max) {
  const line = String(text);
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

function firstLine(text, max = 120) {
  return clip(String(text || '').trim().split('\n')[0] || '', max);
}

// A unix-ms time a Date can hold; anything else reads as an unknown time.
export function validTime(ms) {
  return typeof ms === 'number' && Number.isFinite(ms) && Math.abs(ms) <= 8.64e15;
}
export function ago(ms) {
  if (!validTime(ms)) return t('time.unknown');
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 10) return t('time.now');
  if (s < 60) return t('time.seconds', { n: s });
  const m = Math.floor(s / 60);
  if (m < 60) return t('time.minutes', { n: m });
  const hours = Math.floor(m / 60);
  if (hours < 24) return t('time.hours', { n: hours });
  return t('time.days', { n: Math.floor(hours / 24) });
}

// How long ago `ms` was, as a phrase: `5m ago`, `just now`.
function since(ms) {
  if (!validTime(ms)) return t('time.unknown');
  return Math.round((Date.now() - ms) / 1000) < 10 ? t('time.just_now') : t('time.ago', { time: ago(ms) });
}

function clock(ms) {
  if (!validTime(ms)) return t('time.unknown');
  const at = new Date(ms);
  const time = at.toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit' });
  if (at.toDateString() === new Date().toDateString()) return time;
  return `${at.toLocaleDateString(locale(), { month: 'short', day: 'numeric' })} ${time}`;
}

function elapsed(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

// "last seen 10:02", or nothing for a machine that never answered.
function lastSeen(machine) {
  return machine.lastSeen ? t('machine.last_seen', { time: clock(machine.lastSeen) }) : '';
}

// Said once: "Not reachable · last seen 10:02", or just "Not reachable".
function unreachableText(machine) {
  const seen = lastSeen(machine);
  return seen ? t('machine.unreachable_since', { seen }) : t('machine.unreachable');
}

const OS = { macos: 'macOS', darwin: 'macOS', linux: 'Linux', windows: 'Windows' };
function osName(os) {
  return OS[String(os || '').toLowerCase()] || os || '';
}
function osIcon(os) {
  const name = String(os || '').toLowerCase();
  if (name === 'windows') return 'desk';
  if (name === 'macos' || name === 'darwin') return 'laptop';
  return 'server';
}

// ---------------------------------------------------------------------------
// Host connection: the machines and their sessions

const state = {
  machines: null, // null until the first `machines` event
  linked: false, // the events stream is open
  tried: false, // a connection attempt finished, either way
  openShown: false, // the Open group, folded until asked
  latest: new Map(), // `${machine}\n${session}` -> {lead, code} seen in its records
  workspaces: null, // the desktop's workspaces last read (`desktopWorkspaces`)
  favourites: null, // the host computer's Favourites last read (`computerFavourites`)
};

const key = (machine, session) => `${machine}\n${session}`;
const sessionHref = (machine, session) =>
  `#/s/${encodeURIComponent(machine)}/${encodeURIComponent(session)}`;

function hostMachine() {
  return (state.machines || []).find((m) => m.host) || null;
}
function hostName() {
  return hostMachine()?.name || t('host.fallback');
}
function findSession(machineId, sessionId) {
  const machine = (state.machines || []).find((m) => m.id === machineId) || null;
  const session = machine?.sessions?.find((s) => s.id === sessionId) || null;
  return { machine, session };
}

// One EventSource with automatic reconnection. The browser retries on its
// own after a dropped connection; when it gives up (an HTTP error), retry
// with backoff, and right away when the phone comes back online or to the
// foreground.
// `onLink(up, refusals)` counts the refusals since the stream last opened.
function stream(url, handlers, onLink) {
  let source = null;
  let timer = 0;
  let retry = 0;
  let refusals = 0;
  let stopped = false;
  const open = () => {
    clearTimeout(timer);
    if (stopped) return;
    source?.close();
    source = new EventSource(url);
    source.addEventListener('open', () => {
      retry = 0;
      refusals = 0;
      onLink(true, 0);
    });
    source.addEventListener('error', () => {
      const refused = source.readyState === EventSource.CLOSED;
      if (refused) refusals++;
      onLink(false, refusals);
      if (refused && !stopped) {
        timer = setTimeout(open, Math.min(15000, 1000 * 2 ** retry++));
      }
    });
    for (const [name, handle] of Object.entries(handlers)) {
      source.addEventListener(name, (event) => {
        let data;
        try {
          data = JSON.parse(event.data);
        } catch {
          return;
        }
        handle(data);
      });
    }
  };
  const revive = () => {
    if (!stopped && (!source || source.readyState === EventSource.CLOSED)) open();
  };
  open();
  return {
    revive,
    // Connect anew now, as after a dropped connection: the host's stream
    // starts again from a fresh snapshot; from `next` on, when given.
    reopen(next) {
      if (next) url = next;
      if (!stopped) open();
    },
    close() {
      stopped = true;
      clearTimeout(timer);
      source?.close();
    },
  };
}

// An inbox card's latest action holds only while its session keeps the state
// and since it was seen under.
function forgetStaleLatest(before, after) {
  const sessions = (list) => new Map((list || []).flatMap((m) => (m?.sessions || []).map((s) => [key(m.id, s.id), s])));
  const was = sessions(before);
  const now = sessions(after);
  for (const k of [...state.latest.keys()]) {
    const prev = was.get(k);
    const next = now.get(k);
    if (prev && (!next || next.state !== prev.state || next.since !== prev.since)) state.latest.delete(k);
  }
}

let events = null; // the host's machines stream, opened by boot()
function openEvents() {
  return stream(
    'api/events',
    {
      machines(list) {
        if (!Array.isArray(list)) return;
        forgetStaleLatest(state.machines, list);
        state.machines = list;
        state.linked = true;
        state.tried = true;
        showBanner();
        view?.machines?.(list);
      },
      // The desktop theme changed on the host computer.
      theme(answer) {
        applyTheme(document, answer);
      },
    },
    (up) => {
      state.linked = up;
      state.tried = true;
      showBanner();
      // Opened (again): the theme now, as it may have changed meanwhile.
      if (up) request('api/theme').then((answer) => applyTheme(document, answer), () => {});
    },
  );
}

// The tokens the last theme set on each page's root.
const themed = new WeakMap();

// The colours of the theme chosen in the desktop app on the host computer
// (`GET api/theme` and the machines stream's `theme` event: `{name, light,
// vars}`, `vars` app.css's colour tokens by name, the backdrop's scene's
// among them), on `doc`'s root; a token the last theme set and this one
// doesn't send goes back to app.css's (a theme that names no colours of its
// own sends no scene, so the phone's own comes back). A light theme turns
// the page's colour scheme and the browser bar light, a dark one gives the
// bar back the backdrop's colour. Anything else is no theme and changes
// nothing (false), so the colours shown stay.
export function applyTheme(doc, answer) {
  const vars = answer?.vars;
  if (typeof answer?.light !== 'boolean' || !vars || typeof vars !== 'object') return false;
  const tokens = Object.entries(vars).filter(([name, value]) => name.startsWith('--') && typeof value === 'string');
  if (!tokens.length) return false;
  const root = doc.documentElement;
  const sent = new Set(tokens.map(([name]) => name));
  for (const name of themed.get(root) ?? []) if (!sent.has(name)) root.style.removeProperty(name);
  themed.set(root, sent);
  for (const [name, value] of tokens) root.style.setProperty(name, value);
  const scheme = answer.light ? 'light' : 'dark';
  root.style.setProperty('color-scheme', scheme);
  doc.querySelector('meta[name="color-scheme"]')?.setAttribute('content', scheme);
  const bar = doc.querySelector('meta[name="theme-color"]');
  if (bar) {
    if (!bar.hasAttribute('data-dark')) bar.setAttribute('data-dark', bar.getAttribute('content'));
    const light = answer.light && typeof vars['--bg'] === 'string';
    bar.setAttribute('content', light ? vars['--bg'] : bar.getAttribute('data-dark'));
  }
  return true;
}

function reviveAll() {
  events?.revive();
  view?.revive?.();
}

function showBanner() {
  let text = null;
  if (!state.linked && state.tried) {
    text = state.machines
      ? t('banner.disconnected', { host: hostName() })
      : t('banner.unreachable');
  } else if (view?.streamDown?.()) {
    text = t('banner.session_lost');
  }
  banner.hidden = !text;
  banner.replaceChildren(...(text ? [icon('off'), h('span', {}, text)] : []));
}

// ---------------------------------------------------------------------------
// POSTs and GETs, with the host's refusal as the error

async function request(url, body) {
  let response;
  try {
    response = await fetch(url, body === undefined
      ? { headers: { accept: 'application/json' } }
      : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  } catch {
    throw new Error(t('request.unreachable', { host: hostName() }));
  }
  let data = null;
  try {
    data = await response.json();
  } catch {
    // An empty or non-JSON body; the status says the rest.
  }
  if (!response.ok || data?.success === false || data?.error || data?.type === 'error') {
    // A Desktop request the session's extension refused comes back as its
    // line, as is, with `error` as `{ code, message }`: its message and code
    // are the error's. The host's own refusals say why as text.
    const refusal = data?.error && typeof data.error === 'object' ? data.error : null;
    const answered = () => t('request.answered', { host: hostName(), status: `${response.status} ${response.statusText}`.trim() });
    if (refusal) throw Object.assign(new Error(refusal.message || refusal.code || answered()), { code: refusal.code });
    // `reason`: why, for the code (`api/favourites`), when the host says it.
    const reason = typeof data?.reason === 'string' ? data.reason : undefined;
    // `refused`: the request reached the machine, whose server said no, as
    // text with HTTP 200 (the bots' routes pass it on so).
    const refused = response.ok && typeof data?.error === 'string';
    throw Object.assign(new Error(data?.error || data?.message || answered()), { status: response.status, reason, refused });
  }
  return data;
}

// A Desktop request (`method`, `params`) to Gentle Shell's extension in a
// session: its `data`, or the extension's refusal as the error.
async function desktop(machine, session, method, params = {}) {
  const answer = await request('api/desktop', { machine, session, method, params });
  if (answer?.ok === false) throw new Error(answer.error?.message || answer.error?.code || t('request.failed', { method }));
  return answer?.data ?? null;
}

// A bottom sheet over the screen (full screen with `full`), closed by its
// button, the backdrop or Escape. It answers its close function. As a
// drawer does, it holds the keyboard while it shows: what is behind it is
// inert (what was already stays so), the focus goes into it and, once it
// closes, back to what opened it.
let sheetOpen = null;
function openSheet(title, content, { full = false } = {}) {
  sheetOpen?.();
  const back = h('div', { class: `sheet-back${full ? ' full' : ''}` });
  const body = h('div', { class: 'sheet-body' });
  append(body, content);
  const shell = document.querySelector('.app');
  const covered = Array.from(shell?.children ?? []).filter((el) => !el.hasAttribute('inert'));
  let open = true;
  const close = () => {
    if (!open) return;
    open = false;
    back.remove();
    for (const el of covered) el.removeAttribute('inert');
    document.removeEventListener('keydown', onKey);
    if (sheetOpen === close) sheetOpen = null;
    opener?.focus?.();
  };
  const onKey = (e) => {
    if (e.key === 'Escape') close();
  };
  const opener = document.activeElement;
  const heading = h('h2', { tabindex: '-1' }, title);
  back.append(h('section', { class: 'sheet', role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
    h('header', {}, heading, h('button', { class: 'iconbtn', type: 'button', 'aria-label': t('common.close'), onclick: close }, icon('x'))),
    body));
  back.addEventListener('click', (e) => {
    if (e.target === back) close();
  });
  document.addEventListener('keydown', onKey);
  for (const el of covered) el.setAttribute('inert', '');
  shell.append(back);
  heading.focus();
  sheetOpen = close;
  return { close, body };
}

// A text field as tall as its text (the CSS caps it), `fitted` the length of
// the text it was last fitted to; answers the length it is fitted to now.
// Text that only grew grows it, when it needs more: folding it to one line
// to measure would shift what is above it on every key. Text taken out
// measures it anew.
function fitField(input, fitted) {
  if (input.value.length >= fitted) {
    if (input.scrollHeight > (parseFloat(input.style.height) || 0)) input.style.height = `${input.scrollHeight}px`;
  } else {
    input.style.height = 'auto';
    input.style.height = `${input.scrollHeight}px`;
  }
  return input.value.length;
}

// A computer's pointer (a mouse or a trackpad, which hovers): there, as in
// the desktop app, Enter sends and the composer takes the focus.
const hasMouse = () => Boolean(globalThis.matchMedia?.('(hover: hover) and (pointer: fine)').matches);

// Whether a key pressed in a composer's field sends: Ctrl or Cmd+Enter; on a
// computer Enter too, Shift+Enter writing the new line, as in the desktop app
// (a phone's Enter writes it). The Enter that ends an IME composition is the
// composition's.
const sendsOnEnter = (e) => e.key === 'Enter' && !(e.isComposing || e.keyCode === 229) &&
  (e.metaKey || e.ctrlKey || (hasMouse() && !e.shiftKey && !e.altKey));

// A picked or pasted image as a prompt's `images` carry it, base64. One
// larger than IMAGE_SIDE px a side, or heavier than 1.5 MB, is redrawn at
// most that size as JPEG; any other keeps its type and bytes.
const IMAGE_SIDE = 1600;
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
async function readImage(file) {
  if (!IMAGE_TYPES.has(file.type)) throw new Error(file.name ? t('image.not_image', { name: file.name }) : t('image.not_image_unnamed'));
  const dataUrl = (blob) => new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error(t('image.unreadable')));
    reader.readAsDataURL(blob);
  });
  let blob = file;
  let type = file.type;
  try {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, IMAGE_SIDE / Math.max(bitmap.width, bitmap.height));
    if (scale < 1 || file.size > 1.5e6) {
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(bitmap.width * scale);
      canvas.height = Math.round(bitmap.height * scale);
      canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      type = 'image/jpeg';
      blob = await new Promise((resolve) => canvas.toBlob(resolve, type, 0.85));
    }
    bitmap.close?.();
  } catch {
    // A format the browser can't draw (an animated GIF): sent as it is.
  }
  const url = await dataUrl(blob);
  return { type: 'image', mimeType: type, data: url.slice(url.indexOf(',') + 1), url };
}

// Whether a subagent or a background process is still going.
const isLiveAgent = (a) => /run|queue|start|active/i.test(String(a?.status || ''));
// A subagent's state in the reader's language; one the phone doesn't know
// shows as the extension wrote it.
const AGENT_STATES = {
  running: () => t('agents.status.running'),
  queued: () => t('agents.status.queued'),
  waiting: () => t('agents.status.waiting'),
  completed: () => t('agents.status.completed'),
  failed: () => t('agents.status.failed'),
  cancelled: () => t('agents.status.cancelled'),
};
const agentState = (status) => (Object.hasOwn(AGENT_STATES, status) ? AGENT_STATES[status]() : status);
const isLiveJob = (j) => /run/i.test(String(j?.status || ''));

const percentText = (p) => (typeof p === 'number' && Number.isFinite(p) ? `${Math.round(p)}%` : '—');
const money = (n) => (typeof n === 'number' && Number.isFinite(n) ? `$${n.toFixed(n < 1 ? 3 : 2)}` : '');
const count = (n) => (typeof n === 'number' && Number.isFinite(n) ? n.toLocaleString(locale()) : '—');

// ---------------------------------------------------------------------------
// Router

let view = null; // the current screen: {machines?, revive?, streamDown?, leave?}
let firstRoute = true;

// The hash's path segments; a malformed escape leads to the inbox.
export function routeParts(hash) {
  try {
    return String(hash).replace(/^#\/?/, '').split('/').filter(Boolean).map(decodeURIComponent);
  } catch {
    return [];
  }
}

function route() {
  view?.leave?.();
  view = null;
  const parts = routeParts(location.hash);
  // The bots' screens, in a page that has their texts.
  const bots = (parts[0] === 'all-bots' || parts[0] === 'bots') && botTexts();
  if (parts[0] === 's' && parts.length === 3) view = conversation(parts[1], parts[2]);
  else if (parts[0] === 'machines') view = machinesScreen();
  else if (bots && parts[0] === 'bots' && parts.length === 3) view = botsScreen(screen, bots, { machine: parts[1], bot: parts[2] });
  else if (bots) view = botsOverview(screen, bots);
  else if (parts[0] === 'settings') view = settingsScreen();
  else if (parts[0] === 'stats') view = statsScreen();
  else view = inbox();
  if (bots) view.machines(state.machines);
  showBanner();
  // A screen that put the focus somewhere of its own (the composer on a
  // computer) keeps it.
  if (!firstRoute && !screen.contains(document.activeElement)) screen.querySelector('h1')?.focus();
  firstRoute = false;
}

function backLink() {
  return h('a', { class: 'back', href: '#/', 'aria-label': t('nav.back_inbox') }, icon('back'), t('nav.inbox'));
}

function navbar(title) {
  return h('header', { class: 'navbar' }, backLink(), h('h1', { tabindex: '-1' }, title), h('span', { class: 'pad' }));
}

// Replace a region's children, keeping focus on the element with the same
// data-key when it is still there.
function refill(region, children) {
  const focused = document.activeElement?.closest?.('[data-key]');
  const keep = focused && region.contains(focused) ? focused.dataset.key : null;
  region.replaceChildren();
  append(region, children);
  if (keep) [...region.querySelectorAll('[data-key]')].find((el) => el.dataset.key === keep)?.focus();
}

function every(ms, fn) {
  const id = setInterval(fn, ms);
  return () => clearInterval(id);
}

// ---------------------------------------------------------------------------
// 1 · Inbox by state

// `label` names the group; `one`, a session in it.
const GROUPS = [
  { id: 'need', label: () => t('group.need'), one: () => t('group.need'), states: ['waiting'] },
  { id: 'error', label: () => t('group.error'), one: () => t('group.error'), states: ['error'] },
  { id: 'working', label: () => t('group.working'), one: () => t('group.working'), states: ['working'] },
  // Idle but still open: ready for a message, not over.
  { id: 'open', label: () => t('group.open'), one: () => t('state.open'), states: ['idle'], collapsible: true },
];

// The inbox group of a session state; an unknown state counts as open.
export function groupOf(sessionState) {
  return GROUPS.find((g) => g.states.includes(sessionState))?.id || 'open';
}

const sinceOf = (session) => (validTime(session.since) ? session.since : 0);

// Every session the host lists, with its machine, in the machines' order:
// the list the Inbox sorts by state.
function sessionEntries(machines) {
  const all = [];
  for (const machine of machines || []) for (const session of machine.sessions || []) all.push({ machine, session });
  return all;
}

function sessionTitle(session) {
  return session.title?.trim() || basename(session.cwd) || t('session.untitled');
}

const STATE_WORDS = {
  waiting: () => t('state.waiting'),
  working: () => t('state.working'),
  idle: () => t('state.idle'),
  error: () => t('state.error'),
};

function inbox() {
  const badge = h('span', { class: 'dotbadge', 'aria-hidden': 'true' });
  const inboxLink = h('a', { class: 'iconbtn', href: '#/', 'aria-current': 'page', 'aria-label': t('nav.inbox') }, icon('inbox'), badge);
  const notices = h('div', {});
  const list = h('div', { class: 'scroll' });
  screen.replaceChildren(
    h('header', { class: 'topbar' },
      h('h1', { tabindex: '-1' }, t('nav.inbox')),
      h('nav', { 'aria-label': t('nav.sections') }, inboxLink, sectionLinks(botTexts()))),
    h('main', { 'aria-label': t('inbox.by_state') }, notices, list),
  );

  const draw = () => {
    if (!state.machines) {
      badge.hidden = true;
      refill(list, h('p', { class: 'loading', role: 'status' }, icon('spin', 'spin'), t('inbox.loading')));
      return;
    }
    const all = sessionEntries(state.machines);
    const need = all.filter((x) => x.session.state === 'waiting').length;
    badge.hidden = need === 0;
    badge.textContent = String(need);
    inboxLink.setAttribute('aria-label', need ? t('inbox.need_you', { n: need }) : t('nav.inbox'));

    refill(notices, state.machines
      .filter((m) => m.status === 'unreachable')
      .map((m) => h('p', { class: 'notice' }, icon('off'), h('span', {}, h('b', {}, m.name), ' ', lastSeen(m) ? t('inbox.unreachable', { seen: lastSeen(m) }) : t('machine.not_reachable')))));

    if (state.machines.length === 0) {
      refill(list, h('div', { class: 'empty' },
        h('h2', {}, t('inbox.no_machines')),
        h('p', {}, t('inbox.no_machines_hint'))));
      return;
    }
    const sections = [];
    const active = all.filter((x) => x.session.state !== 'idle').length;
    if (active === 0) {
      sections.push(h('div', { class: 'empty' },
        h('h2', {}, t('inbox.nothing')),
        h('p', {}, t('inbox.nothing_hint')),
        h('a', { class: 'btn sec', href: '#/machines' }, icon('plus'), t('nav.new_session'))));
    }
    for (const group of GROUPS) {
      const items = all
        .filter((x) => groupOf(x.session.state) === group.id)
        .sort((a, b) => sinceOf(b.session) - sinceOf(a.session));
      if (!items.length) continue;
      const id = `group-${group.id}`;
      const label = h('span', { class: `eyebrow ${group.id}` }, group.label());
      const count = h('span', { class: 'count' }, String(items.length));
      const cards = h('ul', { class: 'cards', id }, items.map((x) => h('li', {}, card(x))));
      if (group.collapsible) {
        cards.hidden = !state.openShown;
        sections.push(h('h2', {}, h('button', {
          class: 'shead', 'aria-expanded': String(state.openShown), 'aria-controls': id, 'data-key': id,
          onclick: () => {
            state.openShown = !state.openShown;
            draw();
          },
        }, label, count, icon('chev', 'tw'))), cards);
      } else {
        sections.push(h('h2', { class: 'shead' }, label, count), cards);
      }
    }
    refill(list, sections);
  };
  draw();
  const stopTick = every(30000, draw);
  return { machines: draw, leave: stopTick };
}

// The sections after Inbox in the Inbox's bar; Bots only in a page with the
// bots' texts (`botTexts`).
export function sectionLinks(texts) {
  return [
    texts ? h('a', { class: 'iconbtn', href: '#/all-bots', 'aria-label': botText(texts, 'bots.title') }, icon('bot')) : null,
    h('a', { class: 'iconbtn', href: '#/machines', 'aria-label': t('nav.machines') }, icon('server')),
    h('a', { class: 'iconbtn', href: '#/stats', 'aria-label': t('nav.stats') }, icon('chart')),
    h('a', { class: 'iconbtn', href: '#/settings', 'aria-label': t('screen.settings') }, icon('gear')),
  ].filter(Boolean);
}

function card({ machine, session }) {
  const off = machine.status === 'unreachable';
  const group = groupOf(session.state);
  const title = sessionTitle(session);
  return h('a', { class: `card ${group}${off ? ' off' : ''}`, href: sessionHref(machine.id, session.id), 'data-key': key(machine.id, session.id) },
    h('span', { class: 'ct' }, title),
    h('span', { class: 'ca' }, actionLine(machine, session)),
    h('span', { class: 'mark' }, stateMark(group, off)),
    h('span', { class: 'chips' },
      session.cwd ? h('span', { class: 'chip', title: session.cwd }, icon('folder'), basename(session.cwd)) : null,
      h('span', { class: 'chip' }, icon(osIcon(machine.os)), machine.name),
      off
        ? h('span', { class: 'time' }, lastSeen(machine) || t('machine.not_reachable'))
        : !session.since ? null
          : validTime(session.since) ? h('time', { class: 'time', datetime: new Date(session.since).toISOString() }, ago(session.since))
            : h('span', { class: 'time' }, t('time.unknown'))));
}

function stateMark(group, off) {
  if (off) return icon('off', 'off', t('machine.unreachable'));
  if (group === 'need') return h('span', { class: 'dot need', role: 'img', 'aria-label': t('group.need') });
  if (group === 'error') return icon('error', 'error', t('group.error'));
  if (group === 'working') return icon('spin', 'spin', t('group.working'));
  return h('span', { class: 'dot open', role: 'img', 'aria-label': t('state.open') });
}

function actionLine(machine, session) {
  if (session.state === 'error' && session.error) return firstLine(session.error, 160);
  const latest = state.latest.get(key(machine.id, session.id));
  if (latest) return [latest.lead, latest.lead && latest.code ? ' ' : '', latest.code ? h('code', {}, latest.code) : ''];
  if (session.state === 'idle' && session.restored) return t('state.restored');
  return STATE_WORDS[session.state]?.() || session.state || '';
}

// ---------------------------------------------------------------------------
// 2 · The drawers: the desktop's two rails over a session's conversation

// A workspace's badge as the desktop writes it (`badge::initials`): the first
// letters of its first two words, uppercase; one word gives its first two
// letters (`Fo`); none, a dot.
export function badgeInitials(name) {
  const words = String(name || '').split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  if (!words.length) return '·';
  const out = words.slice(0, 2).map((word) => [...word][0].toUpperCase()).join('');
  return words.length > 1 ? out : out + ([...words[0]][1] || '').toLowerCase();
}

// The badge icons the phone has a drawing of, by the name the desktop saves
// (`BadgeIcon`); the others show the initials. The theme colors a badge can
// take (`BadgeColor`).
const BADGE_ICONS = new Map([['folder', 'folder'], ['code', 'code'], ['globe', 'globe'], ['brain', 'brain'], ['server', 'server'], ['pen', 'pen'], ['star', 'star']]);
const BADGE_COLORS = ['accent', 'info', 'teal', 'success', 'champagne', 'warning', 'danger', 'purple'];

// The desktop's workspaces as `GET api/workspaces` answers them
// (`{ machine, workspaces: [{ name, root, icon?, color }] }`): the machine
// they belong to and, in the rail's order, each one's name, folder, badge
// icon (one the phone draws, else null) and color (a badge color, else
// null); one whose name or folder is empty or blank is left out, so it can't
// hold every session. Null when the answer isn't that.
export function desktopWorkspaces(answer) {
  if (typeof answer?.machine !== 'string' || !Array.isArray(answer.workspaces)) return null;
  const workspaces = answer.workspaces
    .filter((w) => typeof w?.name === 'string' && typeof w.root === 'string' && w.name.trim() && w.root.trim())
    .map((w) => ({ name: w.name, root: w.root, icon: BADGE_ICONS.get(w.icon) || null, color: BADGE_COLORS.includes(w.color) ? w.color : null }));
  return { machine: answer.machine, workspaces };
}

// A folder as the desktop compares them (`gentle_core::paths::normalize`):
// a Windows path (a drive letter or `\\`) with `/` for `\`, no `\\?\` prefix,
// no trailing `/` (`/` becomes empty).
function normalFolder(path) {
  let p = String(path);
  if (p.startsWith('\\\\') || /^[A-Za-z]:/.test(p)) p = p.replace(/\\/g, '/');
  if (p.startsWith('//?/UNC/')) p = `//${p.slice(8)}`;
  else if (p.startsWith('//?/')) p = p.slice(4);
  return p.replace(/\/+$/, '');
}

// Whether `path` is `folder` or inside it (`gentle_core::paths::within`),
// letters compared without case (ASCII only, as there) on `ignoreCase`.
function withinFolder(path, folder, ignoreCase) {
  const lower = (s) => (ignoreCase ? s.replace(/[A-Z]/g, (c) => c.toLowerCase()) : s);
  const [p, f] = [normalFolder(path), normalFolder(folder)];
  if (lower(p) === lower(f)) return true;
  return p.length > f.length + 1 && p[f.length] === '/' && lower(p.slice(0, f.length)) === lower(f);
}

// The index in `roots` of the workspace a session running in `cwd` lists
// under, -1 for none: the one whose folder holds `cwd`, the deepest when
// they nest, the first of equal ones. The desktop's rule for its detached
// sessions, `gentle_core::remote_machines::place_sessions`
// (crates/core/src/remote_machines.rs); the phone knows no tabs, so every
// session is placed by its folder. `ignoreCase`: the machine's file system
// doesn't tell `Repo` from `repo` apart.
export function placeSession(cwd, roots, ignoreCase) {
  if (typeof cwd !== 'string') return -1;
  let best = -1;
  roots.forEach((root, i) => {
    if (withinFolder(cwd, root, ignoreCase) && (best < 0 || normalFolder(root).length > normalFolder(roots[best]).length)) best = i;
  });
  return best;
}

// The sessions as the desktop's workspace rail groups them. On the machine
// whose workspaces `desktop` holds (`desktopWorkspaces`), when it has any:
// each workspace in the rail's order, with its badge, the sessions
// `placeSession` puts there, then those in no workspace's folder, each under
// its own folder. Elsewhere, a group is the folder its sessions run in. Each
// group has its machine, folder, name and badge
// (initials, icon, color), its sessions in the list's order, and whether it
// holds `current` (`{ machine, session }`, the session open on the phone).
export function projectGroups(machines, current = null, desktop = null) {
  const groups = new Map();
  const add = (id, made) => {
    if (!groups.has(id)) groups.set(id, { key: id, icon: null, color: null, sessions: [], current: false, ...made });
    return groups.get(id);
  };
  const folder = (machine, cwd) => {
    const path = String(cwd || '').replace(/(.)[\\/]+$/, '$1');
    const name = path ? basename(path) : '';
    return add(key(machine.id, path), { machine, path, name, initials: badgeInitials(name) });
  };
  for (const machine of machines || []) {
    const spaces = desktop?.machine === machine.id ? desktop.workspaces : [];
    // The desktop's own rule: case is ignored on Windows and macOS.
    const ignoreCase = machine.os === 'windows' || machine.os === 'macos';
    spaces.forEach((w, i) => add(key(machine.id, `#${i}`), { machine, path: w.root, name: w.name, initials: badgeInitials(w.name), icon: w.icon, color: w.color }));
    for (const session of machine.sessions || []) {
      const at = spaces.length ? placeSession(session.cwd, spaces.map((w) => w.root), ignoreCase) : -1;
      const group = at < 0 ? folder(machine, session.cwd) : groups.get(key(machine.id, `#${at}`));
      group.sessions.push({ machine, session });
      if (current?.machine === machine.id && current?.session === session.id) group.current = true;
    }
  }
  return [...groups.values()];
}

// The tool drawer's list in the desktop rail's order (Git, Agents, Usage,
// Profiles, Configuration): the tools the phone has, and Stats and Settings,
// which are screens of their own. The plan and the history are in their
// places from the start (greyed out until the agent keeps a plan and the
// session's extension offers its history), so no row moves under a finger.
export function drawerTools() {
  return ['changes', 'files', 'git', 'agents', 'jobs', 'plan', 'session', 'history', 'stats', 'profiles', 'settings'];
}

// What the drawers show (`side`: none, `left` or `right`; `tool`: the one open
// in the right drawer) after `action`: `open` a side while none is, open a
// `tool` (always in the right drawer), go `back` one level (a tool to its
// list, a list to closed), or `close`.
export function drawerStep(at, action) {
  switch (action.type) {
    case 'open': return at.side ? at : { side: action.side, tool: null };
    case 'tool': return { side: 'right', tool: action.tool };
    case 'back': return at.tool ? { side: at.side, tool: null } : { side: null, tool: null };
    case 'close': return { side: null, tool: null };
    default: return at;
  }
}

// An edge swipe starts this close to a side of the shell, goes this far
// toward the middle, and stops counting once the finger moved this far up
// or down more than sideways.
const EDGE_ZONE = 20;
const EDGE_TRAVEL = 40;
const EDGE_SLOP = 10;

// What a finger that went down at `start` and is at `now` asks of the
// drawers, in `box` (the shell's left and right): `left` or `right` to open
// that one, `cancel` once it scrolls instead, null while it can still go
// either way or was never at an edge. It opens only from a narrow strip at a
// side, on a move mostly sideways toward the middle, so the chips row, code
// blocks and the system's own edge gestures keep theirs.
export function edgeSwipe(start, now, box) {
  const side = start.x - box.left <= EDGE_ZONE ? 'left' : box.right - start.x <= EDGE_ZONE ? 'right' : null;
  if (!side) return null;
  const dx = now.x - start.x;
  const dy = now.y - start.y;
  if (Math.abs(dy) > EDGE_SLOP && Math.abs(dy) > Math.abs(dx)) return 'cancel';
  const toward = side === 'left' ? dx : -dx;
  return toward >= EDGE_TRAVEL && Math.abs(dx) > 2 * Math.abs(dy) ? side : null;
}

// How long a drawer's `history.go` may take to land before the drawers stop
// waiting for it, in ms.
const LANDING_WAIT = 500;

// Where an edge swipe never starts: what scrolls sideways or takes text.
const NO_SWIPE = '.cbar, pre, .tbl, .kanban, .thumbs, .graph-wrap, textarea, input';

// The conversation's two drawers, `left` and `right` (`{ button, el, draw }`),
// one open at a time over `scrim`, with what they cover (`covered`) inert
// meanwhile, and edge swipes on `area`. Each level opened (a drawer, a tool
// in it) is an entry in the browser's history, so the system's Back, the iOS
// back swipe and Escape close them one level at a time before anything
// leaves the conversation; what the history lands on is what is shown.
// `draw(at)` fills the drawer opened or changed and answers its heading,
// which takes the focus; the focus goes back to what opened the drawer (its
// button) when it closes. The keyboard goes down when one opens.
function drawerControl({ left, right, scrim, covered, area }) {
  const sides = { left, right };
  const here = location.hash;
  let at = { side: null, tool: null };
  let opener = null;
  // A `history.go` asked for and not landed yet. Browsers queue a second one
  // and apply both, so a close tapped twice would go back past the
  // conversation: nothing moves the drawers until it lands, or until
  // `LANDING_WAIT` passes without it landing (`landingWait`).
  let landing = false;
  let landingWait = 0;
  const depth = (s) => (s.side ? (s.tool ? 2 : 1) : 0);

  function show(next, fresh = false) {
    const was = at;
    at = next;
    const slide = !globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    for (const [side, d] of Object.entries(sides)) {
      const open = next.side === side;
      d.el.classList.toggle('slide', slide);
      d.el.classList.toggle('open', open);
      d.el.classList.toggle('wide', open && Boolean(next.tool));
      if (open) d.el.removeAttribute('inert');
      else d.el.setAttribute('inert', '');
      d.button.setAttribute('aria-expanded', String(open));
    }
    scrim.hidden = !next.side;
    for (const el of covered) {
      if (next.side) el.setAttribute('inert', '');
      else el.removeAttribute('inert');
    }
    if (!was.side && next.side) {
      sheetOpen?.();
      const focused = document.activeElement;
      if (focused && (focused.tagName === 'TEXTAREA' || focused.tagName === 'INPUT')) focused.blur();
    }
    // No scrolling to them: a drawer still sliding in is off the screen.
    if (next.side && (fresh || next.side !== was.side || next.tool !== was.tool)) sides[next.side].draw(next)?.focus({ preventScroll: true });
    if (was.side && !next.side) {
      // Unless something else took the focus meanwhile.
      const focused = document.activeElement;
      if (!focused || focused === document.body || sides[was.side].el.contains(focused)) {
        (opener?.isConnected ? opener : sides[was.side].button).focus({ preventScroll: true });
      }
      opener = null;
    }
  }

  // Deeper levels add entries to the history, a level beside replaces its
  // own, and going back pops them: the drawers follow when it lands.
  function go(next, fresh = false) {
    if (landing) return;
    const from = depth(at);
    const to = depth(next);
    if (to < from) {
      if (history.state?.drawer === at.side) {
        landing = true;
        history.go(to - from);
        // A go that never lands (no popstate): the drawers show the level
        // asked for, and the entry the history stayed on says so.
        landingWait = setTimeout(() => {
          landing = false;
          history.replaceState(next.side ? { drawer: next.side, tool: next.tool } : null, '');
          show(next);
        }, LANDING_WAIT);
      } else {
        show(next);
      }
      return;
    }
    const levels = [{ side: next.side, tool: null }, next];
    for (let d = Math.max(from, 1); d <= to; d++) {
      const entry = { drawer: levels[d - 1].side, tool: levels[d - 1].tool };
      if (d === from) history.replaceState(entry, '');
      else history.pushState(entry, '');
    }
    show(next, fresh);
  }

  function onPop() {
    landing = false;
    clearTimeout(landingWait);
    if (location.hash !== here) return;
    const s = history.state;
    const side = s?.drawer === 'left' || s?.drawer === 'right' ? s.drawer : null;
    show({ side, tool: side === 'right' && typeof s.tool === 'string' ? s.tool : null });
  }

  function onKey(e) {
    if (e.key !== 'Escape' || !at.side) return;
    e.preventDefault();
    go(drawerStep(at, { type: 'back' }));
  }

  let swipe = null;
  function onTouchStart(e) {
    swipe = null;
    if (at.side || e.touches?.length !== 1 || e.target?.closest?.(NO_SWIPE)) return;
    swipe = { start: { x: e.touches[0].clientX, y: e.touches[0].clientY }, box: area.getBoundingClientRect() };
  }
  function onTouchMove(e) {
    const touch = e.touches?.[0];
    if (!swipe || !touch) return;
    const intent = edgeSwipe(swipe.start, { x: touch.clientX, y: touch.clientY }, swipe.box);
    if (intent === 'cancel') swipe = null;
    else if (intent) {
      swipe = null;
      go(drawerStep(at, { type: 'open', side: intent }));
    }
  }
  function onTouchEnd() {
    swipe = null;
  }

  // A page reloaded with a drawer open starts with it closed, back on the
  // conversation's own entry: the drawer's entries are left ahead, so Back
  // goes where it went before the drawer opened instead of reopening it.
  // Nothing waits for it to land: were it never to, the drawers still work.
  if (history.state?.drawer) history.go(-depth({ side: history.state.drawer, tool: history.state.tool }));
  window.addEventListener('popstate', onPop);
  document.addEventListener('keydown', onKey);
  const touches = [['touchstart', onTouchStart], ['touchmove', onTouchMove], ['touchend', onTouchEnd], ['touchcancel', onTouchEnd]];
  for (const [type, fn] of touches) area.addEventListener(type, fn, { passive: true });

  return {
    at: () => at,
    open(side, from) {
      if (at.side) return;
      opener = from || null;
      go(drawerStep(at, { type: 'open', side }));
    },
    tool(id, from) {
      if (!at.side) opener = from || null;
      go(drawerStep(at, { type: 'tool', tool: id }), true);
    },
    back: () => go(drawerStep(at, { type: 'back' })),
    close: () => go(drawerStep(at, { type: 'close' })),
    leave() {
      clearTimeout(landingWait);
      window.removeEventListener('popstate', onPop);
      document.removeEventListener('keydown', onKey);
      for (const [type, fn] of touches) area.removeEventListener(type, fn);
    },
  };
}

// Go to `href` from a drawer, in place of the drawer's entry in the history:
// Back then returns to where the drawer was opened, not to the drawer.
function navigate(href) {
  history.replaceState(null, '', href);
  route();
}

// ---------------------------------------------------------------------------
// 3 · Conversation

const TOOL_TITLES = { bash: 'Bash', edit: 'Edit', write: 'Write', read: 'Read', grep: 'Grep', find: 'Find', ls: 'List', todo: 'Todo' };
const TOOL_VERBS = {
  bash: () => t('verb.bash'), edit: () => t('verb.edit'), write: () => t('verb.write'), read: () => t('verb.read'),
  grep: () => t('verb.grep'), find: () => t('verb.find'), ls: () => t('verb.ls'),
};
const DIALOGS = new Set(['confirm', 'select', 'input', 'editor']);
const AGENT_WAKE = '[System-generated Gentle Agents notification, not written by the user]';
const PATH_TOOLS = new Set(['edit', 'write', 'read', 'ls']);
const OUTPUT_LINES = 400;
const GONE_AFTER = 3; // refused session streams before asking whether it still exists

function toolTitle(name) {
  if (TOOL_TITLES[name]) return TOOL_TITLES[name];
  const words = String(name || 'tool').replace(/_/g, ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function toolSubject(name, args) {
  const a = args || {};
  const pick = (...keys) => keys.map((k) => a[k]).find((v) => typeof v === 'string' && v) || '';
  switch (name) {
    case 'bash': return firstLine(pick('command'));
    case 'edit': case 'write': case 'read': case 'ls': return pick('path');
    case 'grep': case 'find': return pick('pattern');
    case 'todo': return pick('action');
    default: return firstLine(pick('path', 'command', 'query', 'url', 'pattern', 'prompt', 'task'));
  }
}

// A tool call's one quiet line, like the desktop app's collapsed tool rows:
// the file name of a path, a command's or prompt's first line, a subagent's
// label.
export function toolLine(item) {
  const result = toolResult(item);
  if (item.kind === 'shell') return { name: 'Shell', subject: firstLine(item.command), result };
  const a = item.args || {};
  if (item.name === 'gentle_ui') {
    const kind = item.details?.kind || a.kind;
    const verb = { show: () => t('surface.shown'), update: () => t('surface.updated'), close: () => t('surface.closed') }[a.action];
    return {
      name: kindName(kind),
      subject: firstLine(item.details?.title || a.title || a.id || ''),
      result: item.status === 'done' && verb ? { text: verb() } : result,
    };
  }
  const line = (v) => (typeof v === 'string' ? firstLine(v) : '');
  const subject = PATH_TOOLS.has(item.name) ? basename(toolSubject(item.name, a))
    : item.name === 'subagent_run' ? line(a.label) || line(a.prompt) || line(a.task) || line(a.agent)
      : toolSubject(item.name, a);
  return { name: toolTitle(item.name), subject, result };
}

// A step's time as the desktop app writes it (`ui::format_duration`): tenths
// of a second under a minute, then minutes and seconds; none for no time.
// A time the tenths would round up to a minute (from 59 950 ms) is written
// as one, never as 60.0s.
export function stepDuration(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '';
  if (Math.round(ms / 100) < 600) return `${(ms / 1000).toFixed(1)}s`;
  const at = Math.max(ms, 60000);
  return `${Math.floor(at / 60000)}m${Math.floor((at % 60000) / 1000)}s`;
}

// A token count as the desktop app writes it (`format_tokens`): as is under
// a thousand, then k and M with one decimal. A count that rounds up to the
// next unit is written in it: never 1000 or 1000k.
export function tokenCount(n) {
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) return '';
  const whole = Math.round(n);
  if (whole < 1000) return String(whole);
  const k = (whole / 1e3).toFixed(1);
  if (Number(k) < 1000) return `${k}k`.replace('.0k', 'k');
  return `${(whole / 1e6).toFixed(1)}M`.replace('.0M', 'M');
}

// The context ring's color, as the desktop app's: success below 70 %,
// warning from 70, danger from 90; none while the use is unknown.
export function contextTone(percent) {
  if (typeof percent !== 'number' || !Number.isFinite(percent)) return '';
  return percent >= 90 ? 'bad' : percent >= 70 ? 'warn' : 'ok';
}

// How the desktop app marks a tool call's row (`tool_icon`, `step_tone`):
// its icon and tone by kind (commands, reading and searching, edits, helpers,
// the web, anything else), danger when it failed; a subagent run's agent as
// a tag; and its time, as its end record carried it, from 50 ms.
export function toolLook(item) {
  const name = item.kind === 'shell' ? 'bash' : String(item.name || '');
  let [icon, tone] = ['tool', ''];
  if (['bash', 'bash_background', 'monitor', 'codemode'].includes(name)) [icon, tone] = ['code', 'cmd'];
  else if (name === 'read') [icon, tone] = ['doc', 'read'];
  else if (name === 'edit' || name === 'write') [icon, tone] = ['pen', 'edit'];
  else if (name === 'grep' || name === 'find') [icon, tone] = ['search', 'read'];
  else if (name === 'ls') [icon, tone] = ['folder', 'read'];
  else if (name === 'todo') icon = 'list';
  else if (name.startsWith('subagent')) [icon, tone] = ['agents', 'help'];
  else if (name.startsWith('web') || /fetch|browser|search/.test(name)) [icon, tone] = ['globe', 'web'];
  if (item.status === 'failed') tone = 'bad';
  const agent = name.startsWith('subagent') ? item.args?.agent : null;
  return { icon, tone, tag: typeof agent === 'string' ? agent : '', time: item.ms >= 50 ? stepDuration(item.ms) : '' };
}

// A thought of the agent's, as the desktop app's thinking row names it:
// live while its message streams and it hasn't ended, then done with the
// time it took when this phone saw it start and end.
export function thinkingLook(block, streaming) {
  const live = Boolean(streaming) && block.startedAt != null && block.ms == null;
  return { live, label: live ? t('thinking.live') : t('thinking.done'), time: live ? '' : stepDuration(block.ms) };
}

function argsText(item) {
  if (item.kind === 'shell') return item.command;
  return Object.entries(item.args || {}).map(([k, v]) => {
    const text = typeof v === 'string' ? v : JSON.stringify(v, null, 2);
    return text.includes('\n') ? `${k}:\n${text}` : `${k}: ${text}`;
  }).join('\n');
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((b) => b?.type === 'text').map((b) => b.text || '').join('\n');
}

// The most of a thought's text the phone keeps; the rest is marked cut.
export const THINKING_CAP = 16 * 1024;

// A thought with `text` (Pi's `thinking`), cut at the cap; `cut` when the
// host or the phone left part of it out.
function thought(text, cut) {
  const whole = typeof text === 'string' ? text : '';
  return { type: 'thinking', text: whole.slice(0, THINKING_CAP), cut: Boolean(cut) || whole.length > THINKING_CAP };
}

// A tool result's images, as the desktop shows them: a PNG, JPEG, WebP or
// GIF with its base64 data; any other kind is left out.
function resultImagesOf(content) {
  return (Array.isArray(content) ? content : [])
    .filter((b) => b?.type === 'image' && IMAGE_TYPES.has(b.mimeType) && typeof b.data === 'string' && b.data)
    .map((b) => ({ mimeType: b.mimeType, data: b.data }));
}

function blocksOf(content) {
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  return (Array.isArray(content) ? content : []).map((b) => (b?.type === 'thinking' ? thought(b.thinking, b.cut === true) : { type: b?.type, text: b?.text || '' }));
}

function diffCounts(diff) {
  let added = 0;
  let removed = 0;
  for (const line of diff.split('\n')) {
    if (line.startsWith('+')) added++;
    else if (line.startsWith('-')) removed++;
  }
  return [added, removed];
}

// `cargo test` (summed over crates), `node --test`, or a line like
// `Tests: 1 failed, 40 passed` / `=== 20 passed in 1.2s ===`.
export function testSummary(output) {
  const cargo = [...output.matchAll(/test result: \w+\. (\d+) passed; (\d+) failed/g)];
  if (cargo.length) {
    const sum = (i) => cargo.reduce((n, m) => n + Number(m[i]), 0);
    return { passed: sum(1), failed: sum(2) };
  }
  const nodePass = /^# pass (\d+)/m.exec(output);
  const nodeFail = /^# fail (\d+)/m.exec(output);
  if (nodePass) return { passed: Number(nodePass[1]), failed: Number(nodeFail?.[1] || 0) };
  const line = output.split('\n').reverse().find((l) => /\b\d+ passed\b/i.test(l));
  if (!line) return null;
  return {
    passed: Number(/(\d+) passed/i.exec(line)[1]),
    failed: Number(/(\d+) failed/i.exec(line)?.[1] || 0),
  };
}

export function toolResult(tool) {
  if (tool.status === 'running') return { text: t('tool.running') };
  const output = tool.output || '';
  const lines = output.split('\n').map((l) => l.trimEnd()).filter(Boolean);
  const failed = tool.status === 'failed';
  if (tool.name === 'bash' || tool.kind === 'shell') {
    const tests = testSummary(output);
    const code = tool.kind === 'shell'
      ? tool.exitCode
      : /(?:exited with code|exit code|exit status)\s*:?\s*(-?\d+)/i.exec(output)?.[1];
    const testText = tests ? t('tool.tests', { passed: tests.passed, failed: tests.failed }) : '';
    if (failed || (code != null && Number(code) !== 0)) {
      return { text: [code != null ? t('tool.exit_code', { code: String(code) }) : t('tool.failed'), testText].filter(Boolean).join(' · '), tone: 'bad' };
    }
    if (tests) return { text: testText, tone: tests.failed ? 'bad' : 'ok' };
    return { text: lines.length ? clip(lines.at(-1), 160) : t('tool.done') };
  }
  if (failed) return { text: clip(lines[0] || t('tool.failed'), 160), tone: 'bad' };
  if (tool.name === 'edit' && typeof tool.details?.diff === 'string') {
    const [added, removed] = diffCounts(tool.details.diff);
    return { text: t('tool.edited', { n: added, removed }) };
  }
  if (tool.name === 'write' && typeof tool.args?.content === 'string') {
    return { text: t('tool.wrote', { n: tool.args.content.split('\n').length }) };
  }
  if (tool.name === 'read') return { text: t('tool.read', { n: output.split('\n').length }) };
  return { text: clip(lines[0] || t('tool.done'), 160) };
}

// Pi's edit diff: `+12 text`, `-3 text`, ` 4 context`, and `   ...` gaps.
export function diffRows(diff) {
  return diff.split('\n').filter((l) => l.length).map((line) => {
    const m = /^([+\- ])\s*(\d+)?\s?(.*)$/.exec(line);
    if (!m) return { kind: 'ctx', sign: ' ', num: '', text: line };
    const kind = m[1] === '+' ? 'add' : m[1] === '-' ? 'del' : m[2] ? 'ctx' : 'gap';
    return { kind, sign: m[1] === '-' ? '−' : m[1] === '+' ? '+' : ' ', num: m[2] || '', text: m[3] };
  });
}

// A git unified diff as rows: hunk heads, added, removed and context lines.
// Only the lines before the first hunk are the file's header: a removed
// line that reads `-- comment` stays.
export function unifiedRows(text) {
  const lines = String(text).split('\n');
  if (lines.at(-1) === '') lines.pop();
  const first = lines.findIndex((l) => l.startsWith('@@'));
  return (first < 0 ? lines : lines.slice(first)).map((l) => (l.startsWith('@@')
    ? { kind: 'gap', text: l }
    : { kind: l[0] === '+' ? 'add' : l[0] === '-' ? 'del' : 'ctx', text: l.slice(1) }));
}

// A changed file's diff as the panel shows it: the diff, and a note when the
// computer cut it short. Never an empty node: `replaceChildren` would print it.
export function diffNodes(data) {
  return [unifiedDiff(data?.diff || ''), data?.truncated ? h('p', { class: 'line' }, t('changes.cut')) : null].filter(Boolean);
}

function unifiedDiff(text) {
  const rows = unifiedRows(text);
  if (!rows.length) return h('p', { class: 'line' }, t('diff.none'));
  return diffBlock(rows.slice(0, 3000));
}

// The profiles `get_config` answers: their names, the active one, and a
// short line for each (its orchestrator's model and effort).
export function profileList(answer) {
  // `get_config` answers the store's document as `value`.
  const doc = [answer?.value, answer?.data, answer?.document, answer]
    .find((d) => d && typeof d === 'object' && d.profiles && typeof d.profiles === 'object') || {};
  const profiles = doc.profiles || {};
  const names = Object.keys(profiles).sort((a, b) => a.localeCompare(b));
  const active = typeof doc.active === 'string' ? doc.active : null;
  const summary = (name) => {
    const p = profiles[name] || {};
    const agents = Object.keys(p).length;
    const o = p.orchestrator;
    const main = o && typeof o === 'object'
      ? [o.model, o.thinking].filter((x) => typeof x === 'string' && x).join(' · ')
      : t('profile.keeps_model');
    return [main, agents ? t('count.agents', { n: agents }) : ''].filter(Boolean).join(' · ');
  };
  return { names, active, summary };
}

// The profile this session uses: the one bound to it (`get_profile_binding`),
// else the default one of the profiles (`active`), else none.
export function boundProfile(binding, list) {
  return binding?.profile || list?.active || null;
}

// The model this session runs: the one the agent last reported (`get_state`,
// or the one just picked), else the snapshot's (`state.model`), else none.
export function currentModel(barModel, state) {
  return barModel || state?.model || null;
}

// The desktop app's names for the session's permission mode
// (`get_permission_mode` answers `{ mode, default_mode }`) and for the review
// switch in effect (`get_review_mode` answers `{ effective, source, scopes }`;
// `unknown` is a read Gentle Shell could not make).
const PERMISSION_MODES = new Map([['normal', 'Normal'], ['auto', 'Auto'], ['yolo', 'YOLO'], ['super-yolo', 'Super YOLO']]);
const REVIEW_MODES = new Map([['enabled', () => t('review.on')], ['disabled', () => t('review.off')], ['unknown', () => t('review.unknown')]]);

// The session's permission mode as the desktop app names it; none for a mode
// it doesn't name, or no answer.
export function permissionMode(answer) {
  return PERMISSION_MODES.get(answer?.mode) ?? null;
}

// The review switch in effect as the desktop app names it; none for a value
// it doesn't name, or no answer.
export function reviewMode(answer) {
  return REVIEW_MODES.get(answer?.effective)?.() ?? null;
}

// The permission modes the phone offers for this session, in the desktop's
// order and words; YOLO and Super YOLO ask first.
const PERMISSION_CHOICES = [
  ['normal', () => t('permission.normal'), false],
  ['auto', () => t('permission.auto'), false],
  ['yolo', () => t('permission.yolo'), true],
  ['super-yolo', () => t('permission.super_yolo'), true],
];

export function permissionChoices() {
  return PERMISSION_CHOICES.map(([mode, detail, risky]) => ({ mode, name: PERMISSION_MODES.get(mode), detail: detail(), risky }));
}

// What decides the review switch, in the desktop's words, by the switch in
// effect and its source (`get_review_mode`'s `source`).
const REVIEW_SUMMARIES = new Map([
  ['enabled', new Map([
    ['default', () => t('review.summary_on_default')],
    ['clone', () => t('review.summary_on_clone')],
    ['global', () => t('review.summary_on_global')],
  ])],
  ['disabled', new Map([
    ['default', () => t('review.summary_off_default')],
    ['clone', () => t('review.summary_off_clone')],
    ['global', () => t('review.summary_off_global')],
  ])],
]);

// This repository's review switch: on while reviews run, whether Gentle Shell
// could read it (one it couldn't can't be switched) and what decides it; none
// for a value the desktop doesn't name, or no answer.
export function reviewSwitch(answer) {
  if (!REVIEW_MODES.has(answer?.effective)) return null;
  const on = answer.effective === 'enabled';
  const summary = REVIEW_SUMMARIES.get(answer.effective)?.get(answer.source);
  if (!summary) return { on, known: false, summary: t('review.summary_unknown') };
  return { on, known: true, summary: summary() };
}

// What decided the background-subagents policy, in the desktop's words.
const BACKGROUND_SOURCES = new Map([
  ['global', () => t('background.global_file')],
  ['project', () => t('background.project_file')],
  ['environment', () => t('background.environment')],
  ['default', () => t('background.default')],
]);

// The background-subagents policy (`get_background_subagents` answers
// `{ effective, source, malformed, ... }`) as the desktop says it; none for a
// value it doesn't name, or no answer.
export function backgroundPolicy(answer) {
  const effective = answer?.effective;
  if (effective !== 'on' && effective !== 'off') return null;
  const on = effective === 'on';
  const source = BACKGROUND_SOURCES.get(answer.source)?.();
  const malformed = answer.malformed === true ? ` (${t('background.malformed')})` : '';
  const state = on ? t('background.on') : t('background.off');
  return { on, text: source ? `${state} · ${source}${malformed}` : state };
}

// The profile chosen for this session alone (`get_profile_binding`), the one
// `clear_profile_binding` undoes; none when the session follows another.
export function explicitProfile(binding) {
  return binding?.kind === 'explicit' && typeof binding.profile === 'string' && binding.profile ? binding.profile : null;
}

// The extension's confirmation from an answer that asks for one: its title,
// message and token, resent once the person approves; none otherwise.
export function confirmationOf(answer) {
  if (answer?.status !== 'confirmation_required') return null;
  const asked = answer.confirmation;
  if (typeof asked?.token !== 'string' || !asked.token) return null;
  const text = (value) => (typeof value === 'string' ? value : '');
  return { title: text(asked.title), message: text(asked.message), token: asked.token };
}

// The most items of a subagent's thread drawn: the window Gentle Shell sends.
const THREAD_ITEMS = 40;

// A subagent's thread as the conversation draws it, and a line for what its
// window leaves out; none for a malformed or missing answer.
// `get_subagent_thread` answers `{ id, version, items, dropped, truncated }`,
// items oldest first: `text` (what it said, markdown), `note` (a notice such
// as `retrying (2/3)`), `tool` (`name`, `args` JSON-encoded and cut at 500
// characters, `running`, `isError`, `output`), and `thinking`, left out.
export function subagentThread(answer) {
  if (!Array.isArray(answer?.items)) return null;
  const id = typeof answer.id === 'string' ? answer.id : '';
  const args = (text) => {
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch { /* cut short: shown as it came */ }
    return typeof text === 'string' && text ? { args: text } : {};
  };
  const items = answer.items.slice(-THREAD_ITEMS).flatMap((x, ix) => {
    if (x?.kind === 'text' && typeof x.text === 'string') return [{ kind: 'assistant', blocks: [{ type: 'text', text: x.text }], streaming: false, error: null }];
    if (x?.kind === 'note' && typeof x.text === 'string') return [{ kind: 'notice', text: x.text }];
    if (x?.kind === 'tool' && typeof x.name === 'string') {
      return [{
        kind: 'tool', id: `thread-${id}-${ix}`, name: x.name, args: args(x.args),
        status: x.running ? 'running' : x.isError ? 'failed' : 'done',
        output: typeof x.output === 'string' ? x.output : '', details: null,
      }];
    }
    return [];
  });
  const dropped = Number.isSafeInteger(answer.dropped) && answer.dropped > 0 ? answer.dropped : 0;
  let earlier = '';
  if (dropped) earlier = t('thread.dropped', { n: dropped });
  else if (answer.truncated === true || answer.items.length > THREAD_ITEMS) earlier = t('thread.not_shown');
  return { items, earlier };
}

// The agents defined for the session, each with its name, its description
// and the model and effort it declares (`list_agent_definitions` answers
// `{ agents: [{ name, description, model, thinking, … }], … }`, sorted by
// name); none for a malformed or missing answer.
export function agentDefinitions(answer) {
  if (!Array.isArray(answer?.agents)) return null;
  const text = (v) => (typeof v === 'string' ? v : '');
  return answer.agents.filter((a) => text(a?.name)).map((a) => ({
    name: a.name,
    description: text(a.description),
    meta: [a.model, a.thinking].filter(text).join(' · '),
  }));
}

// A History row from a `list_sessions` entry (`{ id, name?, modified,
// messageCount?, firstMessage, project, current }`): its name, else its
// first message (Pi's own words), else its id; when it was last used; its
// messages when Pi counted them; and whether the session runs it now. None
// for an entry with no id.
export function historyRow(entry) {
  if (typeof entry?.id !== 'string' || !entry.id) return null;
  const text = (v) => (typeof v === 'string' ? v.trim() : '');
  const n = entry.messageCount;
  return {
    id: entry.id,
    title: text(entry.name) || skillTyped(text(entry.firstMessage)) || entry.id,
    when: validTime(entry.modified) ? since(entry.modified) : '',
    count: Number.isInteger(n) && n >= 0 ? t('count.messages', { n }) : '',
    current: entry.current === true,
  };
}

// A message started with a skill as it was typed: the harness sends
// `/skill:name args` as `<skill name="name" location="…">\n…\n</skill>` and
// the args after it (and a listing may cut it before the block ends). Any
// other text as it is.
const SKILL_OPEN = /^<skill name="([^"\n]+)" location="[^"\n]*">\n/;
function skillTyped(text) {
  const open = SKILL_OPEN.exec(text);
  if (!open) return text;
  const end = text.lastIndexOf('\n</skill>');
  const args = end < open[0].length - 1 ? '' : text.slice(end + '\n</skill>'.length).trim();
  return `/skill:${open[1]}${args ? ` ${args}` : ''}`;
}

// The History list once a `list_sessions` page (`{ sessions, nextCursor? }`)
// lands on what it showed (`shown`, `{ rows, cursor }`): a first page starts
// over, a next one (`more`) adds the conversations not listed yet. `cursor`
// reads the next page, null after the last. Null for an answer that is no
// page, so what was shown stays.
export function historyPage(shown, answer, more = false) {
  if (!Array.isArray(answer?.sessions)) return null;
  const rows = more && shown ? [...shown.rows] : [];
  const ids = new Set(rows.map((row) => row.id));
  for (const row of answer.sessions.map(historyRow)) {
    if (row && !ids.has(row.id)) {
      ids.add(row.id);
      rows.push(row);
    }
  }
  return { rows, cursor: typeof answer.nextCursor === 'string' && answer.nextCursor ? answer.nextCursor : null };
}

// The views the Git panel reads, the first one when it opens.
const GIT_VIEWS = ['branches', 'log'];

// The Git panel from the host server's `git` answer (`{ view, branch,
// branches, commits, truncated }`): its view, the checked-out branch (null
// on a detached HEAD), and its rows, each a title, whether it is the
// checked-out branch, and the line under it: a branch's upstream with how
// far ahead and behind it is (or that it is gone), a commit's short hash,
// author and how long ago. A branch with no name and a commit with no hash
// are left out; `truncated` when the list was cut. Null for an answer that
// is no git answer.
export function gitView(answer) {
  if (answer?.type !== 'git' || !GIT_VIEWS.includes(answer.view) || !Array.isArray(answer.branches) || !Array.isArray(answer.commits)) return null;
  const text = (v) => (typeof v === 'string' ? v : '');
  const count = (n) => Number.isInteger(n) && n >= 0;
  const rows = answer.view === 'branches'
    ? answer.branches.filter((b) => text(b?.name)).map((b) => ({
      title: b.name,
      current: b.current === true,
      line: !text(b.upstream) ? ''
        : count(b.ahead) && count(b.behind) ? t('git.track', { upstream: b.upstream, ahead: b.ahead, behind: b.behind })
          : t('git.gone', { upstream: b.upstream }),
    }))
    : answer.commits.filter((c) => text(c?.short)).map((c) => ({
      title: text(c.subject).trim() || c.short,
      current: false,
      line: [c.short, text(c.author), ago(typeof c.time === 'number' ? c.time * 1000 : NaN)].filter(Boolean).join(' · '),
    }));
  return { view: answer.view, branch: text(answer.branch) || null, rows, truncated: answer.truncated === true };
}

// A folder of the Files panel from the host server's `folder` answer: its
// entries as the desktop's file tree lists them, folders first, then files,
// each by name regardless of case; `.git` is left out, and so is an entry
// with no name. Null for an answer that is no folder.
export function fileEntries(answer) {
  if (answer?.type !== 'folder' || !Array.isArray(answer.entries)) return null;
  const order = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  return answer.entries
    .filter((e) => typeof e?.name === 'string' && e.name && e.name !== '.git')
    .map((e) => ({ name: e.name, dir: e.dir === true }))
    .sort((a, b) => Number(b.dir) - Number(a.dir) || order(a.name.toLowerCase(), b.name.toLowerCase()) || order(a.name, b.name));
}

// The commands of a session from Pi's `get_commands` answer (`data`): each
// one's name and description, in Pi's order; one with no name is left out.
export function commandRows(data) {
  if (!Array.isArray(data?.commands)) return [];
  return data.commands
    .filter((c) => typeof c?.name === 'string' && c.name)
    .map((c) => ({ name: c.name, description: typeof c.description === 'string' ? c.description : '' }));
}

// The commands whose name holds `query`, regardless of case, as the
// desktop's `/` menu matches them.
export function matchCommands(rows, query) {
  const q = String(query).toLowerCase();
  return rows.filter((row) => row.name.toLowerCase().includes(q));
}

// A file's size as the desktop's file viewer writes it (`human_size`).
export function fileSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

// A file of the Files panel from the host server's `file` answer: its path,
// its size written out, its text as it came, and whether only its
// beginning came. Null for an answer that is no file.
export function fileView(answer) {
  if (answer?.type !== 'file' || typeof answer.text !== 'string' || !Number.isInteger(answer.size) || answer.size < 0) return null;
  return { path: typeof answer.path === 'string' ? answer.path : '', size: fileSize(answer.size), text: answer.text, truncated: answer.truncated === true };
}

// A file's name the Files panel can show formatted: Markdown (MDX read as
// plain Markdown).
const MARKDOWN_FILE = /\.(md|markdown|mdx)$/i;

// Whose profiles the Profiles sheet shows: always those of the session's
// own machine, whose Gentle Shell answers, named when it isn't the host the
// phone talks to (`host: false`); and why it can't show them, naming that
// machine.
export function profilesOf(machine) {
  const there = machine?.host === false ? machine.name : null;
  return {
    title: there ? t('profiles.title_on', { machine: there }) : t('tools.profiles'),
    loading: there ? t('profiles.loading_on', { machine: there }) : t('profiles.loading'),
    using: (name) => (there ? t('profiles.using_on', { name, machine: there }) : t('profiles.using', { name })),
    failed: (message) => (there ? t('profiles.failed_on', { machine: there, error: message }) : message),
    empty: there ? t('profiles.none_on', { machine: there }) : t('profiles.none'),
  };
}

function diffList(rows, label) {
  return h('ul', { class: 'diff', 'aria-label': label },
    rows.map((r) => h('li', { class: r.kind }, h('span', { class: 'ln' }, r.num), h('span', { class: 'sg' }, r.sign), h('span', {}, r.text))));
}

function outputBlock(output) {
  if (!output || !output.trim()) return null;
  let lines = output.replace(/\n+$/, '').split('\n');
  const total = lines.length;
  let note = null;
  if (total > OUTPUT_LINES) {
    lines = lines.slice(-OUTPUT_LINES);
    note = h('p', { class: 'line' }, t('output.showing_last', { shown: OUTPUT_LINES, total }));
  }
  return [note, h('pre', { 'aria-label': t('output.label') }, lines.join('\n'))];
}

// The full arguments and output of an expanded tool call.
function toolDetail(item) {
  const diff = item.name === 'edit' && typeof item.details?.diff === 'string' ? diffRows(item.details.diff) : null;
  const input = argsText(item);
  return [
    input ? h('pre', { class: 'in', 'aria-label': t('tool.arguments') }, input) : null,
    diff ? diffList(diff, t('diff.label')) : outputBlock(item.output),
    item.cut ? h('p', { class: 'line cut' }, t('tool.cut')) : null,
  ].flat().filter(Boolean);
}

// A tool call's state, for a screen reader, after its line.
const STATUS_WORDS = { running: () => t('tool.sr_running'), done: () => t('tool.sr_done'), failed: () => t('tool.sr_failed') };

// Collapsed to one line; a tap shows the arguments and output until tapped
// again. `expanded` holds the open calls' ids, so re-renders keep them open.
function toolRow(item, expanded) {
  const { name, subject, result } = toolLine(item);
  const look = toolLook(item);
  const key = item.id;
  const detail = h('div', { class: 'tool-detail', id: `tool-${key}` });
  const button = h('button', {
    class: 'tool-line', type: 'button', 'aria-expanded': 'false', 'aria-controls': `tool-${key}`,
    onclick: () => show(!expanded.has(key)),
  },
  h('span', { class: `k ${look.tone}`.trim(), 'aria-hidden': 'true' }, icon(look.icon)),
  h('span', { class: 'name' }, name),
  look.tag ? h('span', { class: 'tag' }, look.tag) : null,
  subject ? h('span', { class: 'arg' }, subject) : null,
  h('span', { class: `res ${result.tone || ''}`.trim() }, result.text),
  look.time ? h('span', { class: 'dur' }, look.time) : null,
  h('span', { class: 'sr' }, STATUS_WORDS[item.status]?.() ?? `, ${item.status}`),
  icon('chev', 'tw'));
  function show(open) {
    if (open) expanded.add(key);
    else expanded.delete(key);
    button.setAttribute('aria-expanded', String(open));
    detail.hidden = !open;
    detail.replaceChildren(...(open ? toolDetail(item) : []));
  }
  // The images its result carries show while it is folded, as on the desktop.
  const row = h('div', { class: `tool ${item.status}` }, button, item.images?.length ? imageStrip(item.images) : null, detail);
  show(expanded.has(key));
  return row;
}

// How the desktop shows an extension's message (`customType`, `details`):
// its title, a badge with its tone, and whether its text is markdown, read
// from the top, or read from the end (a job's output).
export function customLook(kind, details) {
  const d = details && typeof details === 'object' ? details : {};
  switch (kind) {
    case 'gentle-agents.result': {
      const a = d.gentleAgents || {};
      const status = typeof a.status === 'string' ? a.status : '';
      return { title: a.agent || t('custom.agent_answer'), badge: status.replace(/_/g, ' '), tone: !status || status === 'completed' ? 'ok' : 'bad', body: 'markdown' };
    }
    case 'gentle-agents.message':
    case 'gentle-agents.orchestrator-message': {
      const agent = d.gentleAgents?.agent;
      return { title: agent ? t('custom.message_from', { agent }) : t('custom.message'), badge: '', tone: 'info', body: 'head' };
    }
    case 'gentle-jobs.notice': {
      const j = d.gentleJobs || {};
      const title = j.label || j.command || (j.kind === 'monitor' ? t('custom.monitor') : t('custom.background_job'));
      let tone = '';
      let badge = '';
      if (j.event !== 'events') {
        if (j.status === 'exited' && j.exitCode === 0) [tone, badge] = ['ok', t('tool.exit_code', { code: '0' })];
        else if (typeof j.exitCode === 'number') [tone, badge] = ['bad', t('tool.exit_code', { code: String(j.exitCode) })];
        else if (typeof j.status === 'string') [tone, badge] = ['bad', j.status.replace(/_/g, ' ')];
      }
      return { title, badge, tone, body: 'tail' };
    }
    case 'gentle-ui.event': return { title: t('custom.your_edit'), badge: '', tone: 'info', body: 'head' };
    case 'gentle-pi.review-preflight': return { title: t('custom.review_preflight'), badge: '', tone: 'info', body: 'head' };
    case 'gentle-pi.exploration-budget': return { title: t('custom.exploration_budget'), badge: '', tone: 'info', body: 'head' };
    case 'gentle-pi.verifier-settle-reminder': return { title: t('custom.verification_reminder'), badge: '', tone: 'warn', body: 'head' };
    default: return { title: kind || t('custom.note'), badge: '', tone: '', body: 'head' };
  }
}

// An extension's message, folded like a tool call: its title, badge and
// first line; a tap shows all of it.
function customRow(item, expanded) {
  const look = customLook(item.customType, item.details);
  const key = item.id;
  const detail = h('div', { class: 'tool-detail', id: `tool-${key}` });
  const button = h('button', {
    class: 'tool-line', type: 'button', 'aria-expanded': 'false', 'aria-controls': `tool-${key}`,
    onclick: () => show(!expanded.has(key)),
  },
  h('span', { class: `b ${look.tone}`, 'aria-hidden': 'true' }, '●'),
  h('span', { class: 'name' }, look.title),
  h('span', { class: 'arg' }, firstLine(item.text, 160)),
  look.badge ? h('span', { class: `res ${look.tone}` }, look.badge) : null,
  icon('chev', 'tw'));
  function show(open) {
    if (open) expanded.add(key);
    else expanded.delete(key);
    button.setAttribute('aria-expanded', String(open));
    detail.hidden = !open;
    if (!open) return detail.replaceChildren();
    if (look.body === 'markdown') return detail.replaceChildren(h('div', { class: 'md' }, markdown(item.text)));
    const lines = String(item.text).replace(/\n+$/, '').split('\n');
    const shown = look.body === 'tail' ? lines.slice(-OUTPUT_LINES) : lines.slice(0, OUTPUT_LINES);
    detail.replaceChildren(
      lines.length > OUTPUT_LINES ? h('p', { class: 'line' }, look.body === 'tail' ? t('output.last', { shown: OUTPUT_LINES, total: lines.length }) : t('output.first', { shown: OUTPUT_LINES, total: lines.length })) : null,
      h('pre', {}, shown.join('\n')));
  }
  const row = h('div', { class: 'tool custom' }, button, detail);
  show(expanded.has(key));
  return row;
}

// A `todo` call's plan: its tasks ({title, status, note}), or null.
export function todoTasks(tool) {
  const tasks = tool?.name === 'todo' ? tool.details?.gentleTodo?.tasks : null;
  if (!Array.isArray(tasks)) return null;
  return tasks.filter((x) => x && typeof x.title === 'string').map((x) => ({
    title: x.title,
    status: ['pending', 'in_progress', 'done', 'blocked', 'dropped'].includes(x.status) ? x.status : 'pending',
    note: typeof x.note === 'string' ? x.note : '',
  }));
}

// A task's state as the plan names it.
const TODO_STATES = {
  pending: () => t('plan.pending'), in_progress: () => t('plan.in_progress'), done: () => t('plan.done'),
  blocked: () => t('plan.blocked'), dropped: () => t('plan.dropped'),
};

// How far a plan is: done of the open ones, and the task in hand (the one in
// progress, else the first still to do).
export function todoProgress(tasks) {
  const counted = tasks.filter((x) => x.status !== 'dropped');
  const done = counted.filter((x) => x.status === 'done').length;
  const current = counted.find((x) => x.status === 'in_progress') || counted.find((x) => x.status === 'pending' || x.status === 'blocked') || null;
  return { done, total: counted.length, current };
}

// A thought as one compact line: its badge, its name and its time. With
// text, a tap shows it until tapped again, as a tool call's line does (`key`
// in `expanded`); without, the line opens nothing.
function thinkingRow(look, block, key, expanded) {
  const line = [
    h('span', { class: 'tb', 'aria-hidden': 'true' }, icon('asterisk')),
    h('span', { class: 'tl' }, look.label),
    look.time ? h('span', { class: 'dur' }, look.time) : null,
  ];
  if (!block.text || key == null) return h('p', { class: look.live ? 'think live' : 'think' }, line);
  const detail = h('div', { class: 'tool-detail thought', id: `thought-${key}` });
  const button = h('button', {
    class: look.live ? 'think live' : 'think', type: 'button', 'aria-expanded': 'false', 'aria-controls': `thought-${key}`,
    onclick: () => show(!expanded.has(key)),
  }, line, icon('chev', 'tw'));
  function show(open) {
    if (open) expanded.add(key);
    else expanded.delete(key);
    button.setAttribute('aria-expanded', String(open));
    detail.hidden = !open;
    detail.replaceChildren(...(open ? [h('p', {}, block.text), block.cut ? h('p', { class: 'hint' }, t('thinking.cut')) : null].filter(Boolean) : []));
  }
  show(expanded.has(key));
  return h('div', { class: 'thought-row' }, button, detail);
}

// How long a command the host took may start no turn before its wait ends,
// as on the desktop: an extension command (slash text) answers at once,
// anything else gets longer.
export const SLASH_GRACE_MS = 1500;
export const PROMPT_GRACE_MS = 8000;
export const isSlash = (text) => String(text).startsWith('/');
export function pendingGrace(text) {
  return isSlash(text) ? SLASH_GRACE_MS : PROMPT_GRACE_MS;
}

// The image blocks of a message's `content`, as they came: their data is
// not copied.
const imagesOf = (content) => (Array.isArray(content) ? content.filter((b) => b?.type === 'image') : []);

// The source an image block (`{mimeType, data}`, as Pi keeps a user
// message's image and as a picked one is sent) is shown from: a `data:` URL
// of a type the browser draws, whose data is base64 and nothing else; null
// for any other, which is never drawn as an image. Built once per block,
// however often its message is drawn.
const SHOWN_IMAGE = /^image\/(png|jpeg|gif|webp)$/;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const imageSrcs = new WeakMap();
function imageSrc(block) {
  if (!imageSrcs.has(block)) {
    const { mimeType, data } = block;
    const shown = typeof mimeType === 'string' && SHOWN_IMAGE.test(mimeType) && typeof data === 'string' && BASE64.test(data);
    imageSrcs.set(block, shown ? `data:${mimeType};base64,${data}` : null);
  }
  return imageSrcs.get(block);
}

// The images a reader's message carries, as the desktop draws them: a row
// of thumbnails of a fixed size over its text, each numbered, which a tap
// opens large. One the phone can't show is a placeholder that opens nothing.
function imageStrip(images) {
  const count = images.length;
  return h('div', { class: 'shots' }, images.map((block, i) => {
    const n = i + 1;
    const name = t('image.of', { n, count });
    const src = imageSrc(block);
    if (!src) return h('div', { class: 'shot none', role: 'img', 'aria-label': name }, t('image.alt', { n }));
    return h('button', { class: 'shot', type: 'button', 'aria-label': name, onclick: (e) => viewImage(src, name, e.currentTarget) },
      h('img', { src, alt: '', width: 160, height: 120, loading: 'lazy', decoding: 'async' }),
      h('b', { class: 'no', 'aria-hidden': 'true' }, `#${n}`));
  }));
}

// An image large, in a full-screen sheet; closing it gives the focus back
// to its thumbnail (focused first: a tap doesn't focus a button on iOS).
function viewImage(src, name, thumbnail) {
  thumbnail?.focus?.();
  openSheet(name, h('img', { class: 'shot-full', src, alt: name, decoding: 'async' }), { full: true });
}

// The reader's message, with the images it carries (counted when only how
// many is known). One sent from this phone that the session hasn't shown yet
// (`pending`) has a spinner beside it, and says it waits for the agent to
// start while it does (`waiting`); one the host did not take (`failed`)
// says why, with Retry and Edit (`ctx.retry(id)`, `ctx.edit(id)`; Retry
// blocked while `ctx.busy()`, and while a turn that may be its own runs
// (`started`), as sending it again could repeat it). One sent while the
// agent worked (`steer`) says it reaches the agent when its current step
// ends, with Send now (`ctx.sendNow(id)`; once the host has it, `ready`,
// and not while `ctx.nowBusy()`). One shown has its actions button
// (`ctx.actions(item)`). Its links are boxes.
function userBubble(item, ctx) {
  const strip = Array.isArray(item.images) && item.images.length ? imageStrip(item.images) : null;
  const images = typeof item.images === 'number' && item.images ? h('span', { class: 'imgs' }, t('count.images', { n: item.images })) : null;
  const words = () => h('span', {}, linkify(item.text));
  if (item.steer) {
    return h('div', { class: 'steer' },
      h('div', { class: 'prompt pending' }, strip, words(), images),
      h('p', { class: 'pnote', role: 'status' }, t('send.steer_note')),
      h('div', { class: 'acts' },
        h('button', { class: 'btn sec small', type: 'button', disabled: !item.ready || Boolean(ctx.nowBusy?.()), 'data-key': `steer-${item.id}-now`, onclick: () => ctx.sendNow?.(item.id) }, t('send.send_now'))));
  }
  if (!item.failed) {
    return h('div', { class: item.pending ? 'prompt pending' : 'prompt' }, strip, words(), images,
      item.pending ? [h('span', { class: 'pmark', 'aria-hidden': 'true' }, icon('spin', 'spin')),
        item.waiting ? h('span', { class: 'pwait', role: 'status' }, t('send.waiting_start')) : h('span', { class: 'sr', role: 'status' }, t('send.sending'))] : actionsButton(item, ctx));
  }
  const busy = Boolean(ctx.busy?.());
  return h('div', { class: 'unsent' },
    h('div', { class: 'prompt failed' }, strip, words(), images),
    h('p', { class: 'fail', role: 'alert' }, t('send.not_sent', { error: item.failed })),
    h('div', { class: 'acts' },
      h('button', { class: 'btn sec small', type: 'button', disabled: busy || Boolean(item.started), 'data-key': `unsent-${item.id}-retry`, onclick: () => ctx.retry?.(item.id) }, t('send.retry')),
      h('button', { class: 'btn sec small', type: 'button', 'data-key': `unsent-${item.id}-edit`, onclick: () => ctx.edit?.(item.id) }, t('send.edit'))));
}

// A message's actions (Copy, Edit and resend), when the screen has them
// (`ctx.actions(item)`): its text is selected the phone's own way.
const actionsButton = (item, ctx) => (ctx.actions
  ? h('button', { class: 'msgact', type: 'button', 'aria-label': t('msg.actions'), onclick: () => ctx.actions(item) }, icon('more'))
  : null);

// What the agent's message says: its text blocks, as written.
const saidText = (item) => item.blocks.filter((b) => b.type === 'text').map((b) => b.text).join('\n\n').trim();

// `ctx.surfaces` holds the surfaces by id, the latest version of each, and
// `ctx.surfaceCtx(snap)` what a surface sends the reader's edits with.
export function renderItem(item, expanded = new Set(), ctx = {}) {
  switch (item.kind) {
    case 'user':
      return userBubble(item, ctx);
    case 'assistant': {
      const text = saidText(item);
      const thoughts = item.blocks.map((b, i) => (b.type === 'thinking' ? thinkingRow(thinkingLook(b, item.streaming), b, item.id == null ? null : `${item.id}-${i}`, expanded) : null)).filter(Boolean);
      if (!text && !item.error && !thoughts.length) return h('span', { hidden: true });
      const say = text || item.error ? h('div', { class: 'say' }, h('div', { class: 'md' },
        text ? markdown(text) : null,
        item.error ? h('p', { class: 'fail' }, item.error) : null), actionsButton(item, ctx)) : null;
      return thoughts.length ? h('div', { class: 'said' }, thoughts, say) : say;
    }
    case 'tool':
      if (item.surface && ctx.surfaces?.get(item.surface)) {
        const { snap } = ctx.surfaces.get(item.surface);
        return h('div', { class: 'genui' }, surface(snap, ctx.surfaceCtx?.(snap) || {}));
      }
      return toolRow(item, expanded);
    case 'shell':
      return toolRow(item, expanded);
    case 'custom':
      return customRow(item, expanded);
    case 'notice':
      return h('p', { class: `line ${item.tone || ''}` }, item.text);
    case 'worked':
      return h('p', { class: 'worked' }, t('worked', { time: elapsed(item.ms) }));
    default:
      return h('span', { hidden: true });
  }
}

// The working line's phase, a port of the desktop's
// gentle_core::gentle_state::infer_phase (crates/core/src/gentle_state.rs),
// kept in step with it by tests/phase.test.mjs. Conservative like it: null
// leaves the current phase as it is. The words stay English, as there.
const PHASES = ['authorizing', 'exploring', 'researching', 'deciding', 'planning', 'implementing', 'checking', 'closing'];
const CHECKING = new RegExp([
  String.raw`^(?:(?:pnpm|npm|yarn|bun)\s+(?:run\s+)?(?:test|typecheck|lint|build|check)\b`,
  String.raw`|node\b.*\s--test\b`,
  String.raw`|(?:(?:npx|pnpx|bunx)\s+|(?:pnpm|yarn)\s+exec\s+)?(?:vitest|jest|mocha|tsc|eslint|pytest)\b`,
  String.raw`|python3?\s+-m\s+pytest\b|go\s+(?:test|build|vet)\b|cargo\s+(?:test|build|check|clippy)\b|make\b`,
  String.raw`|gh\s+pr\s+checks\b|gh\s+run\s+(?:view|watch|list)\b)`,
].join(''));
const EXPLORING = new RegExp([
  String.raw`^(?:git\s+(?:status|log|diff|show|blame|rev-parse|rev-list|merge-base|ls-files|ls-remote|ls-tree|cat-file|describe|shortlog|reflog|grep|check-ignore|for-each-ref|name-rev|count-objects)\b`,
  String.raw`|gh\s+(?:pr|issue|repo|release)\s+(?:view|list|diff|status)\b`,
  String.raw`|(?:ls|cat|head|tail|grep|egrep|rg|wc|pwd|tree|stat|file|which|type|readlink|realpath|dirname|basename|cut|uniq|tr|nl|column|strings|diff|cmp|od|xxd|hexdump|shasum|sha256sum|md5|md5sum|du|df|date|uname|whoami|ps|pgrep|lsof|jq|awk)\b`,
  String.raw`|command\s+-v\b)`,
].join(''));
const NEUTRAL = /^(?:(?:cd|pushd|popd|echo|printf|sleep|true|false|export|set)\b|(?:done|fi|esac|\}|\))$)/;
const SHELL_KEYWORDS = ['do ', 'then ', 'else ', 'elif ', 'if ', 'while ', 'until ', 'time ', '! ', '{ ', '( '];

export function phaseOf(tool, args) {
  const full = String(tool ?? '');
  const cut = full.lastIndexOf('__');
  const name = cut < 0 ? full : full.slice(cut + 2);
  const arg = (k) => (typeof args?.[k] === 'string' ? args[k] : null);
  switch (name) {
    case 'gentle_odd_phase': return PHASES.includes(arg('phase')) ? arg('phase') : null;
    case 'read': case 'grep': case 'find': case 'ls': case 'codegraph': return 'exploring';
    case 'ask_user_choice': case 'ask_user_question': return 'deciding';
    case 'todo': return 'planning';
    case 'gentle_review': case 'gentle_review_scope': case 'gentle_review_capture': case 'gentle_review_capture_group': return 'checking';
    case 'subagent_run':
      return new Map([['gentle-ai-worker', 'implementing'], ['gentle-ai-verify', 'checking'], ['gentle-ai-explore', 'exploring']]).get(arg('agent')) ?? null;
    case 'edit': case 'write': {
      const path = (arg('path') ?? arg('file_path') ?? '').replaceAll('\\', '/');
      return path.startsWith('odd/tasks/') || path.includes('/odd/tasks/') ? 'planning' : 'implementing';
    }
    case 'bash': case 'powershell': return arg('command') == null ? null : shellPhase(arg('command'));
    default: return null;
  }
}

// A command checks when any segment runs a checker; it explores only when
// every segment is read-only inspection or neutral.
function shellPhase(command) {
  const segments = splitShell(command).map(stripSegment).filter((s) => s && !NEUTRAL.test(s));
  if (!segments.length) return null;
  if (segments.some((s) => CHECKING.test(s))) return 'checking';
  return segments.every((s) => EXPLORING.test(s)) ? 'exploring' : null;
}

// Split on top-level `&&`, `||`, `;`, `|`, `&` and newlines, honouring quotes.
function splitShell(command) {
  const chars = [...command];
  const out = [];
  let current = '';
  let quote = null;
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    if (quote) {
      current += ch;
      if (ch === quote) quote = null;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
    } else if (ch === '\\') {
      current += ch;
      if (i + 1 < chars.length) current += chars[++i];
    } else if (ch === ';' || ch === '|' || ch === '\n' || (ch === '&' && chars[i - 1] !== '>' && chars[i + 1] !== '>')) {
      out.push(current);
      current = '';
      if ((ch === '|' || ch === '&') && chars[i + 1] === ch) i++;
    } else {
      current += ch;
    }
  }
  out.push(current);
  return out;
}

// Drop leading shell keywords and `VAR=value` assignments.
function stripSegment(segment) {
  let rest = segment.trim();
  for (;;) {
    const keyword = SHELL_KEYWORDS.find((k) => rest.startsWith(k));
    let tail = keyword ? rest.slice(keyword.length) : null;
    if (tail == null) {
      const space = /\s/.exec(rest);
      const word = space ? rest.slice(0, space.index) : '';
      const eq = word.indexOf('=');
      if (space && eq > 0 && /^[A-Za-z0-9_]+$/.test(word.slice(0, eq))) tail = rest.slice(space.index + space[0].length);
    }
    if (tail == null) return rest;
    rest = tail.trimStart();
  }
}

// The event of Gentle Shell's session feed that record `r` carries (a
// `gentle-desktop-rpc` widget), as `{ event, data }`; undefined when it
// carries none.
function feedEvent(r) {
  if (r?.type !== 'extension_ui_request' || r.method !== 'setWidget' || r.widgetKey !== 'gentle-desktop-rpc' || !Array.isArray(r.widgetLines) || r.widgetLines.length !== 1) return undefined;
  let doc;
  try {
    doc = JSON.parse(r.widgetLines[0]);
  } catch {
    return undefined;
  }
  if (doc?.schema !== 'gentle-shell.desktop-rpc/v1' || doc.kind !== 'event' || typeof doc.event !== 'string') return undefined;
  return { event: doc.event, data: doc.data };
}

// What the feed's activity section says: its phase label (null when it
// reports none) and how many subagents and background processes run (null
// when it doesn't say); undefined when `activity` is no such section.
function activityOf(activity) {
  if (!activity || typeof activity !== 'object') return undefined;
  const running = (n) => (Number.isSafeInteger(n) && n >= 0 ? n : null);
  return {
    label: typeof activity.phaseLabel === 'string' && activity.phaseLabel ? activity.phaseLabel : null,
    agents: running(activity.agents),
    jobs: running(activity.jobs),
  };
}

// A session transcript, built from its snapshot and live records. The
// conversation screen renders `items` (re-rendering those in `dirty`, or all
// of them after `reset`); `session()` is its inbox entry and `onLatest(latest)`
// gets the latest action for the inbox card.
export function transcriptModel({ session = () => null, onLatest = () => {} } = {}) {
  const c = {
    items: [],
    tools: new Map(),
    streamIx: null,
    questions: new Map(), // id -> {req, busy, error, done, draft}
    working: false,
    startedAt: null,
    loaded: false,
    ended: null,
    queue: [],
    dirty: new Set(),
    reset: true,
    surfaces: new Map(), // id -> {snap, owner}: the latest of each surface, drawn at its first call
    todo: null, // the agent's plan, its latest `todo` call
    // The working line's phase, as on the desktop: the session feed's label
    // (`implementing…`), and the phase the latest tool call implied.
    feedPhase: null,
    feedSaid: 0, // how many times the feed's label was set or dropped
    phase: null,
    // How many subagents and background processes run, as last said: by the
    // feed's activity section or by the lists read or pushed (null until
    // either says).
    work: { agents: null, jobs: null },
    state: null, // what the snapshot said of the agent: model, thinking level
    // What the server left out of the snapshot (a long conversation's first
    // one holds its latest turns): {messages, users (the reader's), cut
    // (image data and outputs cut)}, or null.
    earlier: null,
    // The snapshot is the host's while the agent starts: the conversation
    // its file holds, if any, until the agent's own replaces it.
    starting: false,
    // What the reader sent from this phone and the session hasn't shown yet,
    // in order: {id, text, images, steer, at (the tap), users (the user
    // messages shown then), acked (the host took it), started (its turn
    // did), failed (why the host didn't take it), held (why the host stopped
    // waiting for the agent while it started)}; a steer also `queued` (the
    // queue listed it) and `now` (Send now is taking it out of the queue).
    outbox: [],
  };
  let outboxSeq = 0;

  function push(item) {
    // An agent's message is named by its place, for the thoughts opened in it.
    if (item.kind === 'assistant') item.id = `said-${c.items.length}`;
    c.items.push(item);
    c.dirty.add(item);
    return item;
  }
  function touch(item) {
    c.dirty.add(item);
  }

  function closeStream() {
    const item = c.items[c.streamIx];
    if (item) {
      item.streaming = false;
      touch(item);
    }
    c.streamIx = null;
  }

  function settleTools() {
    for (const tool of c.tools.values()) {
      if (tool.status === 'running') {
        tool.status = 'failed';
        touch(tool);
      }
    }
  }

  function remember(latest) {
    if (latest) onLatest(latest);
  }

  // What a finished call changes beyond its own line: a surface drawn or
  // updated, the plan.
  function noteTool(tool) {
    if (tool.status !== 'done') return;
    if (tool.name === 'gentle_ui') {
      const snap = snapshotOf(tool.details);
      if (snap) {
        const known = c.surfaces.get(snap.id);
        if (!known) {
          c.surfaces.set(snap.id, { snap, owner: tool });
          tool.surface = snap.id;
        } else if (snap.version >= known.snap.version) {
          known.snap = snap;
          if (known.owner !== tool) touch(known.owner);
        }
      }
    }
    const tasks = todoTasks(tool);
    if (tasks) c.todo = tasks;
  }

  // A latest action worded when it is drawn, so a language chosen later
  // reaches the inbox card too.
  function worded(word, code) {
    return code === undefined ? { get lead() { return word(); } } : { get lead() { return word(); }, code };
  }

  function toolLatest(name, args) {
    const verb = TOOL_VERBS[name];
    const subject = toolSubject(name, args);
    return verb ? worded(verb, subject) : { lead: toolTitle(name), code: subject };
  }

  // Its place in the history names it, the same in every snapshot.
  function customItem(m) {
    return { kind: 'custom', id: `custom-${c.items.length}`, customType: m.customType || '', details: m.details || null, text: textOf(m.content) };
  }

  function userText(message) {
    const text = textOf(message.content);
    return text.startsWith(AGENT_WAKE) ? null : text;
  }

  // The reader's messages, those the snapshot left out included.
  const userCount = () => (c.earlier?.users || 0) + c.items.filter((item) => item.kind === 'user').length;
  const lastUserText = () => c.items.findLast((item) => item.kind === 'user')?.text;
  // The prompt on its way: sent, not failed, not shown yet. One at a time.
  const sendingPrompt = () => c.outbox.find((e) => !e.steer && !e.failed) || null;
  // The latest prompt the host did not take, as far as the phone knows.
  const failedPrompt = () => c.outbox.findLast((e) => !e.steer && e.failed) || null;
  function unsend(gone) {
    c.outbox = c.outbox.filter((e) => !gone(e));
  }
  // The turn running began with a wake-up (a subagent's notice the agent
  // gets on its own): its records are no prompt's.
  let wakeTurn = false;
  // What the transcript showed when each prompt was sent, once it was
  // loaded: the text of its last user message. For one sent before it
  // loaded, what its first snapshot showed: that snapshot may predate it.
  const shownAtSend = new WeakMap();

  // A message the reader just sent: waiting for the session to show it.
  // One sent while the agent starts counts as sent before it loaded: what
  // the host showed meanwhile may not be the agent's conversation.
  function outgoing({ text, images = [], steer = false, at = Date.now() }) {
    const entry = { id: ++outboxSeq, text, images, steer, at, users: userCount(), acked: false, started: false, failed: '' };
    if (c.loaded && !c.starting) shownAtSend.set(entry, { last: lastUserText() });
    c.outbox.push(entry);
    return entry;
  }

  // Whether the snapshot just loaded holds the reader's prompt `entry`: its
  // last user message has the prompt's text and is not the one already last
  // when it was sent (`shownAtSend`), which holds after a compaction too. A
  // prompt on its way also counts as there once the snapshot holds more of
  // the reader's messages than were shown then.
  function inSnapshot(entry) {
    const sent = shownAtSend.get(entry);
    const last = lastUserText();
    if (last === entry.text && last !== sent?.last) return true;
    return !entry.failed && sent !== undefined && userCount() > entry.users;
  }

  function assistantError(message) {
    if (message.stopReason === 'error') return message.errorMessage || t('agent.provider_error');
    if (message.stopReason === 'aborted') return t('agent.aborted');
    return null;
  }

  // `kept` holds the questions from before a new snapshot: one still asked
  // keeps its sending/answered state and draft.
  function addQuestion(req, kept) {
    if (!req?.id || !DIALOGS.has(req.method) || c.questions.has(req.id)) return;
    const q = kept?.get(req.id);
    if (q) q.req = req;
    c.questions.set(req.id, q || { req, busy: false, error: '', done: false });
  }

  function loadSnapshot(snap) {
    c.items = [];
    c.tools.clear();
    c.streamIx = null;
    c.reset = true;
    c.dirty.clear();
    c.surfaces = new Map();
    // The plan the server carried from the messages it left out, if any; a
    // `todo` call among the messages below takes its place.
    c.todo = todoTasks({ name: 'todo', details: { gentleTodo: snap?.gentleTodo } });
    c.feedPhase = null;
    c.feedSaid++;
    c.phase = null;
    const count = (n) => (Number.isSafeInteger(n) && n > 0 ? n : 0);
    const earlier = snap?.earlier;
    c.earlier = earlier && typeof earlier === 'object' ? { messages: count(earlier.messages), users: count(earlier.users), cut: count(earlier.cut) } : null;
    const messages = Array.isArray(snap?.messages) ? snap.messages : [];
    // A call with no result yet is still running while the agent streams.
    const streaming = Boolean(snap?.state?.isStreaming);
    const results = new Map();
    for (const m of messages) if (m?.role === 'toolResult') results.set(m.toolCallId, m);
    for (const m of messages) {
      switch (m?.role) {
        case 'user': {
          const text = userText(m);
          if (text != null) push({ kind: 'user', text, images: imagesOf(m.content) });
          break;
        }
        case 'assistant': {
          push({ kind: 'assistant', blocks: blocksOf(m.content), streaming: false, error: assistantError(m) });
          for (const block of Array.isArray(m.content) ? m.content : []) {
            if (block?.type !== 'toolCall') continue;
            const result = results.get(block.id);
            const tool = push({
              kind: 'tool', id: block.id, name: block.name, args: block.arguments || {},
              status: result ? (result.isError ? 'failed' : 'done') : streaming ? 'running' : 'failed',
              output: result ? textOf(result.content) : '',
              cut: result?.cut === true,
              images: result ? resultImagesOf(result.content) : [],
              details: result?.details || null,
            });
            c.tools.set(block.id, tool);
            noteTool(tool);
          }
          break;
        }
        case 'bashExecution':
          // Its place in the history names it, the same in every snapshot.
          push({ kind: 'shell', id: `shell-${c.items.length}`, command: m.command || '', output: m.output || '', cut: m.cut === true, exitCode: m.exitCode ?? null, status: m.exitCode ? 'failed' : 'done' });
          break;
        case 'custom':
          if (m.display !== false && textOf(m.content).trim()) push(customItem(m));
          break;
        default:
          break;
      }
    }
    c.working = streaming;
    const entry = session();
    c.startedAt = c.working ? (entry?.state === 'working' && validTime(entry.since) && entry.since) || Date.now() : null;
    c.state = snap?.state || null;
    const kept = c.questions;
    c.questions = new Map();
    for (const q of Array.isArray(snap?.questions) ? snap.questions : []) addQuestion(q, kept);
    c.loaded = true;
    c.starting = snap?.starting === true;
    c.ended = null;
    // A turn still running is a wake-up's when its last user message is one.
    const lastUser = messages.findLast((m) => m?.role === 'user');
    wakeTurn = streaming && Boolean(lastUser) && userText(lastUser) == null;
    // An agent still starting has read no prompt: the messages on their way
    // wait for its own snapshot.
    if (!c.starting) {
      for (const e of c.outbox) {
        if (shownAtSend.has(e)) continue;
        shownAtSend.set(e, { last: lastUserText() });
        e.users = userCount();
      }
      // The prompt on its way ends once this snapshot holds it; its turn
      // started when the agent streams, unless for a wake-up. A prompt not
      // sent that the snapshot holds was taken after all.
      const prompt = sendingPrompt();
      if (prompt && inSnapshot(prompt)) unsend((e) => e === prompt);
      else if (prompt && streaming && !wakeTurn) prompt.started = true;
      unsend((e) => !e.steer && e.failed && inSnapshot(e));
      // A steer whose message is now the last one, sent after it: delivered.
      unsend((e) => e.steer && lastUserText() === e.text && shownAtSend.get(e).last !== e.text);
    }
    // An idle session ran no turn of a prompt not sent: its end was lost.
    if (!streaming) for (const e of c.outbox) if (e.failed) e.started = false;
    // The latest action, for the inbox card.
    for (let i = c.items.length - 1; i >= 0; i--) {
      const item = c.items[i];
      if (item.kind === 'tool') {
        remember(toolLatest(item.name, item.args));
        break;
      }
      if (item.kind === 'assistant') {
        const text = item.blocks.filter((b) => b.type === 'text').map((b) => b.text).join(' ').trim();
        if (text) {
          remember({ lead: firstLine(text, 140) });
          break;
        }
      }
    }
    const open = [...c.questions.values()].at(-1);
    if (open) remember(open.req.title || open.req.message ? { lead: open.req.title || open.req.message } : worded(() => t('ask.lead')));
  }

  function applyRecord(r) {
    switch (r?.type) {
      case 'agent_start': {
        c.working = true;
        wakeTurn = false;
        c.phase = null;
        // The turn of the prompt on its way, timed from the tap. With none,
        // it may be the turn of the latest one whose request failed: the
        // host may have taken it after all, which its message tells.
        const prompt = sendingPrompt();
        if (prompt) prompt.started = true;
        else if (failedPrompt()) failedPrompt().started = true;
        if (c.startedAt == null) c.startedAt = prompt?.at ?? Date.now();
        break;
      }
      case 'agent_end':
        c.working = false;
        break;
      case 'agent_settled':
        c.working = false;
        c.feedPhase = null;
        c.feedSaid++;
        c.phase = null;
        closeStream();
        settleTools();
        if (c.startedAt != null) push({ kind: 'worked', ms: Date.now() - c.startedAt });
        c.startedAt = null;
        if (!wakeTurn) unsend((e) => !e.steer && !e.failed && e.started);
        wakeTurn = false;
        // A prompt not sent whose message this turn did not bring stays so.
        for (const e of c.outbox) if (e.failed) e.started = false;
        break;
      case 'message_start': {
        const m = r.message || {};
        if (m.role === 'user') {
          const text = userText(m);
          if (text != null) {
            wakeTurn = false;
            // The real message takes the place of the steer Pi delivered,
            // or of the one on its way, or of the one not sent whose turn
            // this is: the host took it after all.
            const steer = c.outbox.find((e) => e.steer && e.text === text);
            if (steer) {
              unsend((e) => e === steer);
            } else {
              const prompt = sendingPrompt();
              if (prompt) unsend((e) => e === prompt);
              unsend((e) => !e.steer && e.failed && e.started && e.text === text);
              for (const e of c.outbox) if (e.failed) e.started = false;
            }
            push({ kind: 'user', text, images: imagesOf(m.content) });
          } else {
            // A wake-up: the turn is the agent's own, not a prompt's.
            wakeTurn = true;
            for (const e of c.outbox) if (!e.steer) e.started = false;
          }
        } else if (m.role === 'assistant') {
          // The agent answers: the prompt it answers is no longer on its way,
          // unless it answers a wake-up.
          if (!wakeTurn) unsend((e) => !e.steer && !e.failed);
          closeStream();
          push({ kind: 'assistant', blocks: blocksOf(m.content), streaming: true, error: null });
          c.streamIx = c.items.length - 1;
        }
        break;
      }
      case 'message_update': {
        const update = r.assistantMessageEvent || {};
        if (c.streamIx == null) {
          // Attached mid-message: the snapshot didn't hold it yet.
          push({ kind: 'assistant', blocks: [], streaming: true, error: null });
          c.streamIx = c.items.length - 1;
        }
        const item = c.items[c.streamIx];
        const at = Number(update.contentIndex) || 0;
        // Blocks before this one that the stream hasn't described yet.
        while (item.blocks.length <= at) item.blocks.push({ type: 'pending', text: '' });
        const block = item.blocks[at];
        switch (update.type) {
          case 'text_start': item.blocks[at] = { type: 'text', text: '' }; break;
          case 'text_delta':
            if (block.type === 'text') block.text += update.delta || '';
            else item.blocks[at] = { type: 'text', text: update.delta || '' };
            break;
          case 'text_end': item.blocks[at] = { type: 'text', text: update.content || block.text || '' }; break;
          // A thought's text, and when it starts and ends.
          case 'thinking_start': case 'thinking_delta': {
            const said = block.type === 'thinking' ? block : (item.blocks[at] = { ...thought(''), startedAt: Date.now() });
            if (update.type === 'thinking_delta' && !said.cut) Object.assign(said, thought(said.text + (update.delta || '')));
            break;
          }
          case 'thinking_end': {
            const said = block.type === 'thinking' ? block : (item.blocks[at] = thought(''));
            if (said.startedAt != null && said.ms == null) said.ms = Date.now() - said.startedAt;
            if (typeof update.content === 'string' && update.content) Object.assign(said, thought(update.content));
            break;
          }
          default: break;
        }
        touch(item);
        break;
      }
      case 'message_end': {
        const m = r.message || {};
        if (m.role === 'custom') {
          if (m.display !== false && textOf(m.content).trim()) push(customItem(m));
        } else if (m.role === 'assistant' && c.streamIx != null) {
          const item = c.items[c.streamIx];
          // The final blocks keep the times of the thoughts seen streaming.
          const before = item.blocks;
          item.blocks = blocksOf(m.content).map((b, i) => {
            const was = before[i];
            if (b.type !== 'thinking' || was?.type !== 'thinking' || was.startedAt == null) return b;
            return { ...b, startedAt: was.startedAt, ms: was.ms ?? Date.now() - was.startedAt };
          });
          item.streaming = false;
          item.error = assistantError(m);
          touch(item);
          c.streamIx = null;
          const text = item.blocks.filter((b) => b.type === 'text').map((b) => b.text).join(' ').trim();
          if (text) remember({ lead: firstLine(text, 140) });
        }
        break;
      }
      case 'tool_execution_start': {
        // The snapshot may already hold this call, still running.
        const known = c.tools.get(r.toolCallId);
        if (known) {
          known.status = 'running';
          touch(known);
        } else {
          c.tools.set(r.toolCallId, push({ kind: 'tool', id: r.toolCallId, name: r.toolName, args: r.args || {}, status: 'running', output: '', images: [], details: null }));
        }
        remember(toolLatest(r.toolName, r.args));
        c.phase = phaseOf(r.toolName, r.args) ?? c.phase;
        break;
      }
      case 'tool_execution_update': {
        const tool = c.tools.get(r.toolCallId);
        if (tool) {
          tool.output = textOf(r.partialResult?.content);
          touch(tool);
        }
        break;
      }
      case 'tool_execution_end': {
        const tool = c.tools.get(r.toolCallId);
        if (tool) {
          tool.status = r.isError ? 'failed' : 'done';
          tool.output = textOf(r.result?.content);
          tool.images = resultImagesOf(r.result?.content);
          tool.details = r.result?.details || null;
          if (Number.isFinite(r.durationMs)) tool.ms = r.durationMs;
          touch(tool);
          noteTool(tool);
          if (r.isError) remember(worded(() => t('tool.failed_lead', { tool: toolTitle(tool.name) }), toolSubject(tool.name, tool.args)));
        }
        break;
      }
      case 'extension_ui_request':
        if (DIALOGS.has(r.method)) {
          addQuestion(r);
          remember(r.title || r.message ? { lead: r.title || r.message } : worded(() => t('ask.lead')));
        } else if (r.method === 'notify' && r.message) {
          push({ kind: 'notice', text: r.message, tone: r.notifyType === 'error' ? 'bad' : r.notifyType === 'warning' ? 'warn' : '' });
        } else {
          const fed = feedEvent(r);
          const activity = fed?.event === 'session_snapshot' ? activityOf(fed.data?.sections?.activity) : undefined;
          if (activity) {
            c.feedPhase = activity.label;
            c.feedSaid++;
            if (activity.agents != null) c.work.agents = activity.agents;
            if (activity.jobs != null) c.work.jobs = activity.jobs;
          }
        }
        break;
      case 'queue_update': {
        c.queue = [...(r.steering || []), ...(r.followUp || [])].map(String);
        // A steer sent from here is queued now, or delivered once the queue
        // no longer lists it after it did; not while Send now takes it out.
        const left = [...c.queue];
        const delivered = new Set();
        for (const e of c.outbox) {
          if (!e.steer || e.now) continue;
          const at = left.indexOf(e.text);
          if (at >= 0) {
            left.splice(at, 1);
            e.queued = true;
          } else if (e.queued) {
            delivered.add(e);
          }
        }
        unsend((e) => delivered.has(e));
        break;
      }
      case 'auto_retry_start':
        push({ kind: 'notice', tone: 'warn', text: t('notice.retrying', { attempt: r.attempt || 0, max: r.maxAttempts || 0, error: r.errorMessage || t('notice.provider_error') }) });
        break;
      case 'auto_retry_end':
        if (r.success === false) push({ kind: 'notice', tone: 'bad', text: r.finalError || t('notice.retries_exhausted') });
        break;
      case 'compaction_start':
        push({ kind: 'notice', text: t('notice.compacting') });
        break;
      case 'extension_error':
        push({ kind: 'notice', tone: 'bad', text: t('notice.extension_error', { event: r.event || '?', error: r.error || '' }) });
        break;
      default:
        break;
    }
  }

  return { c, loadSnapshot, applyRecord, outgoing };
}

// A swipe on the composer that steps through the earlier prompts (px).
const SWIPE_TRAVEL = 40;

function conversation(machineId, sessionId) {
  const meta = () => findSession(machineId, sessionId);
  const { c, loadSnapshot, applyRecord, outgoing } = transcriptModel({
    session: () => meta().session,
    onLatest: (latest) => state.latest.set(key(machineId, sessionId), latest),
  });
  Object.assign(c, {
    linked: true,
    sending: false,
    refusals: 0, // the host refused the stream this many times in a row
    gone: false, // and lists no such session
    asked: null, // the questions as last drawn
    stick: true, // the transcript follows its end until the reader scrolls up
    switching: false, // a past conversation is being resumed in the session
  });
  const expanded = new Set(); // the tool calls the reader opened, by id
  // The composer bar: what the agent runs with, and what the session's
  // Gentle Shell extension reports (null: not asked yet; `desktop` false:
  // the session has no extension that answers).
  const bar = { model: null, thinking: null, levels: null, percent: null, stats: null, agents: null, jobs: null, changes: null, profiles: null, profile: null, permission: null, review: null };
  // Whether a subagent's thread may be read: not once the session's
  // extension refused `get_subagent_thread` as a method it doesn't offer.
  let threadsOffered = true;
  const images = []; // {type, mimeType, data, url} waiting to be sent
  const rctx = {
    get surfaces() { return c.surfaces; },
    surfaceCtx: (snap) => ({
      send: (changes, summary, spec) => command({ type: 'prompt', message: eventMessage(snap, changes, summary, spec) }),
      expand: (title, build) => openSheet(title, build(), { full: true }),
    }),
    busy: () => blockedSend(),
    retry: (id) => retry(id),
    edit: (id) => edit(id),
    sendNow: (id) => sendNow(id),
    nowBusy: () => Boolean(nowAsked),
    actions: (item) => messageActions(item),
  };
  const command = (cmd) => request('api/command', { machine: machineId, session: sessionId, command: cmd });
  const ask = (method, params) => desktop(machineId, sessionId, method, params);

  const title = h('h1', { tabindex: '-1' });
  const where = h('p', { class: 'where' });
  const avatar = h('span', { class: 'avatar', 'aria-hidden': 'true' });
  const tx = h('div', { class: 'tx', role: 'log', 'aria-label': t('conv.transcript') });
  const ended = h('p', { class: 'ended', role: 'status', hidden: true });
  const asks = h('section', { class: 'asks', 'aria-label': t('conv.questions') });
  const elapsedText = h('span', { class: 'el' });
  const thinkingLabel = h('span', {});
  const stopButton = h('button', { class: 'stop', type: 'button', 'aria-label': t('conv.stop_agent'), onclick: stop }, icon('stop', 'fill'), t('conv.stop'));
  // What runs on its own (subagents, background processes), while any runs:
  // beside the phase while the agent works (`workSlot`), on a line of its
  // own above the composer while it is idle (`workLine`). A tap opens the
  // sheet of the kind with more running, the subagents' on a tie.
  const workButton = h('button', { class: 'work', type: 'button', hidden: true, onclick: (e) => drawers.tool((c.work.agents || 0) >= (c.work.jobs || 0) ? 'agents' : 'jobs', e.currentTarget) });
  const workSlot = h('span', { class: 'workslot' });
  const workLine = h('div', { class: 'workline', hidden: true });
  // The status line, as the desktop's activity line: the turn's clock, then
  // what the agent does and what runs on its own; Stop at its end.
  const thinking = h('div', { class: 'thinking', role: 'status', hidden: true },
    elapsedText, h('span', { class: 'vsep', 'aria-hidden': 'true' }),
    h('span', { class: 'phase' }, h('span', { class: 'flower', 'aria-hidden': 'true' }, '✻'), thinkingLabel), workSlot, stopButton);
  const stopError = h('p', { class: 'err', role: 'alert' });
  const queued = h('ul', { class: 'queued', 'aria-label': t('conv.queued') });
  const input = h('textarea', { id: 'composer', rows: '1', placeholder: t('conv.placeholder'), autocomplete: 'off', oninput: typed, onpaste: paste, onkeydown: (e) => {
    if (sendsOnEnter(e)) {
      e.preventDefault();
      send();
    }
    // A hardware keyboard's arrows step through the earlier prompts from
    // the field's first line (up) or last line (down), as the chevrons do.
    if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && !e.shiftKey && !e.altKey && !e.metaKey && !e.ctrlKey) {
      const value = input.value;
      const edge = e.key === 'ArrowUp'
        ? value.lastIndexOf('\n', (input.selectionStart ?? 0) - 1) < 0
        : value.indexOf('\n', input.selectionEnd ?? value.length) < 0;
      if (edge && recall(e.key === 'ArrowUp' ? 1 : -1)) e.preventDefault();
    }
  } });
  const picker = h('input', { type: 'file', accept: 'image/png,image/jpeg,image/webp,image/gif', multiple: true, hidden: true, onchange: (e) => {
    addImages([...e.target.files]);
    e.target.value = '';
  } });
  // One round + at the left of the composer's row: it opens a short menu
  // right above the composer to attach images, put one of the session's
  // commands or a file of its folder in the text (`showMore`), and turns
  // to × while the menu is open. A row is a button of its own, so more fit.
  let moreOpen = false;
  const moreButton = h('button', { class: 'round more', type: 'button', 'aria-label': t('more.open'), 'aria-haspopup': 'menu', 'aria-expanded': 'false', 'aria-controls': 'more-menu',
    onclick: (e) => showMore(!moreOpen, { focus: e.detail === 0 }) }, h('span', { class: 'face' }, icon('plus')));
  const moreRow = (key, tile, name, help, act, i) => h('button', { class: `mi ${key}`, type: 'button', role: 'menuitem', 'data-key': `more-${key}`, style: `--i: ${i}`, onclick: () => {
    // Chosen from the keyboard (or a finger that focused it), the focus
    // goes back to the +, so a sheet the row opens gives it back there.
    showMore(false, { restore: moreMenu.contains(document.activeElement) });
    act();
  } }, h('span', { class: 'tile', 'aria-hidden': 'true' }, tile), h('b', {}, name), h('small', {}, help));
  const moreRows = [
    moreRow('photo', icon('image'), t('more.photo'), t('more.photo_help'), () => picker.click(), 0),
    moreRow('commands', h('span', { class: 'glyph' }, '/'), t('commands.title'), t('more.commands_help'), showCommands, 1),
    moreRow('mention', h('span', { class: 'glyph' }, '@'), t('more.mention'), t('more.mention_help'), showMention, 2),
  ];
  // Its last line: typing `/` or `@` does it too, each mark as a key.
  const moreHint = h('p', { class: 'morefoot', role: 'none' }, t('more.typing').split(/([/@])/).map((part, i) => (i % 2 ? h('kbd', {}, part) : part)));
  const moreMenu = h('div', { class: 'moremenu', id: 'more-menu', role: 'menu', 'aria-label': t('more.title'), hidden: true, onkeydown: moreKeys }, moreRows, moreHint);
  // At the composer's top edge, taking no room: the menu rises from it.
  const moreWrap = h('div', { class: 'morewrap' }, moreMenu);
  for (const el of [moreButton, moreMenu]) el.addEventListener('focusout', (e) => {
    if (moreOpen && e.relatedTarget && !moreButton.contains(e.relatedTarget) && !moreMenu.contains(e.relatedTarget)) showMore(false);
  });
  // What typing `/` first offers, over the composer.
  const cmdMenu = h('div', { class: 'cmdmenu', hidden: true });
  const thumbs = h('ul', { class: 'thumbs', 'aria-label': t('conv.images') });
  const chips = h('div', { class: 'cbar', role: 'toolbar', 'aria-label': t('conv.session') });
  // A chip's or the task pill's tool, opened in the tool drawer.
  const openTool = (id) => (e) => drawers.tool(id, e?.currentTarget);
  const todoBar = h('button', { class: 'todo-pill', type: 'button', hidden: true, onclick: openTool('plan') });
  const sendButton = h('button', { class: 'round send', type: 'submit', 'aria-label': t('conv.send') }, icon('up'));
  const sendError = h('p', { class: 'err', role: 'alert' });
  // The composer card: the text on top; under it the +, the session's chips
  // (they scroll sideways when the row is short) and Send, always in reach.
  const form = h('form', { class: 'composer', onsubmit: (e) => {
    e.preventDefault();
    send();
  } }, thumbs, h('label', { class: 'sr', for: 'composer' }, t('conv.message_label')), input,
  h('div', { class: 'ctrls' }, moreButton, chips, sendButton), sendError, picker);
  // A swipe up on the composer recalls an earlier prompt, down a later one,
  // while the field is empty or holds one of them and has nothing of its own
  // to scroll.
  let swipeFrom = null;
  form.addEventListener('touchstart', (e) => {
    const at = e.touches?.[0];
    swipeFrom = at && e.touches.length === 1 ? { x: at.clientX, y: at.clientY } : null;
  });
  form.addEventListener('touchend', (e) => {
    const at = e.changedTouches?.[0];
    const from = swipeFrom;
    swipeFrom = null;
    if (!from || !at || !canRecall() || input.scrollHeight > input.clientHeight + 1) return;
    const dx = at.clientX - from.x;
    const dy = at.clientY - from.y;
    if (Math.abs(dy) >= SWIPE_TRAVEL && Math.abs(dy) > 2 * Math.abs(dx)) recall(dy < 0 ? 1 : -1);
  });

  const closeButton = h('button', { class: 'iconbtn close', type: 'button', 'aria-label': t('conv.close_session'), onclick: askClose }, icon('x'));
  // The desktop's title bar: the workspaces drawer's button, the session's
  // badge and name, back to the Inbox (the phone's list of sessions), the
  // task pill (over the panel, or in the bar when rotated), Close, and the
  // tools drawer's button.
  const leftButton = h('button', { class: 'iconbtn', type: 'button', 'aria-label': t('drawer.workspaces'), 'aria-controls': 'drawer-left', 'aria-expanded': 'false', onclick: (e) => drawers.open('left', e.currentTarget) }, icon('panel-l'));
  const rightButton = h('button', { class: 'iconbtn', type: 'button', 'aria-label': t('drawer.tools'), 'aria-controls': 'drawer-right', 'aria-expanded': 'false', onclick: (e) => drawers.open('right', e.currentTarget) }, icon('panel-r'));
  // Over the transcript's foot: back to the latest message while scrolled
  // away from it, and what a copy says.
  const jumpButton = h('button', { class: 'round jump', type: 'button', hidden: true, 'aria-label': t('conv.jump_latest'), onclick: jumpToLatest }, icon('down'));
  const toast = h('p', { class: 'toast', role: 'status', hidden: true });
  const panel = h('main', { class: 'panel' }, tx, h('div', { class: 'jumpwrap' }, toast, jumpButton), ended, asks, h('div', { class: 'thinkwrap' }, thinking, workLine, stopError), queued, cmdMenu, moreWrap, form);
  const head = h('header', { class: 'convhead' },
    leftButton,
    h('a', { class: 'wschip', href: '#/', 'aria-label': t('nav.back_inbox') }, avatar, h('span', { class: 'tw' }, title, where), icon('chevd', 'cd')),
    todoBar,
    h('a', { class: 'iconbtn', href: '#/machines', 'aria-label': t('nav.new_session') }, icon('plus')),
    closeButton,
    rightButton);
  // The drawers, the desktop's rails: the workspaces from the left, the
  // tools from the right, over a scrim that closes them.
  const closeDrawer = () => h('button', { class: 'iconbtn', type: 'button', 'aria-label': t('common.close'), onclick: () => drawers.close() }, icon('x'));
  const scrim = h('div', { class: 'scrim', hidden: true, 'aria-hidden': 'true', onclick: () => drawers.close() });
  const leftHeading = h('h2', { tabindex: '-1' }, t('drawer.workspaces'));
  const leftBody = h('div', { class: 'dbody' });
  const bots = botTexts();
  const leftDrawer = h('section', { class: 'drawer left', id: 'drawer-left', role: 'dialog', 'aria-modal': 'true', 'aria-label': t('drawer.workspaces'), inert: true },
    h('header', { class: 'dhead' }, leftHeading, closeDrawer()),
    leftBody,
    // The Inbox's sections, Bots in a page with their texts; the Machines
    // screen starts a new session.
    h('nav', { class: 'dfoot', 'aria-label': t('nav.sections') }, [['#/', 'inbox', t('nav.inbox')], bots ? ['#/all-bots', 'bot', botText(bots, 'bots.title')] : null,
      ['#/machines', 'plus', t('nav.new_session')], ['#/stats', 'chart', t('screen.stats')], ['#/settings', 'gear', t('screen.settings')]]
      .filter(Boolean).map(([href, name, text]) => h('a', { class: 'fbtn', href, onclick: (e) => { e.preventDefault(); navigate(href); } }, icon(name), text))));
  const rightDrawer = h('section', { class: 'drawer right', id: 'drawer-right', role: 'dialog', 'aria-modal': 'true', 'aria-label': t('drawer.tools'), inert: true });
  screen.replaceChildren(head, panel, scrim, leftDrawer, rightDrawer);
  tx.append(h('p', { class: 'loading', role: 'status' }, icon('spin', 'spin'), t('conv.loading')));
  const follow = () => {
    if (c.stick) tx.scrollTop = tx.scrollHeight;
  };
  // The question the transcript last showed the agent's text for.
  let shownFor = null;
  // A question just asked: the agent's latest text in this turn, the one
  // that asks it, shows from its start (as far as the transcript scrolls),
  // and stays so while it waits; once answered, the end is followed again.
  function showAsked() {
    const open = [...c.questions.values()].filter((q) => !q.done).at(-1);
    if (!open) {
      if (shownFor != null) c.stick = true;
      shownFor = null;
      return;
    }
    if (open.req.id === shownFor) return;
    shownFor = open.req.id;
    for (let i = c.items.length - 1; i >= 0; i--) {
      const item = c.items[i];
      if (item.kind === 'user') return;
      if (item.kind !== 'assistant' || !item.el?.isConnected || !item.blocks.some((b) => b.type === 'text' && b.text.trim())) continue;
      tx.scrollTop += item.el.getBoundingClientRect().top - tx.getBoundingClientRect().top;
      c.stick = false;
      return;
    }
  }
  tx.addEventListener('scroll', () => {
    c.stick = tx.scrollHeight - tx.scrollTop - tx.clientHeight < 80;
    drawJump();
  });
  function drawJump() {
    jumpButton.hidden = c.stick || !c.loaded;
  }
  function jumpToLatest() {
    c.stick = true;
    tx.scrollTop = tx.scrollHeight;
    drawJump();
  }

  // What can be done with one of the reader's messages or the agent's, from
  // its actions button: Copy, and on the reader's own, Edit and resend. A
  // long press is the phone's own: selecting a part of the text.
  function messageActions(item) {
    const own = item.kind === 'user';
    const text = own ? item.text : saidText(item) || item.error || '';
    const option = (name, label, onclick) => h('button', { class: 'opt compact', type: 'button', onclick },
      h('span', { class: 'oi', 'aria-hidden': 'true' }, icon(name)), h('span', { class: 'ol' }, h('b', {}, label)));
    const sheet = openSheet(t('msg.title'), [
      option('copy', t('copy.copy'), async () => {
        const done = await copyText(text);
        sheet.close();
        say(done ? t('copy.done') : t('copy.failed'));
      }),
      own && !input.disabled ? option('pen', t('msg.edit_resend'), () => {
        sheet.close();
        // Its images the phone still has the data of.
        restore(item.text, (item.images || []).filter(imageSrc).map((b) => ({ type: 'image', mimeType: b.mimeType, data: b.data, url: imageSrc(b) })));
        input.focus();
      }) : null,
    ]);
  }

  // A short note over the transcript's foot (a copy done).
  let toastWait = 0;
  function say(text) {
    toast.textContent = text;
    toast.hidden = false;
    clearTimeout(toastWait);
    toastWait = setTimeout(() => { toast.hidden = true; }, COPIED_MS);
  }
  // A question card, the keyboard or a new line resizing the transcript;
  // the + menu's room over the composer changes with it. The chips' row
  // resized (the phone turned) has more or less past its edges.
  const resized = new ResizeObserver(() => {
    follow();
    if (moreOpen) placeMore();
    drawFade();
  });
  resized.observe(tx);
  resized.observe(chips);

  // -- the + menu

  // Open or close the + menu. Opened from the keyboard (`focus`) the focus
  // goes to its first row it can use; a tap leaves the focus where it was,
  // so a phone's keyboard stays as it was. Closed with `restore`, the focus
  // goes back to the +. While it is open a tap outside it or Escape closes
  // it, and so does the focus leaving it.
  function showMore(open, { focus = false, restore = false } = {}) {
    if (open === moreOpen) return;
    moreOpen = open;
    moreMenu.hidden = !open;
    moreButton.setAttribute('aria-expanded', String(open));
    moreButton.setAttribute('aria-label', open ? t('more.close') : t('more.open'));
    if (open) {
      placeMore();
      document.addEventListener('keydown', moreEscape);
      document.addEventListener('pointerdown', moreOutside, true);
      if (focus) moreRows.find((row) => !row.disabled)?.focus({ preventScroll: true });
    } else {
      document.removeEventListener('keydown', moreEscape);
      document.removeEventListener('pointerdown', moreOutside, true);
      if (restore) moreButton.focus({ preventScroll: true });
    }
  }
  function moreEscape(e) {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    showMore(false, { restore: true });
  }
  function moreOutside(e) {
    if (!moreButton.contains(e.target) && !moreMenu.contains(e.target)) showMore(false);
  }
  // The arrows walk the rows round, Home and End go to the first and last.
  function moreKeys(e) {
    const rows = moreRows.filter((row) => !row.disabled);
    const at = rows.indexOf(document.activeElement);
    if (at < 0) return;
    const to = { ArrowDown: (at + 1) % rows.length, ArrowUp: (at - 1 + rows.length) % rows.length, Home: 0, End: rows.length - 1 }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    rows[to].focus();
  }
  // Over the composer, its rows starting where the + does (the menu's
  // border and padding, 5 px, to its left), inside the panel; no taller
  // than the panel's room over the composer, which a phone's keyboard
  // shrinks: the rows scroll in it then.
  function placeMore() {
    const at = moreWrap.getBoundingClientRect();
    const room = at.top - panel.getBoundingClientRect().top;
    const most = at.width - moreMenu.getBoundingClientRect().width;
    moreMenu.style.left = `${Math.max(0, Math.min(moreButton.getBoundingClientRect().left - at.left - 5, most))}px`;
    moreMenu.style.maxHeight = `calc(${Math.max(0, room)}px - 2 * var(--gap))`;
  }

  // The field as tall as its text (`fitField`); text taken out measures it
  // anew, and the transcript keeps the place it had meanwhile.
  let fitted = 0; // the length of the text the field was last fitted to
  function grow() {
    if (input.value.length >= fitted) {
      fitted = fitField(input, fitted);
      return;
    }
    const top = tx.scrollTop;
    fitted = fitField(input, fitted);
    if (tx.scrollTop !== top) tx.scrollTop = top;
  }

  // Typing leaves the earlier prompts: what is in the field is the reader's.
  function typed() {
    recalled = -1;
    grow();
    drawCommandMenu();
  }

  // The prompt history: the reader's earlier prompts in this conversation,
  // newest first, and the one the field holds (`recalled`, -1: none). One
  // `step` back (1) or forward (-1), when it can go; forward from the newest
  // empties the field.
  let recalled = -1;
  const earlierPrompts = () => c.items.filter((item) => item.kind === 'user' && item.text.trim()).map((item) => item.text).reverse();
  const canRecall = () => !input.disabled && (recalled >= 0 || !input.value.trim()) && earlierPrompts().length > 0;
  function recall(step) {
    const prompts = earlierPrompts();
    const at = Math.min(recalled + step, prompts.length - 1);
    if (!canRecall() || at < -1 || at === recalled) return false;
    recalled = at;
    input.value = at < 0 ? '' : prompts[at];
    grow();
    input.setSelectionRange?.(input.value.length, input.value.length);
    return true;
  }

  // -- model

  const isWorking = () => (c.loaded ? c.working : meta().session?.state === 'working');
  // A prompt sent from here whose turn hasn't started: the working line
  // shows for it, and nothing else is sent meanwhile.
  const waitingTurn = () => c.outbox.find((e) => !e.steer && !e.failed && !e.started) || null;
  // Send now asked: until its prompt goes, nothing else is sent.
  let nowAsked = false;
  const blockedSend = () => c.sending || c.switching || nowAsked || Boolean(waitingTurn());

  // -- view

  let frame = 0;
  let startingLine = null; // the line saying the agent starts, while drawn
  function schedule() {
    if (!frame) frame = requestAnimationFrame(flush);
  }

  // The reader's messages not shown by the session yet, after the transcript,
  // in the place the real ones take; redrawn when one comes, goes or fails.
  const outboxEl = h('div', { class: 'outbox' });
  let outboxDrawn = '';
  function drawOutbox() {
    const shown = c.outbox.filter((e) => e.failed || !isSlash(e.text));
    // A steer is drawn as one until Send now takes it: then as on its way.
    const steer = (e) => e.steer && !e.now;
    const ready = (e) => Boolean(e.acked || e.queued);
    const drawn = JSON.stringify([shown.map((e) => [e.id, e.failed, e.failed && e.started, steer(e), ready(e)]), blockedSend(), c.starting]);
    if (drawn !== outboxDrawn) {
      outboxDrawn = drawn;
      refill(outboxEl, shown.map((e) => renderItem({ kind: 'user', id: e.id, text: e.text, images: e.images, pending: !e.failed, waiting: c.starting, failed: e.failed, started: e.started, steer: steer(e), ready: ready(e) }, expanded, rctx)));
    }
    if (tx.lastElementChild !== outboxEl) tx.append(outboxEl);
  }

  function flush() {
    frame = 0;
    if (c.reset) {
      c.stick = true;
      tx.replaceChildren();
      // What the snapshot left out comes with the whole conversation.
      const { messages: left = 0, cut = 0 } = c.earlier || {};
      if (left || cut) {
        tx.append(h('button', { class: 'earlier btn sec small', type: 'button', onclick: () => live.reopen(sessionUrl(true)) },
          left ? t('transcript.earlier') : t('transcript.full')));
      }
      for (const item of c.items) tx.append((item.el = renderItem(item, expanded, rctx)));
      shownFor = null;
      startingLine = c.starting ? h('p', { class: 'line starting', role: 'status' }, t('conv.starting')) : null;
      if (startingLine) tx.append(startingLine);
      else if (c.loaded && !c.items.length && !c.outbox.length) tx.append(h('p', { class: 'line first' }, t('conv.empty')));
      c.reset = false;
    } else {
      tx.querySelector(':scope > .line.first')?.remove();
      // The agent never came up (the stream ended): it starts no more.
      if (!c.starting) startingLine?.remove();
      for (const item of c.dirty) {
        const node = renderItem(item, expanded, rctx);
        if (item.el?.isConnected) {
          item.el.replaceWith(node);
        } else {
          tx.append(node);
        }
        item.el = node;
      }
    }
    c.dirty.clear();
    if (c.loaded) drawOutbox();
    drawChrome();
  }

  function drawHeader() {
    const { machine, session } = meta();
    const name = session?.title?.trim() || basename(session?.cwd) || t('conv.session');
    title.textContent = name;
    title.title = name;
    avatar.textContent = (/[\p{L}\p{N}]/u.exec(name)?.[0] || '·').toUpperCase();
    document.title = t('doc.session', { name });
    where.textContent = [machine?.name, session?.cwd, currentModel(bar.model, c.state)?.id].filter(Boolean).join(' · ');
  }

  function drawChrome() {
    drawHeader();
    const { machine } = meta();
    const off = machine?.status === 'unreachable';
    const working = isWorking() && !c.ended && !c.gone;
    // A prompt on its way shows the working line before its turn starts.
    const busy = (working || Boolean(waitingTurn())) && !c.ended && !c.gone;
    const waits = [...c.questions.values()].some((q) => !q.done);
    // Stopping before the turn starts would reach an agent with nothing to
    // stop, and the prompt would run anyway.
    stopButton.disabled = stopping || !isWorking();
    thinking.hidden = !busy;
    thinking.classList.toggle('waits', waits);
    thinkingLabel.textContent = waits ? t('state.waiting') : c.feedPhase || (c.phase ? `${c.phase}…` : t('thinking.live'));
    tick();
    tx.setAttribute('aria-busy', String(busy));

    ended.hidden = !c.ended && !off;
    ended.textContent = c.ended
      ? (c.ended === true ? t('conv.ended') : t('conv.ended_why', { reason: c.ended }))
      : !off ? ''
        : lastSeen(machine) ? t('conv.machine_off', { machine: machine.name, seen: lastSeen(machine) })
          : t('conv.machine_off_never', { machine: machine.name });

    // Redraw the questions only when one changed, so typing an answer keeps
    // its field while records stream in.
    const asked = JSON.stringify([...c.questions.values()].map((q) => [q.req.id, q.busy, q.done, q.error]));
    if (asked !== c.asked) {
      c.asked = asked;
      refill(asks, [...c.questions.values()].map(askCard));
    }
    showAsked();
    // What is queued, but this phone's steers, which the transcript shows;
    // slash text, drawn there as nothing, shows here until the queue has it.
    const mine = c.outbox.filter((e) => e.steer && !isSlash(e.text)).map((e) => e.text);
    const others = c.queue.filter((text) => {
      const at = mine.indexOf(text);
      if (at >= 0) mine.splice(at, 1);
      return at < 0;
    });
    refill(queued, [
      ...others.map((text) => h('li', {}, t('conv.queued_item', { text: firstLine(text, 120) }))),
      ...c.outbox.filter((e) => e.steer && isSlash(e.text) && !e.queued).map((e) => h('li', { class: 'sending' }, t('conv.sending_item', { text: firstLine(e.text, 120) }))),
    ]);
    drawTodo();
    drawBar();

    const blocked = Boolean(c.ended) || c.gone || off;
    input.disabled = blocked;
    closeButton.hidden = Boolean(c.ended) || c.gone;
    sendButton.disabled = blocked || blockedSend();
    // Each row as its button was before; the + while any row can act.
    for (const row of moreRows) row.disabled = blocked;
    moreButton.disabled = moreRows.every((row) => row.disabled);
    if (moreButton.disabled) showMore(false);
    input.placeholder = working ? t('conv.placeholder_steer') : t('conv.placeholder');
    sendButton.setAttribute('aria-label', working ? t('conv.send_steer') : t('conv.send'));
    follow();
    drawJump();
  }

  function tick() {
    // A prompt on its way counts from the tap until its turn has a start.
    const from = (isWorking() && c.startedAt) || c.outbox.find((e) => !e.steer && !e.failed)?.at;
    elapsedText.textContent = from ? elapsed(Date.now() - from) : '';
  }

  function askCard(q) {
    const r = q.req;
    const id = `ask-${r.id}`;
    const disabled = q.busy || q.done;
    const answer = (payload) => sendAnswer(q, payload);
    let body;
    if (r.method === 'confirm') {
      body = [
        r.message ? h('div', { class: 'cmd' }, r.message) : null,
        h('div', { class: 'acts' },
          h('button', { class: 'btn sec', type: 'button', disabled, 'data-key': `${id}-deny`, onclick: () => answer({ confirmed: false }) }, t('ask.deny')),
          h('button', { class: 'btn primary', type: 'button', disabled, 'data-key': `${id}-ok`, onclick: () => answer({ confirmed: true }) }, t('ask.approve'))),
      ];
    } else if (r.method === 'select') {
      body = [
        r.message ? h('p', { class: 'msg' }, r.message) : null,
        h('div', { class: 'choices' }, (r.options || []).map((option, i) => {
          const label = typeof option === 'string' ? option : option?.label ?? String(option);
          return h('button', { class: 'btn sec', type: 'button', disabled, 'data-key': `${id}-${i}`, onclick: () => answer({ value: label }) }, label);
        })),
        h('button', { class: 'dismiss', type: 'button', disabled, 'data-key': `${id}-x`, onclick: () => answer({ cancelled: true }) }, t('ask.dismiss')),
      ];
    } else {
      const field = r.method === 'editor'
        ? h('textarea', { id: `${id}-v`, disabled }, r.prefill || '')
        : h('input', { id: `${id}-v`, type: 'text', placeholder: r.placeholder || '', disabled, autocomplete: 'off' });
      field.dataset.key = `${id}-v`;
      if (q.draft != null) field.value = q.draft;
      field.addEventListener('input', () => { q.draft = field.value; });
      body = h('form', { class: 'choices', onsubmit: (e) => {
        e.preventDefault();
        answer({ value: field.value });
      } },
      h('label', { class: 'sr', for: `${id}-v` }, r.title || t('ask.answer')),
      field,
      h('div', { class: 'acts' },
        h('button', { class: 'btn sec', type: 'button', disabled, 'data-key': `${id}-x`, onclick: () => answer({ cancelled: true }) }, t('common.cancel')),
        h('button', { class: 'btn primary', type: 'submit', disabled, 'data-key': `${id}-ok` }, t('conv.send'))));
    }
    return h('article', { class: 'ask', 'aria-labelledby': `${id}-q` },
      h('h2', { class: 'q', id: `${id}-q` }, r.title || (r.method === 'confirm' ? t('ask.allow') : t('ask.asks'))),
      body,
      h('p', { class: 'outcome', role: 'status' }, q.busy ? t('send.sending') : q.done ? t('ask.answered') : ''),
      h('p', { class: 'err', role: 'alert' }, q.error));
  }

  // -- actions

  async function sendAnswer(q, payload) {
    q.busy = true;
    q.error = '';
    drawChrome();
    try {
      await request('api/answer', { machine: machineId, session: sessionId, id: q.req.id, ...payload });
      q.done = true;
    } catch (error) {
      q.error = t('ask.not_recorded', { error: error.message });
    }
    q.busy = false;
    drawChrome();
  }

  // The message shows the moment Send is tapped: the field and the images
  // clear and the text goes on its way. The field keeps the focus.
  function send() {
    const text = input.value.trim();
    if ((!text && !images.length) || blockedSend() || input.disabled) return;
    const sent = images.splice(0, images.length);
    input.value = '';
    recalled = -1;
    drawThumbs();
    grow();
    drawCommandMenu();
    dispatch(text, sent);
  }

  // Send `text` and `sent` (the images): a prompt is drawn in the transcript
  // as on its way, with the working line; a steer, as reaching the agent
  // when its current step ends. A prompt the host doesn't take stays as not
  // sent; a steer's text and images go back in the field.
  const graceWaits = new Set(); // the grace waits pending, cleared when the screen is left
  // Prompts sent while the agent started whose answer the host stopped
  // waiting for: the agent reads them once up. Their grace starts then.
  const held = new Set();

  // After the grace `entry` gets, `end()` unless its turn started or it is
  // gone.
  function graceFor(entry, end) {
    const wait = setTimeout(() => {
      graceWaits.delete(wait);
      if (entry.started || !c.outbox.includes(entry)) return;
      end();
      schedule();
    }, pendingGrace(entry.text));
    graceWaits.add(wait);
  }

  // With the agent up, a held prompt whose turn does not start within the
  // grace is not sent, with the host's error: should the agent take it
  // after all, its message replaces it as for any prompt not sent.
  function releaseHeld() {
    if (c.starting) return;
    for (const entry of held) graceFor(entry, () => { entry.failed = entry.held; });
    held.clear();
  }

  async function dispatch(text, sent) {
    const steer = isWorking();
    const early = c.starting;
    const entry = outgoing({ text, images: sent, steer });
    c.sending = true;
    sendError.textContent = '';
    if (c.loaded) {
      cancelAnimationFrame(frame);
      flush();
    } else {
      drawChrome();
    }
    const cmd = { type: steer ? 'steer' : 'prompt', message: text };
    if (sent.length) cmd.images = sent.map(({ type, mimeType, data }) => ({ type, mimeType, data }));
    try {
      await command(cmd);
      entry.acked = true;
      // Taken, it may start no turn (an extension command): the wait ends
      // after the grace unless the turn started. A steer queued waits for
      // the step to end, however long it takes.
      graceFor(entry, () => {
        if (!entry.queued && !entry.now) c.outbox = c.outbox.filter((e) => e !== entry);
      });
    } catch (error) {
      // A steer, or a prompt with no transcript to show it in yet: its text
      // and images go back in the field, with the error.
      if (steer || !c.loaded) {
        c.outbox = c.outbox.filter((e) => e !== entry);
        restore(text, sent);
        sendError.textContent = error.message;
      } else if (early && error.status === 502) {
        // Sent while the agent started, the host's wait (~30 s) can run out
        // before the agent is up: it stays on its way.
        entry.held = error.message;
        held.add(entry);
        releaseHeld();
      } else {
        entry.failed = error.message;
      }
    }
    c.sending = false;
    if (title.isConnected) schedule();
  }

  // Put `text` and `sent` back in the composer, before what is there now.
  function restore(text, sent) {
    input.value = [text, input.value].filter(Boolean).join('\n');
    recalled = -1;
    images.unshift(...sent);
    drawThumbs();
    grow();
  }

  // The message not sent with `id`, taken off the transcript.
  function takeFailed(id) {
    const entry = c.outbox.find((e) => e.id === id && e.failed);
    if (entry) c.outbox = c.outbox.filter((e) => e !== entry);
    return entry;
  }

  function retry(id) {
    if (blockedSend() || input.disabled) return;
    // Not while a turn that may be its own has started: its message tells.
    if (c.outbox.some((e) => e.id === id && e.started)) return;
    const entry = takeFailed(id);
    if (entry) dispatch(entry.text, entry.images);
  }

  function edit(id) {
    const entry = takeFailed(id);
    if (!entry) return;
    restore(entry.text, entry.images);
    input.focus();
    schedule();
  }

  // Send now, on a steer: as Pi's Esc twice does with what is queued, take
  // it out of the queue (`clear_queue`; Pi resumes queued messages after an
  // abort), stop the turn, and once the agent has settled send what came out
  // (a blank line apart, the desktop's queued ones too) with this phone's
  // images as one prompt. With nothing queued any more it was delivered:
  // nothing stops. A failed stop puts it all back in the field, unsent.
  // `nowAsked`, until then; `{message, images, entries}` once stopped.
  async function sendNow(id) {
    if (nowAsked || !c.outbox.some((e) => e.id === id && e.steer && !e.now)) return;
    nowAsked = true;
    sendError.textContent = '';
    stopError.textContent = '';
    const steers = c.outbox.filter((e) => e.steer && !isSlash(e.text));
    for (const e of steers) e.now = true;
    schedule();
    let texts;
    try {
      const answer = await command({ type: 'clear_queue' });
      texts = [...(answer?.data?.steering || []), ...(answer?.data?.followUp || [])].map(String);
    } catch (error) {
      for (const e of steers) e.now = false;
      nowAsked = false;
      sendError.textContent = error.message;
      schedule();
      return;
    }
    // This phone's steers that came out of the queue; any other was
    // delivered meanwhile or isn't queued yet, and stays as it was.
    const left = [...texts];
    const taken = c.outbox.filter((e) => {
      const at = e.now ? left.indexOf(e.text) : -1;
      if (at >= 0) left.splice(at, 1);
      return at >= 0;
    });
    for (const e of c.outbox) if (e.now && !taken.includes(e)) e.now = false;
    const message = texts.join('\n\n');
    const images = taken.flatMap((e) => e.images);
    if (!texts.length) {
      nowAsked = false;
      schedule();
      return;
    }
    try {
      await command({ type: 'abort' });
    } catch (error) {
      // The turn may still run: a send could steer it.
      c.outbox = c.outbox.filter((e) => !taken.includes(e));
      restore(message, images);
      stopError.textContent = t('conv.stop_failed', { error: error.message });
      nowAsked = false;
      schedule();
      return;
    }
    nowAsked = { message, images, entries: taken };
    sendLater();
  }

  // What Send now took out of the queue, as a prompt once the agent has
  // settled (never a steer).
  function sendLater() {
    if (typeof nowAsked !== 'object' || isWorking() || c.ended) return;
    const { message, images, entries } = nowAsked;
    nowAsked = false;
    c.outbox = c.outbox.filter((e) => !entries.includes(e));
    dispatch(message, images);
  }

  let stopping = false;
  async function stop() {
    stopping = true;
    stopButton.disabled = true;
    stopError.textContent = '';
    try {
      await request('api/command', { machine: machineId, session: sessionId, command: { type: 'abort' } });
    } catch (error) {
      stopError.textContent = t('conv.stop_failed', { error: error.message });
    }
    stopping = false;
    stopButton.disabled = !isWorking();
  }

  // -- closing

  function askClose() {
    const { machine, session } = meta();
    const name = session?.title?.trim() || basename(session?.cwd) || t('close.this_session');
    const error = h('p', { class: 'err', role: 'alert' });
    const go = h('button', { class: 'btn primary', type: 'button', onclick: async () => {
      go.disabled = true;
      error.textContent = '';
      try {
        await request('api/close', { machine: machineId, session: sessionId });
        sheet.close();
        location.hash = '#/';
      } catch (err) {
        error.textContent = err.message;
        go.disabled = false;
      }
    } }, t('close.button'));
    const sheet = openSheet(t('close.title'), [
      h('p', { class: 'msg' }, t('close.body', { name, machine: machine?.name || t('close.its_machine') })),
      h('div', { class: 'acts' }, h('button', { class: 'btn sec', type: 'button', onclick: () => sheet.close() }, t('common.cancel')), go),
      error,
    ]);
  }

  // -- images

  async function addImages(files) {
    sendError.textContent = '';
    for (const file of files) {
      try {
        images.push(await readImage(file));
      } catch (error) {
        sendError.textContent = error.message;
      }
    }
    drawThumbs();
  }

  function paste(e) {
    const files = [...(e.clipboardData?.items || [])].filter((x) => x.kind === 'file' && x.type.startsWith('image/')).map((x) => x.getAsFile()).filter(Boolean);
    if (!files.length) return;
    // Text copied with an image (a page, a sheet) still pastes as text.
    if (!e.clipboardData.getData('text/plain')) e.preventDefault();
    addImages(files);
  }

  function drawThumbs() {
    refill(thumbs, images.map((img, i) => h('li', {},
      h('img', { src: img.url, alt: t('image.alt', { n: i + 1 }) }),
      h('button', { class: 'x', type: 'button', 'aria-label': t('image.remove', { n: i + 1 }), onclick: () => {
        images.splice(i, 1);
        drawThumbs();
      } }, icon('x')))));
    thumbs.hidden = !images.length;
  }

  // -- plan

  function drawTodo() {
    panel.classList.toggle('has-todo', Boolean(c.todo?.length));
    // The tool list, while it shows, greys the plan out or lights it up in
    // its place.
    if (toolNav?.isConnected && listedPlan !== Boolean(c.todo?.length)) refill(toolNav, toolEntries());
    if (!c.todo?.length) {
      todoBar.hidden = true;
      return;
    }
    const { done, total, current } = todoProgress(c.todo);
    todoBar.hidden = false;
    // The desktop's task pill: its badge, the count, one bar per task up to
    // six (by state), and the task in hand.
    const bars = h('span', { class: 'bars', 'aria-hidden': 'true' }, c.todo.slice(0, 6).map((x) => h('i', { class: x.status })));
    todoBar.replaceChildren(h('span', { class: 'tb', 'aria-hidden': 'true' }, icon('list')), h('span', { class: 'n' }, `${done}/${total}`), bars, h('span', { class: 't' }, current ? current.title : t('plan.all_done')), icon('chevd', 'go'));
    todoBar.setAttribute('aria-label', current ? t('plan.aria_now', { done, total, task: current.title }) : t('plan.aria', { done, total }));
  }

  function showTodo() {
    const mark = { done: '✓', in_progress: '◐', blocked: '!', dropped: '–', pending: '' };
    toolPanel(t('tools.plan'), h('ol', { class: 'plan' }, (c.todo || []).map((x) => h('li', { class: x.status },
      h('span', { class: 'ck' }, mark[x.status] || ''),
      h('span', { class: 'pt' }, x.title, x.note ? h('span', { class: 'pn' }, x.note) : null),
      h('span', { class: 'ps' }, TODO_STATES[x.status]?.() ?? x.status.replace('_', ' '))))));
  }

  // -- the composer bar

  // A chip of the composer: `lead` before its text (an icon's name, or nodes).
  function chip(lead, text, label, onclick, tone = '') {
    return h('button', { class: `chip-btn ${tone}`.trim(), type: 'button', 'aria-label': label, onclick }, typeof lead === 'string' ? icon(lead) : lead, h('span', {}, text));
  }

  function drawBar() {
    const model = currentModel(bar.model, c.state);
    const thinking = bar.thinking ?? c.state?.thinkingLevel;
    const items = [];
    // As the desktop: the provider's dot and the model's name, the effort,
    // the context ring with its percentage, and the output tokens.
    if (model) {
      items.push(h('button', { class: 'chip-btn model', type: 'button', 'aria-label': t('bar.model', { model: model.name || model.id }), onclick: showModels },
        h('span', { class: 'dot', 'aria-hidden': 'true' }), h('span', {}, model.name || model.id), icon('chevd')));
    }
    if (thinking) items.push(chip(null, thinking, t('bar.effort', { level: thinking }), showLevels));
    const used = Math.min(100, Math.max(0, Number(bar.percent) || 0));
    // The chip warns by the ring's rule: from 70 %, danger from 90.
    const tone = contextTone(bar.percent);
    const ring = h('span', { class: `ring ${tone}`.trim(), style: `--p: ${used}`, 'aria-hidden': 'true' });
    items.push(chip(ring, percentText(bar.percent), t('bar.context', { percent: percentText(bar.percent) }), openTool('session'), tone === 'ok' ? '' : tone));
    // The model, the effort and the context stay in sight together: on a
    // short row the model's name yields (app.css), the rest scrolls.
    items.push(h('span', { class: 'cprim' }, items.splice(0)));
    const out = tokenCount(bar.stats?.tokens?.output);
    if (out) items.push(h('span', { class: 'usage' }, t('bar.out', { tokens: out })));
    {
      items.push(chip('profile', bar.profile || t('bar.profile'), t('tools.profiles'), openTool('profiles')));
      const running = (bar.agents || []).filter(isLiveAgent).length;
      items.push(chip('agents', bar.agents ? `${running || bar.agents.length}` : '…', bar.agents ? t('bar.agents', { count: bar.agents.length }) : t('bar.agents_loading'), openTool('agents'), running ? 'live' : ''));
      const jobsRunning = (bar.jobs || []).filter(isLiveJob).length;
      items.push(chip('jobs', bar.jobs ? `${jobsRunning || bar.jobs.length}` : '…', bar.jobs ? t('bar.jobs', { count: bar.jobs.length }) : t('bar.jobs_loading'), openTool('jobs'), jobsRunning ? 'live' : ''));
      const files = bar.changes?.files || [];
      const added = files.reduce((a, f) => a + (Number(f.added) || 0), 0);
      const deleted = files.reduce((a, f) => a + (Number(f.deleted) || 0), 0);
      items.push(chip('diff', bar.changes ? (files.length ? `${files.length} · +${added} −${deleted}` : '0') : '…', t('bar.changes', { n: files.length }), openTool('changes')));
    }
    const buttons = () => [...chips.children].flatMap((e) => (e.classList.contains('cprim') ? [...e.children] : [e]));
    const focused = document.activeElement?.closest?.('.cbar') ? buttons().indexOf(document.activeElement) : -1;
    chips.replaceChildren(...items);
    if (focused >= 0) buttons()[focused]?.focus();
    if (!fadeFrame) fadeFrame = requestAnimationFrame(() => { fadeFrame = 0; drawFade(); });
    drawWork();
  }

  // The chips' row fades at an edge past which more chips lie (app.css), so
  // a chip cut there reads as going on: read as the row scrolls, once it is
  // resized (`resized`) and once its chips are drawn anew and laid out (the
  // next frame). No fade where they all fit (a mouse's row wraps them), nor
  // at the row's end: a screen finer than a CSS pixel stops a part of one
  // short of it.
  let fadeFrame = 0;
  function drawFade() {
    const left = chips.scrollLeft;
    chips.classList.toggle('fade-l', left > 1);
    chips.classList.toggle('fade-r', chips.scrollWidth - chips.clientWidth - left > 1);
  }
  chips.addEventListener('scroll', drawFade, { passive: true });

  // What runs on its own, counted: on the working line while it shows, its
  // icons and counts; else on its own line, in words. Nothing once none
  // runs, nor once the session ended.
  function drawWork() {
    const { agents, jobs } = c.work;
    const parts = [];
    if (agents) parts.push(['agents', agents, t('work.agents', { n: agents })]);
    if (jobs) parts.push(['jobs', jobs, t('work.jobs', { n: jobs })]);
    const shown = parts.length > 0 && !c.ended && !c.gone;
    const beside = !thinking.hidden;
    workButton.hidden = !shown;
    workLine.hidden = beside || !shown;
    const home = beside ? workSlot : workLine;
    if (!home.contains(workButton)) home.append(workButton);
    workButton.setAttribute('aria-label', parts.map((part) => part[2]).join(' · '));
    refill(workButton, parts.map(([name, n, words], i) => [i && !beside ? ' · ' : null, h('span', { class: 'wk' }, icon(name), beside ? count(n) : words)]));
  }

  // A list of subagents or of background processes, as read or as the feed
  // pushed it: the chips show it, and what of it runs is counted.
  function useAgents(agents) {
    bar.agents = agents;
    c.work.agents = agents.filter(isLiveAgent).length;
  }
  function useJobs(jobs) {
    bar.jobs = jobs;
    c.work.jobs = jobs.filter(isLiveJob).length;
  }

  async function refreshAgent() {
    try {
      const st = (await command({ type: 'get_state' }))?.data;
      if (st) {
        bar.model = st.model || bar.model;
        bar.thinking = st.thinkingLevel || bar.thinking;
      }
    } catch { /* the snapshot's state stands */ }
    try {
      const stats = (await command({ type: 'get_session_stats' }))?.data;
      bar.stats = stats || null;
      bar.percent = stats?.contextUsage?.percent ?? bar.percent;
    } catch { /* no stats */ }
    // The header names the model too. Not once the screen is left: it would
    // give the page this session's title back.
    if (title.isConnected) drawChrome();
  }

  // A read that fails keeps what was last read: the chip stays, and its
  // sheet says why when opened.
  // A refresh asked for while one runs is not lost: one more pass follows it,
  // so the last pass starts after what changed meanwhile (an applied profile).
  // The reads of a pass go out together and the bar is drawn as each lands,
  // so a slow one (the review mode can take seconds) holds back no other.
  let desktopBusy = false;
  let desktopAgain = false;
  async function refreshDesktop() {
    if (desktopBusy) desktopAgain = true;
    if (desktopBusy || c.ended || c.gone) return;
    desktopBusy = true;
    const read = (method, params) => ask(method, params).catch(() => undefined);
    const land = (answer, use) => answer.then((value) => {
      if (value !== undefined) use(value);
      drawBar();
    });
    const profiles = read('get_config', { store: 'profiles' });
    const binding = read('get_profile_binding');
    await Promise.all([
      land(read('list_subagents'), (agents) => useAgents(Array.isArray(agents?.agents) ? agents.agents : [])),
      land(read('list_jobs'), (jobs) => useJobs(Array.isArray(jobs?.jobs) ? jobs.jobs : [])),
      land(read('get_changes'), (changes) => { bar.changes = changes || { files: [], roots: [] }; }),
      // The binding decides the profile, the profiles' default one standing
      // in; a failed binding read keeps the profile last shown, the default
      // one if none.
      Promise.all([profiles, binding]).then(([list, bound]) => {
        if (list !== undefined) bar.profiles = profileList(list);
        if (bound !== undefined || !bar.profile) bar.profile = boundProfile(bound, bar.profiles);
        if (bound !== undefined) bar.explicit = explicitProfile(bound);
        drawBar();
      }),
      // The modes the session sheet shows. An extension too old for them
      // refuses both, and the sheet shows neither.
      land(read('get_permission_mode'), usePermission),
      land(read('get_review_mode'), useReview),
    ]);
    desktopBusy = false;
    if (desktopAgain) {
      desktopAgain = false;
      refreshDesktop();
    }
  }

  // The modes as read: the names the session sheet shows, and what the phone
  // may change (the mode it offers, this repository's switch).
  function usePermission(answer) {
    bar.permission = permissionMode(answer);
    bar.permissionMode = bar.permission ? answer.mode : null;
  }
  function useReview(answer) {
    bar.review = reviewMode(answer);
    bar.reviewSwitch = reviewSwitch(answer);
  }

  function refreshAll() {
    refreshAgent();
    refreshDesktop();
  }

  // The session feed's phase label, read as the desktop reads it, once each
  // time the conversation loads with its agent at work: the snapshot holds
  // none, and the feed pushes one only when it changes. What the feed said
  // meanwhile wins.
  let feedOffered = true;
  async function readFeed() {
    if (!feedOffered || c.ended || c.gone) return;
    const said = c.feedSaid;
    let label;
    try {
      label = activityOf((await ask('get_snapshot', { sections: ['activity'] }))?.state?.session?.activity)?.label;
    } catch (error) {
      // A host or a Gentle Shell without it: the phase the tools imply stays.
      if (error.status === 403 || error.code === 'unsupported_method') feedOffered = false;
      return;
    }
    if (label == null || said !== c.feedSaid || !c.working) return;
    c.feedPhase = label;
    drawChrome();
  }

  async function showModels() {
    const sheet = openSheet(t('tools.model'), h('p', { class: 'loading' }, icon('spin', 'spin'), t('models.loading')));
    try {
      const models = (await command({ type: 'get_available_models' }))?.data?.models || [];
      const current = bar.model || c.state?.model;
      const providers = [...new Set(models.map((m) => m.provider))];
      refill(sheet.body, providers.map((provider) => [
        h('h3', { class: 'eyebrow' }, provider),
        h('ul', { class: 'opts' }, models.filter((m) => m.provider === provider).map((m) => h('li', {}, h('button', {
          class: `opt compact${current?.id === m.id && current?.provider === m.provider ? ' on' : ''}`, type: 'button',
          onclick: async (e) => {
            e.currentTarget.disabled = true;
            try {
              await command({ type: 'set_model', provider: m.provider, modelId: m.id });
              bar.model = m;
              sheet.close();
              refreshAgent();
            } catch (error) {
              refill(sheet.body, h('p', { class: 'err' }, error.message));
            }
          },
        }, h('span', { class: 'ol' }, h('b', {}, m.name || m.id), h('span', { class: 'd' }, [m.contextWindow ? t('models.context', { k: Math.round(m.contextWindow / 1000) }) : '', m.reasoning ? t('models.reasoning') : '', Array.isArray(m.input) && m.input.includes('image') ? t('models.images') : ''].filter(Boolean).join(' · '))),
        current?.id === m.id && current?.provider === m.provider ? icon('check', 'go') : null)))),
      ]));
    } catch (error) {
      refill(sheet.body, h('p', { class: 'err' }, error.message));
    }
  }

  async function showLevels() {
    let levels = bar.levels;
    if (!levels) {
      try {
        levels = (await command({ type: 'get_available_thinking_levels' }))?.data?.levels;
      } catch { /* the defaults */ }
      levels = Array.isArray(levels) && levels.length ? levels : ['off', 'minimal', 'low', 'medium', 'high'];
      bar.levels = levels;
    }
    const current = bar.thinking ?? c.state?.thinkingLevel;
    const sheet = openSheet(t('tools.effort'), h('ul', { class: 'opts' }, levels.map((level) => h('li', {}, h('button', {
      class: `opt compact${level === current ? ' on' : ''}`, type: 'button',
      onclick: async () => {
        try {
          await command({ type: 'set_thinking_level', level });
          bar.thinking = level;
          sheet.close();
          drawBar();
        } catch (error) {
          sheet.body.append(h('p', { class: 'err' }, error.message));
        }
      },
    }, h('span', { class: 'ol' }, h('b', {}, level)), level === current ? icon('check', 'go') : null)))));
  }

  async function showStats() {
    await refreshAgent();
    const st = bar.stats || {};
    const tokens = st.tokens || {};
    const usage = st.contextUsage || {};
    const row = (k, v) => (v === '' || v == null ? null : h('div', { class: 'kv' }, h('span', {}, k), h('b', {}, v)));
    const kvs = h('div', { class: 'kvs' });
    const drawRows = () => refill(kvs, [
      row(t('stats.context'), usage.tokens != null ? t('stats.context_of', { used: count(usage.tokens), window: count(usage.contextWindow), percent: percentText(usage.percent) }) : percentText(usage.percent)),
      row(t('stats.input'), count(tokens.input)), row(t('stats.output'), count(tokens.output)),
      row(t('stats.cache_read'), count(tokens.cacheRead)), row(t('stats.cache_write'), count(tokens.cacheWrite)),
      row(t('stats.cost'), money(st.cost)),
      row(t('stats.messages'), st.totalMessages != null ? count(st.totalMessages) : ''),
      row(t('stats.tool_calls'), st.toolCalls != null ? count(st.toolCalls) : ''),
      row(t('stats.permission'), bar.permission), row(t('stats.review'), bar.review),
    ]);
    drawRows();
    const modes = h('div', { class: 'modes' });
    const sheet = toolPanel(t('tools.session'), [
      h('div', { class: 'meter', role: 'meter', 'aria-valuenow': String(Math.round(usage.percent || 0)), 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-label': t('stats.context_used') },
        h('span', { style: `width:${Math.min(100, usage.percent || 0)}%` })),
      kvs,
      modes,
      h('button', { class: 'btn sec', type: 'button', onclick: async (e) => {
        e.currentTarget.disabled = true;
        e.currentTarget.textContent = t('stats.compacting');
        try {
          await command({ type: 'compact' });
          sheet.close();
          refreshAgent();
        } catch (error) {
          sheet.body.append(h('p', { class: 'err' }, error.message));
        }
      } }, t('stats.compact')),
    ]);
    sessionModes(modes, drawRows);
  }

  // What the phone may change of this session (S13): its permission mode,
  // this repository's review switch, the background-subagents policy and the
  // profile chosen for this session alone; the computer's defaults stay there.
  // YOLO and Super YOLO ask here first; a write the extension wants confirmed
  // shows its confirmation and is resent with its token once approved. A
  // write that fails says why and keeps what was shown.
  function sessionModes(region, drawRows) {
    let background = null;
    let pending = null; // { title, message, label, run }: a confirmation open
    let busy = false;
    let error = '';
    const reread = (method, use) => ask(method).then(use, () => { /* keeps what was shown */ });
    // `tokenKey` names the param the confirmation's token is resent in; a
    // method without one is never asked to confirm.
    const write = async (method, params, after, tokenKey = null) => {
      busy = true;
      error = '';
      pending = null;
      draw();
      try {
        const answer = await ask(method, params);
        const asked = tokenKey ? confirmationOf(answer) : null;
        if (asked) {
          pending = {
            title: asked.title || t('modes.confirm_title'), message: asked.message, label: t('modes.confirm'),
            run: () => write(method, { ...params, [tokenKey]: asked.token }, after, tokenKey),
          };
        } else {
          await after();
          drawBar();
        }
      } catch (failure) {
        error = failure.message;
      }
      busy = false;
      draw();
    };
    const toggle = (on, onclick) => h('button', { class: 'btn sec', type: 'button', disabled: busy, onclick }, on ? t('modes.turn_off') : t('modes.turn_on'));
    function draw() {
      drawRows();
      const failed = error ? h('p', { class: 'err', role: 'alert' }, error) : null;
      if (pending) {
        const { run } = pending;
        refill(region, [failed, h('div', { class: 'confirm' },
          h('p', { class: 'msg' }, h('b', {}, pending.title), pending.message ? [h('br', {}), h('span', {}, pending.message)] : null),
          h('div', { class: 'acts' },
            h('button', { class: 'btn sec', type: 'button', onclick: () => { pending = null; draw(); } }, t('common.cancel')),
            h('button', { class: 'btn primary', type: 'button', onclick: run }, pending.label)))]);
        return;
      }
      const parts = [];
      if (bar.permissionMode) {
        parts.push(h('h3', { class: 'eyebrow' }, t('stats.permission')), h('ul', { class: 'opts' }, permissionChoices().map((choice) => {
          const on = choice.mode === bar.permissionMode;
          const run = () => write('set_permission_mode', { mode: choice.mode }, () => reread('get_permission_mode', usePermission));
          return h('li', {}, h('button', {
            class: `opt compact${on ? ' on' : ''}`, type: 'button', disabled: busy, 'aria-pressed': String(on),
            onclick: () => {
              if (on) return;
              if (!choice.risky) return run();
              pending = { title: choice.name, message: t('modes.risky', { name: choice.name }), label: t('modes.switch'), run };
              draw();
            },
          }, h('span', { class: 'ol' }, h('b', {}, choice.name), h('span', { class: 'd' }, choice.detail)), on ? icon('check', 'go') : null));
        })));
      }
      const review = bar.reviewSwitch;
      if (review) {
        const button = toggle(review.on, () => write('set_review_mode', { enabled: !review.on, scope: 'clone' }, () => reread('get_review_mode', useReview), 'confirmationToken'));
        // One Gentle Shell could not read can't be switched.
        if (!review.known) button.disabled = true;
        parts.push(h('h3', { class: 'eyebrow' }, t('modes.review')), h('p', { class: 'hint' }, review.summary), button);
      }
      if (background) {
        parts.push(h('h3', { class: 'eyebrow' }, t('modes.background')), h('p', { class: 'hint' }, background.text),
          toggle(background.on, () => write('set_background_subagents', { policy: background.on ? 'off' : 'on' }, () => reread('get_background_subagents', (answer) => { background = backgroundPolicy(answer); }), 'confirmationToken')));
      }
      if (bar.explicit) {
        parts.push(h('h3', { class: 'eyebrow' }, t('tools.profiles')), h('p', { class: 'hint' }, t('modes.profile', { name: bar.explicit })),
          h('button', { class: 'btn sec', type: 'button', disabled: busy, onclick: () => write('clear_profile_binding', undefined, () => reread('get_profile_binding', (bound) => {
            bar.explicit = explicitProfile(bound);
            bar.profile = boundProfile(bound, bar.profiles);
          })) }, t('modes.profile_clear')));
      }
      if (busy) parts.push(h('p', { class: 'loading', role: 'status' }, icon('spin', 'spin'), t('modes.saving')));
      refill(region, parts.length ? [h('h3', { class: 'eyebrow' }, t('modes.title')), failed, ...parts] : failed);
    }
    draw();
    // The policy is read when the sheet opens; a Gentle Shell too old to
    // answer leaves its section out.
    reread('get_background_subagents', (answer) => {
      background = backgroundPolicy(answer);
      draw();
    });
  }

  async function showProfiles() {
    const of = profilesOf(meta().machine);
    const sheet = toolPanel(of.title, h('p', { class: 'loading' }, icon('spin', 'spin'), of.loading));
    const failed = (error) => h('p', { class: 'err' }, of.failed(error.message));
    try {
      const list = profileList(await ask('get_config', { store: 'profiles' }));
      bar.profiles = list;
      const apply = async (name, confirmation) => {
        const result = await ask('apply_profile', confirmation ? { profile: name, mode: 'session', confirmation } : { profile: name, mode: 'session' });
        const confirm = result?.status === 'confirmation_required' ? result.confirmation : null;
        if (confirm?.token && !confirmation) {
          refill(sheet.body, [
            h('p', { class: 'msg' }, h('b', {}, confirm.title || t('profiles.confirm')), h('br', {}), confirm.message || ''),
            h('div', { class: 'acts' },
              h('button', { class: 'btn sec', type: 'button', onclick: () => sheet.close() }, t('common.cancel')),
              h('button', { class: 'btn primary', type: 'button', onclick: () => apply(name, confirm.token).catch((error) => sheet.body.append(failed(error))) }, t('profiles.apply'))),
          ]);
          return;
        }
        // `applied` or `not_applied`, with the notes that say why.
        const applied = result?.status !== 'not_applied';
        if (applied) bar.profile = name;
        const notes = result?.notes || [];
        refill(sheet.body, [
          h('p', { class: 'msg' }, applied ? of.using(name) : t('profiles.not_applied', { name })),
          notes.map((n) => h('p', { class: `line ${n.level === 'warning' ? 'warn' : ''}` }, n.text)),
        ]);
        refreshAgent();
        refreshDesktop();
        drawBar();
      };
      refill(sheet.body, list.names.length
        ? h('ul', { class: 'opts' }, list.names.map((name) => h('li', {}, h('button', {
          class: `opt compact${name === bar.profile ? ' on' : ''}`, type: 'button',
          onclick: () => apply(name).catch((error) => sheet.body.append(failed(error))),
        }, h('span', { class: 'ol' }, h('b', {}, name), h('span', { class: 'd' }, list.summary(name))), name === bar.profile ? icon('check', 'go') : null))))
        : h('p', { class: 'hint' }, of.empty));
    } catch (error) {
      refill(sheet.body, failed(error));
    }
  }

  async function showAgents() {
    const sheet = toolPanel(t('tools.agents'), h('p', { class: 'loading' }, icon('spin', 'spin'), t('common.loading')));
    // The agents defined for the session, read each time the sheet opens. A
    // Gentle Shell too old to answer leaves the section out.
    const defined = h('div', { class: 'defs' });
    const definedHead = () => h('h3', { class: 'eyebrow' }, t('agents.defined'));
    ask('list_agent_definitions').then((answer) => {
      const list = agentDefinitions(answer);
      refill(defined, [definedHead(), !list ? h('p', { class: 'err' }, t('agents.defined_unreadable'))
        : list.length ? h('ul', { class: 'runs' }, list.map((d) => h('li', {},
          h('b', {}, d.name),
          d.description ? h('p', { class: 'd' }, d.description) : null,
          d.meta ? h('p', { class: 'meta' }, d.meta) : null)))
          : h('p', { class: 'hint' }, t('agents.defined_none'))]);
    }, (error) => {
      if (error.code !== 'unsupported_method') refill(defined, [definedHead(), h('p', { class: 'err' }, error.message)]);
    });
    const draw = async () => {
      try {
        const agents = (await ask('list_subagents'))?.agents || [];
        useAgents(agents);
        drawBar();
        refill(sheet.body, [agents.length ? h('ul', { class: 'runs' }, agents.map((a) => {
          const live = isLiveAgent(a);
          // Its thread, read each time it is opened; a read that fails keeps
          // the thread last drawn under the error.
          const thread = h('div', { class: 'tool-detail', id: `thread-${a.id}`, hidden: true });
          let drawn = null;
          const threadButton = h('button', { class: 'btn sec small', type: 'button', 'aria-expanded': 'false', 'aria-controls': `thread-${a.id}`, onclick: async () => {
            thread.hidden = !thread.hidden;
            threadButton.setAttribute('aria-expanded', String(!thread.hidden));
            if (thread.hidden) return;
            if (!drawn) refill(thread, h('p', { class: 'loading' }, icon('spin', 'spin'), t('agents.thread_loading')));
            try {
              const shown = subagentThread(await ask('get_subagent_thread', { id: a.id }));
              if (!shown) throw new Error(t('agents.thread_unreadable'));
              const expanded = new Set();
              drawn = [
                shown.earlier ? h('p', { class: 'line' }, shown.earlier) : null,
                shown.items.length ? shown.items.map((item) => renderItem(item, expanded)) : h('p', { class: 'hint' }, t('agents.thread_empty')),
              ];
              refill(thread, drawn);
            } catch (error) {
              // A Gentle Shell too old for threads: the sheet as it was.
              if (error.code === 'unsupported_method') {
                threadsOffered = false;
                draw();
                return;
              }
              refill(thread, [h('p', { class: 'err' }, error.message), drawn]);
            }
          } }, t('agents.thread'));
          return h('li', { class: live ? 'live' : '' },
            h('div', { class: 'rh' }, h('b', {}, a.agent || a.id), h('span', { class: `st ${live ? 'wait' : a.status === 'failed' ? 'off' : 'on'}` }, agentState(a.status))),
            h('p', { class: 'd' }, [a.lastStep?.label || a.lastStep?.text || a.label, a.activeTool ? t('agents.running_tool', { tool: a.activeTool }) : ''].filter(Boolean).join(' · ')),
            h('p', { class: 'meta' }, [a.model, a.thinking, a.turns != null ? t('count.turns', { n: a.turns }) : '', a.toolCalls != null ? t('count.tools', { n: a.toolCalls }) : '', money(a.usage?.cost)].filter(Boolean).join(' · ')),
            // Cancel and Thread side by side, the thread under them.
            live || threadsOffered ? h('div', { class: 'acts' },
              live ? h('button', { class: 'btn sec small', type: 'button', onclick: async (e) => {
                e.currentTarget.disabled = true;
                try {
                  await ask('cancel_subagent', { id: a.id });
                } catch (error) {
                  sheet.body.append(h('p', { class: 'err' }, error.message));
                }
                draw();
              } }, t('common.cancel')) : null,
              threadsOffered ? threadButton : null) : null,
            threadsOffered ? thread : null);
        })) : h('p', { class: 'hint' }, t('agents.none')), defined]);
      } catch (error) {
        refill(sheet.body, h('p', { class: 'err' }, error.message));
      }
    };
    draw();
  }

  async function showJobs() {
    const sheet = toolPanel(t('tools.jobs'), h('p', { class: 'loading' }, icon('spin', 'spin'), t('common.loading')));
    const draw = async () => {
      try {
        const jobs = (await ask('list_jobs'))?.jobs || [];
        useJobs(jobs);
        drawBar();
        refill(sheet.body, jobs.length ? h('ul', { class: 'runs' }, jobs.map((j) => {
          const live = isLiveJob(j);
          const out = h('div', { class: 'tool-detail', hidden: true });
          return h('li', { class: live ? 'live' : '' },
            h('div', { class: 'rh' }, h('b', {}, j.label || j.id), h('span', { class: `st ${live ? 'wait' : j.exitCode && j.exitCode !== 0 ? 'off' : 'on'}` }, j.exitCode != null && !live ? `${j.status} · ${typeof j.exitCode === 'object' ? JSON.stringify(j.exitCode) : j.exitCode}` : j.status)),
            h('p', { class: 'meta' }, [validTime(j.startedAt) ? t('jobs.started', { when: since(j.startedAt) }) : '', validTime(j.endedAt) ? t('jobs.ended', { when: since(j.endedAt) }) : ''].filter(Boolean).join(' · ')),
            h('div', { class: 'acts' },
              h('button', { class: 'btn sec small', type: 'button', onclick: async () => {
                out.hidden = !out.hidden;
                if (out.hidden) return;
                out.replaceChildren(h('p', { class: 'loading' }, icon('spin', 'spin'), t('jobs.output_loading')));
                try {
                  const data = await ask('get_job_output', { id: j.id });
                  out.replaceChildren(h('pre', {}, String(data?.output ?? data?.text ?? '').split('\n').slice(-OUTPUT_LINES).join('\n') || t('jobs.no_output')));
                } catch (error) {
                  out.replaceChildren(h('p', { class: 'err' }, error.message));
                }
              } }, t('output.label')),
              live ? h('button', { class: 'btn sec small', type: 'button', onclick: async (e) => {
                e.currentTarget.disabled = true;
                try {
                  await ask('cancel_job', { id: j.id });
                } catch (error) {
                  sheet.body.append(h('p', { class: 'err' }, error.message));
                }
                draw();
              } }, t('conv.stop')) : null),
            out);
        })) : h('p', { class: 'hint' }, t('jobs.none')));
      } catch (error) {
        refill(sheet.body, h('p', { class: 'err' }, error.message));
      }
    };
    draw();
  }

  async function showChanges() {
    const sheet = toolPanel(t('tools.changes'), h('p', { class: 'loading' }, icon('spin', 'spin'), t('changes.loading')));
    try {
      const changes = (await ask('get_changes')) || { roots: [], files: [] };
      bar.changes = changes;
      drawBar();
      const roots = new Map((changes.roots || []).map((r) => [r.id, r.label]));
      const files = changes.files || [];
      if (!files.length) {
        refill(sheet.body, h('p', { class: 'hint' }, t('changes.none')));
        return;
      }
      refill(sheet.body, [
        [...new Set(files.map((f) => f.root))].map((root) => [
          roots.size > 1 ? h('h3', { class: 'eyebrow' }, roots.get(root) || root) : null,
          h('ul', { class: 'changes' }, files.filter((f) => f.root === root).map((f) => {
            const diff = h('div', { class: 'tool-detail', hidden: true });
            const button = h('button', { class: 'tool-line', type: 'button', 'aria-expanded': 'false', onclick: async () => {
              const open = diff.hidden;
              diff.hidden = !open;
              button.setAttribute('aria-expanded', String(open));
              if (!open || diff.childNodes.length) return;
              diff.append(h('p', { class: 'loading' }, icon('spin', 'spin'), t('changes.diff_loading')));
              try {
                const data = await ask('get_change_diff', { root: f.root, path: f.path });
                diff.replaceChildren(...diffNodes(data));
              } catch (error) {
                diff.replaceChildren(h('p', { class: 'err' }, error.message));
              }
            } },
            h('span', { class: `cst ${f.status}` }, (f.status || 'modified')[0].toUpperCase()),
            h('span', { class: 'name' }, basename(f.path)),
            h('span', { class: 'arg' }, f.path.includes('/') ? f.path.slice(0, f.path.lastIndexOf('/')) : ''),
            h('span', { class: 'res' }, h('span', { class: 'ok' }, `+${f.added || 0}`), ' ', h('span', { class: 'bad' }, `−${f.deleted || 0}`)),
            icon('chev', 'tw'));
            return h('li', { class: 'tool' }, button, diff);
          })),
        ]),
        changes.truncated ? h('p', { class: 'line' }, t('changes.first', { n: files.length })) : null,
      ]);
    } catch (error) {
      refill(sheet.body, h('p', { class: 'err' }, error.message));
    }
  }

  // -- history

  // Whether the History tool is offered: null until the session's extension
  // answers `list_sessions` (asked when the tool list opens), true once it
  // did, false once it refused it as a method it doesn't offer.
  let historyOffered = null;
  let historyAsked = false;
  function askHistory() {
    if (historyOffered !== null || historyAsked) return;
    historyAsked = true;
    ask('list_sessions', { scope: 'project', limit: 1 }).then((answer) => {
      historyOffered = Boolean(historyPage(null, answer));
    }, (error) => {
      if (error.code === 'unsupported_method') historyOffered = false;
    }).then(() => {
      historyAsked = false;
      if (historyOffered && toolNav?.isConnected) refill(toolNav, toolEntries());
    });
  }

  // The conversations of the session's project, newest first, a page at a
  // time. One tapped asks first: resuming it replaces the conversation in this
  // session, which the computer may be showing too. Once the session took
  // another, it is read anew from a fresh snapshot, as after a reconnect.
  // A read that fails keeps the rows shown.
  function showHistory() {
    const sheet = toolPanel(t('tools.history'), h('p', { class: 'loading', role: 'status' }, icon('spin', 'spin'), t('history.loading')));
    let shown = null; // { rows, cursor }
    let asking = null; // the id whose confirmation is open
    let more = false; // a next page on its way
    let note = '';
    let error = '';
    const rowButtons = new Map();
    const draw = () => {
      const busy = c.switching;
      rowButtons.clear();
      const confirm = (row) => h('div', { class: 'confirm' },
        h('p', { class: 'msg' }, t('history.confirm', { title: row.title })),
        h('div', { class: 'acts' },
          h('button', { class: 'btn sec', type: 'button', disabled: busy, onclick: () => {
            asking = null;
            draw();
            rowButtons.get(row.id)?.focus();
          } }, t('common.cancel')),
          h('button', { class: 'btn primary', type: 'button', disabled: busy, onclick: () => resume(row) }, busy ? t('history.resuming') : t('history.resume'))));
      refill(sheet.body, [
        note ? h('p', { class: 'note', role: 'status' }, note) : null,
        error ? h('p', { class: 'err', role: 'alert' }, error) : null,
        shown.rows.length ? h('ul', { class: 'opts hist', 'aria-label': t('tools.history') }, shown.rows.map((row) => {
          const button = h('button', {
            class: `opt compact${row.current ? ' on' : ''}`, type: 'button', 'data-key': `h-${row.id}`,
            'aria-current': row.current ? 'true' : null, 'aria-expanded': row.current ? null : String(asking === row.id),
            disabled: busy || row.current,
            onclick: () => {
              if (c.switching) return;
              asking = row.id;
              note = '';
              error = '';
              draw();
            },
          }, h('span', { class: 'ol' }, h('b', {}, row.title), h('span', {}, [row.current ? t('history.current') : '', row.when, row.count].filter(Boolean).join(' · '))),
          row.current ? icon('check', 'go') : null);
          rowButtons.set(row.id, button);
          return h('li', {}, button, asking === row.id ? confirm(row) : null);
        })) : h('p', { class: 'hint' }, t('history.none')),
        shown.cursor ? h('button', { class: 'btn sec', type: 'button', disabled: busy || more, onclick: () => read(true) }, more ? t('common.loading') : t('history.more')) : null,
      ]);
    };
    const read = async (next) => {
      more = next;
      if (next) draw();
      try {
        const page = historyPage(shown, await ask('list_sessions', next ? { scope: 'project', cursor: shown.cursor } : { scope: 'project' }), next);
        if (!page) throw new Error(t('history.unreadable'));
        shown = page;
        error = '';
      } catch (err) {
        // A Gentle Shell too old for it: back to a list without it.
        if (err.code === 'unsupported_method') {
          historyOffered = false;
          if (drawers.at().tool === 'history') drawers.back();
          return;
        }
        if (!shown) {
          refill(sheet.body, h('p', { class: 'err', role: 'alert' }, err.message));
          return;
        }
        error = err.message;
      }
      more = false;
      draw();
    };
    const resume = async (row) => {
      if (c.switching) return;
      c.switching = true;
      note = '';
      error = '';
      draw();
      drawChrome();
      try {
        const result = await ask('switch_session', { id: row.id });
        if (result?.changed === true) {
          c.switching = false;
          live.reopen(sessionUrl(false));
          if (drawers.at().tool === 'history') drawers.close();
          if (title.isConnected) drawChrome();
          return;
        }
        note = result?.cancelled ? t('history.cancelled') : t('history.unchanged');
      } catch (err) {
        error = err.message;
      }
      c.switching = false;
      asking = null;
      draw();
      if (title.isConnected) drawChrome();
    };
    read(false);
  }

  // -- files

  // A folder of the session's folder at a time (no further up than it), as
  // its machine's server lists it, for the Files panel and the @ mention:
  // `listing()` is where it is with Up, why a read failed and the rows,
  // keyed by `key`; a folder tapped is listed, a file tapped goes to
  // `onFile` with its path in the session's folder (`/` between names).
  // While a read is on its way the rows wait, a read that fails says why and
  // keeps what was shown, and one that answers once `shown()` no longer
  // holds draws nothing; `draw()` shows the rest. `attempt` runs another
  // read the same way.
  function folderBrowser(root, { key, shown, draw, onFile }) {
    const b = {
      at: [], // the folder listed, as its names below the session's
      rows: null, // fileEntries' answer for it
      reading: false,
      error: '',
      folderName: () => b.at.at(-1) ?? basename(root),
      listing: () => [
        h('div', { class: 'where-row' },
          h('span', { class: 'path' }, [basename(root), ...b.at].join('/')),
          h('button', { class: 'btn sec small', type: 'button', disabled: !b.at.length || b.reading, 'data-key': `${key}-up`, onclick: () => b.list(b.at.slice(0, -1)) }, icon('up'), t('open.up'))),
        b.error ? h('p', { class: 'err', role: 'alert' }, b.error) : null,
        !b.rows && b.error ? h('button', { class: 'btn sec small', type: 'button', disabled: b.reading, 'data-key': `${key}-retry`, onclick: () => b.list(b.at) }, t('common.try_again')) : null,
        b.rows && (b.rows.length
          ? h('ul', { class: 'opts', 'aria-label': t('files.in', { name: b.folderName() }) }, b.rows.map((row) => h('li', {}, h('button', {
            class: 'opt compact', type: 'button', disabled: b.reading, 'data-key': `${key}-${row.dir ? 'd' : 'f'}-${row.name}`,
            onclick: () => (row.dir ? b.list([...b.at, row.name]) : onFile([...b.at, row.name].join('/'))),
          }, h('span', { class: 'oi' }, icon(row.dir ? 'folder' : 'doc')), h('span', { class: 'ol' }, h('b', {}, row.name)), row.dir ? icon('chev', 'go') : null))))
          : h('p', { class: 'hint' }, t('files.empty'))),
      ],
      // Read with `ask`, which throws when the answer is not what it wants;
      // `done` then keeps it.
      attempt: async (ask, done) => {
        if (b.reading) return;
        b.reading = true;
        if (b.rows || b.error) draw();
        try {
          const answer = await ask();
          if (!shown()) return;
          done(answer);
          b.error = '';
        } catch (err) {
          if (!shown()) return;
          b.error = err.message;
        }
        b.reading = false;
        draw();
      },
      list: (path) => b.attempt(async () => {
        const listed = fileEntries(await request(`api/browse?machine=${encodeURIComponent(machineId)}&path=${encodeURIComponent(path.reduce(joinPath, root))}`));
        if (!listed) throw new Error(t('files.unreadable_folder'));
        return listed;
      }, (listed) => {
        b.at = path;
        b.rows = listed;
      }),
    };
    return b;
  }

  // The files of the session's folder (`folderBrowser`); a file tapped is
  // read by its path in that folder and shown as text, with Back to the
  // listing. A Markdown file shows formatted, as the agent's messages are,
  // or as its text: the reader's choice holds while the panel is open.
  function showFiles() {
    const sheet = toolPanel(t('tools.files'), h('p', { class: 'loading', role: 'status' }, icon('spin', 'spin'), t('files.loading')));
    const root = meta().session?.cwd;
    if (!root) {
      refill(sheet.body, h('p', { class: 'err', role: 'alert' }, t('files.no_folder')));
      return;
    }
    let open = null; // the file shown: fileView's answer and its path in the folder
    let formatted = true; // how a Markdown file shows
    const draw = () => {
      if (open) {
        const name = basename(open.path);
        const markdownFile = MARKDOWN_FILE.test(name);
        const label = t('files.text', { name });
        refill(sheet.body, [
          h('button', { class: 'btn sec small', type: 'button', 'data-key': 'files-back', onclick: () => { open = null; draw(); } }, icon('back'), t('files.back', { name: browser.folderName() })),
          h('div', { class: 'where-row' }, h('span', { class: 'path', title: open.file.path }, open.path), h('span', { class: 'meta' }, open.file.size)),
          markdownFile ? h('div', { class: 'acts', role: 'group', 'aria-label': t('files.show_as') }, [true, false].map((on) => h('button', {
            class: `btn small ${formatted === on ? 'primary' : 'sec'}`, type: 'button', 'aria-pressed': String(formatted === on),
            'data-key': on ? 'files-formatted' : 'files-text', onclick: () => { formatted = on; draw(); },
          }, on ? t('files.formatted') : t('files.raw')))) : null,
          h('div', { class: 'tool-detail' }, markdownFile && formatted
            ? h('div', { class: 'md', role: 'region', 'aria-label': label }, markdown(open.file.text, { frontMatter: true }))
            : h('pre', { 'aria-label': label }, open.file.text)),
          open.file.truncated ? h('p', { class: 'note' }, t('files.cut', { size: open.file.size })) : null,
        ]);
        return;
      }
      refill(sheet.body, browser.listing());
    };
    const read = (path) => browser.attempt(async () => {
      const file = fileView(await request(`api/file?machine=${encodeURIComponent(machineId)}&session=${encodeURIComponent(sessionId)}&path=${encodeURIComponent(path)}`));
      if (!file) throw new Error(t('files.unreadable_file'));
      return file;
    }, (file) => {
      open = { path, file };
    });
    const browser = folderBrowser(root, { key: 'files', shown: () => sheet.shown(), draw, onFile: read });
    browser.list([]);
  }

  // -- commands and mentions

  // The session's commands (Pi's `get_commands`: extension commands, prompt
  // templates and skills), read once for the screen's life; a read that
  // fails says why where they show, and the next look asks again.
  let commandList = null;
  let commandError = '';
  let commandRead = null;
  function readCommands() {
    if (!commandList && !commandRead) {
      commandError = '';
      commandRead = command({ type: 'get_commands' }).then((answer) => {
        commandList = commandRows(answer?.data);
      }, (error) => {
        commandError = t('commands.unreadable', { error: error.message });
      }).finally(() => {
        commandRead = null;
      });
    }
    return commandRead || Promise.resolve();
  }

  // The commands as rows, each tapped going to `pick` by its name; or what
  // stands for them while they are read or can't be.
  function commandsView(rows, pick) {
    if (rows) {
      return h('ul', { class: 'opts', 'aria-label': t('commands.title') }, rows.map((row) => h('li', {}, h('button', {
        class: 'opt compact', type: 'button', 'data-key': `cmd-${row.name}`, onclick: () => pick(row.name),
      }, h('span', { class: 'ol' }, h('b', {}, row.name), row.description ? h('span', { class: 'd' }, row.description) : null)))));
    }
    return commandError
      ? h('p', { class: 'err', role: 'alert' }, commandError)
      : h('p', { class: 'loading', role: 'status' }, icon('spin', 'spin'), t('commands.loading'));
  }

  // The / button's sheet: the commands, narrowed by its search.
  function showCommands() {
    const search = h('input', { type: 'search', class: 'search', 'aria-label': t('commands.search'), placeholder: t('commands.search'), autocomplete: 'off', oninput: () => draw() });
    const list = h('div', { class: 'cmds' });
    const sheet = openSheet(t('commands.title'), [search, list]);
    const pick = (name) => {
      sheet.close();
      putCommand(name);
    };
    const draw = () => {
      if (!commandList) {
        refill(list, commandsView(null, pick));
        return;
      }
      const rows = matchCommands(commandList, search.value.trim());
      refill(list, rows.length ? commandsView(rows, pick) : h('p', { class: 'hint' }, commandList.length ? t('commands.no_match') : t('commands.none')));
    };
    if (!commandList) readCommands().then(() => { if (sheet.body.isConnected) draw(); });
    draw();
  }

  // What typing `/` first offers over the composer, as the desktop's menu:
  // the commands whose name holds what follows it, until a space ends it.
  // Shown, it is a look: commands not read yet are asked for.
  function drawCommandMenu() {
    const query = /^\/(\S*)$/.exec(input.value)?.[1];
    if (query === undefined) {
      cmdMenu.hidden = true;
      return;
    }
    if (cmdMenu.hidden && !commandList) readCommands().then(() => { if (title.isConnected) drawCommandMenu(); });
    const rows = commandList && matchCommands(commandList, query);
    if (rows && !rows.length) {
      cmdMenu.hidden = true;
      return;
    }
    cmdMenu.hidden = false;
    refill(cmdMenu, commandsView(rows, putCommand));
  }

  // `/name ` at the start of the field, in place of a command being typed
  // there; the rest of the text follows it. Nothing is sent.
  function putCommand(name) {
    const typing = /^\/\S*/.exec(input.value)?.[0] ?? '';
    const head = `/${name} `;
    input.value = head + input.value.slice(typing.length).replace(/^\s+/, '');
    typed();
    input.focus();
    input.setSelectionRange?.(head.length, head.length);
  }

  // The @ button's sheet: the session's folder to browse (`folderBrowser`);
  // a file tapped goes into the text where the cursor was.
  function showMention() {
    const from = input.selectionStart ?? input.value.length;
    const to = input.selectionEnd ?? from;
    const sheet = openSheet(t('mention.title'), h('p', { class: 'loading', role: 'status' }, icon('spin', 'spin'), t('files.loading')));
    const root = meta().session?.cwd;
    if (!root) {
      refill(sheet.body, h('p', { class: 'err', role: 'alert' }, t('files.no_folder')));
      return;
    }
    const browser = folderBrowser(root, {
      key: 'mention',
      shown: () => sheet.body.isConnected,
      draw: () => refill(sheet.body, browser.listing()),
      onFile: (path) => {
        sheet.close();
        mention(path, from, to);
      },
    });
    browser.list([]);
  }

  // `@path` in place of the text from `from` to `to`, as the desktop's `@`
  // menu writes it (path_menu.rs): a reference that opens a word, and a
  // space after it only when it ends the text. Nothing is sent.
  function mention(path, from, to) {
    const before = input.value.slice(0, from);
    const after = input.value.slice(to);
    const ref = `${before && !/\s$/.test(before) ? ' ' : ''}@${path}${after ? '' : ' '}`;
    input.value = before + ref + after;
    typed();
    input.focus();
    input.setSelectionRange?.(before.length + ref.length, before.length + ref.length);
  }

  // -- git

  // The branches or the latest commits of the session's repository, as its
  // machine's server reads them. A view tapped is read anew; while it is on
  // its way the switch waits, and a read that fails says why and keeps what
  // was shown. One that answers after the reader left the panel is dropped.
  function showGit() {
    const sheet = toolPanel(t('tools.git'), h('p', { class: 'loading', role: 'status' }, icon('spin', 'spin'), t('git.loading')));
    let shown = null; // gitView's answer
    let reading = false;
    let error = '';
    const draw = () => {
      const on = shown?.view ?? GIT_VIEWS[0];
      const views = h('div', { class: 'acts', role: 'group', 'aria-label': t('tools.git') }, GIT_VIEWS.map((view) => h('button', {
        class: `btn small ${view === on ? 'primary' : 'sec'}`, type: 'button', 'aria-pressed': String(view === on),
        disabled: reading, 'data-key': `git-${view}`, onclick: () => read(view),
      }, view === 'log' ? t('git.log') : t('git.branches'))));
      const cut = shown?.truncated
        ? h('p', { class: 'note' }, shown.view === 'log' ? t('git.cut_log', { n: shown.rows.length }) : t('git.cut_branches', { n: shown.rows.length }))
        : null;
      refill(sheet.body, [
        views,
        error ? h('p', { class: 'err', role: 'alert' }, error) : null,
        shown ? [
          h('p', { class: 'line' }, shown.branch ? t('git.on_branch', { branch: shown.branch }) : t('git.detached')),
          shown.rows.length ? h('ul', { class: 'runs' }, shown.rows.map((row) => h('li', { class: row.current ? 'live' : '' },
            h('div', { class: 'rh' }, h('b', {}, row.title), row.current ? h('span', { class: 'st on' }, t('git.current')) : null),
            row.line ? h('p', { class: 'meta' }, row.line) : null)))
            : h('p', { class: 'hint' }, shown.view === 'log' ? t('git.no_commits') : t('git.no_branches')),
          cut,
        ] : null,
      ]);
    };
    const read = async (view) => {
      if (reading) return;
      reading = true;
      if (shown || error) draw();
      try {
        const answer = gitView(await request(`api/git?machine=${encodeURIComponent(machineId)}&session=${encodeURIComponent(sessionId)}&view=${view}`));
        if (!sheet.shown()) return;
        if (!answer) throw new Error(t('git.unreadable'));
        shown = answer;
        error = '';
      } catch (err) {
        if (!sheet.shown()) return;
        error = err.message;
      }
      reading = false;
      draw();
    };
    read(GIT_VIEWS[0]);
  }

  // -- the drawers

  // The tools of the tool drawer: each opens there with what its sheet
  // showed; Stats and Settings are screens of their own.
  const TOOLS = {
    changes: { title: () => t('tools.changes'), icon: 'diff', show: showChanges },
    files: { title: () => t('tools.files'), icon: 'folder', show: showFiles },
    git: { title: () => t('tools.git'), icon: 'code', show: showGit },
    agents: { title: () => t('tools.agents'), icon: 'agents', show: showAgents },
    jobs: { title: () => t('tools.jobs'), icon: 'jobs', show: showJobs },
    plan: { title: () => t('tools.plan'), icon: 'list', show: showTodo },
    session: { title: () => t('tools.session'), icon: 'gauge', show: showStats },
    history: { title: () => t('tools.history'), icon: 'history', show: showHistory },
    stats: { title: () => t('screen.stats'), icon: 'chart', href: '#/stats' },
    profiles: { title: () => profilesOf(meta().machine).title, icon: 'profile', show: showProfiles },
    settings: { title: () => t('screen.settings'), icon: 'gear', href: '#/settings' },
  };
  let toolBody = null; // where the tool open in the drawer draws
  let toolNav = null; // the drawer's list of tools, while it shows
  let listedPlan = false; // whether that list offers the plan

  // A tool's content in the tool drawer, as its sheet had it: its body,
  // `close`, which closes the drawer, and `shown`, whether the drawer still
  // shows it (each opening draws a new body; closed, the drawer keeps the
  // last). A tool the drawer no longer shows (the reader went back
  // meanwhile) draws nowhere.
  function toolPanel(title, content) {
    const body = toolBody && TOOLS[drawers.at().tool]?.title() === title ? toolBody : h('div', {});
    body.replaceChildren();
    append(body, content);
    return { body, close: () => { if (body.isConnected) drawers.close(); }, shown: () => body === toolBody && drawers.at().side === 'right' };
  }

  // The tool drawer's list, each entry keyed so a redraw keeps the focus;
  // the plan waits for one, the history for the extension to offer it.
  function toolEntries() {
    listedPlan = Boolean(c.todo?.length);
    const waiting = { plan: !listedPlan, history: historyOffered !== true };
    return drawerTools().map((id) => {
      const entry = TOOLS[id];
      return entry.href
        ? h('a', { class: 'dtool', href: entry.href, 'data-key': `tool-${id}`, onclick: (e) => { e.preventDefault(); navigate(entry.href); } }, icon(entry.icon), entry.title())
        : h('button', { class: 'dtool', type: 'button', 'data-key': `tool-${id}`, disabled: waiting[id], onclick: () => drawers.tool(id) }, icon(entry.icon), entry.title());
    });
  }

  // The workspace drawer: each machine's sessions by workspace (or project
  // folder), each with its state, the one open here marked; a session tapped
  // opens in its place. Opened (`at`), it reads the desktop's workspaces
  // again and draws once they land; a read that fails keeps those last read.
  function drawWorkspaces(at) {
    if (at) {
      request('api/workspaces').then((answer) => {
        const read = desktopWorkspaces(answer);
        if (read) state.workspaces = read;
      }, () => {}).then(() => {
        if (leftDrawer.isConnected && drawers.at().side === 'left') drawWorkspaces();
      });
    }
    if (!state.machines) {
      refill(leftBody, h('p', { class: 'loading', role: 'status' }, icon('spin', 'spin'), t('inbox.loading')));
      return leftHeading;
    }
    const groups = projectGroups(state.machines, { machine: machineId, session: sessionId }, state.workspaces);
    const tile = (g) => h('span', { class: ['tile', g.color && `hue hue-${g.color}`, g.current && 'cur'].filter(Boolean).join(' '), 'aria-hidden': 'true' }, g.icon ? icon(g.icon) : g.initials);
    const sessionLink = ({ machine, session }) => {
      const current = machine.id === machineId && session.id === sessionId;
      const off = machine.status === 'unreachable';
      const group = groupOf(session.state);
      const href = sessionHref(machine.id, session.id);
      return h('li', {}, h('a', {
        class: `sess ${group}${off ? ' off' : ''}`, href, 'aria-current': current ? 'page' : null, 'data-key': `d-${key(machine.id, session.id)}`,
        onclick: (e) => {
          e.preventDefault();
          if (current) drawers.close();
          else navigate(href);
        },
      },
      h('span', { class: 'sm', 'aria-hidden': 'true' }, stateMark(group, off)),
      h('span', { class: 't' }, sessionTitle(session)),
      h('span', { class: 'sw' }, off ? t('machine.unreachable') : GROUPS.find((g) => g.id === group).one())));
    };
    refill(leftBody, state.machines.map((machine) => [
      h('h3', { class: 'eyebrow dmach' }, h('span', {}, machine.name), h('span', { class: 'dcount' }, machine.status === 'unreachable' ? t('machine.unreachable') : sessionCounts(machine))),
      h('ul', { class: 'projs' }, groups.filter((g) => g.machine === machine).map((g) => h('li', { class: 'proj', 'aria-current': g.current ? 'true' : null },
        h('div', { class: 'phead' },
          tile(g),
          h('span', { class: 'pcol' }, h('b', {}, g.name || t('drawer.no_folder')), h('span', { class: 'meta' }, t('count.sessions', { n: g.sessions.length })))),
        h('ul', {}, g.sessions.map(sessionLink))))),
    ]));
    return leftHeading;
  }

  // The tool drawer: its list of tools, or the one open, with Back to the
  // list and Close.
  function drawTools(at) {
    const tool = TOOLS[at.tool]?.show ? TOOLS[at.tool] : null;
    const heading = h('h2', { tabindex: '-1' }, tool ? tool.title() : t('drawer.tools'));
    rightDrawer.setAttribute('aria-label', tool ? tool.title() : t('drawer.tools'));
    if (!tool) {
      toolBody = null;
      toolNav = h('nav', { class: 'dbody', 'aria-label': t('drawer.tools') }, toolEntries());
      rightDrawer.replaceChildren(h('header', { class: 'dhead' }, heading, closeDrawer()), toolNav);
      askHistory();
      return heading;
    }
    toolBody = h('div', { class: 'dbody tbody' }, h('p', { class: 'loading', role: 'status' }, icon('spin', 'spin'), t('common.loading')));
    rightDrawer.replaceChildren(h('header', { class: 'dhead' },
      h('button', { class: 'dback', type: 'button', onclick: () => drawers.back() }, icon('back'), t('drawer.tools')),
      heading, closeDrawer()), toolBody);
    tool.show();
    return heading;
  }

  const drawers = drawerControl({
    left: { button: leftButton, el: leftDrawer, draw: drawWorkspaces },
    right: { button: rightButton, el: rightDrawer, draw: drawTools },
    scrim,
    covered: [head, panel],
    area: screen,
  });

  // -- live stream

  // The session's stream; `full`, with the whole conversation in its
  // snapshot instead of its latest turns.
  const sessionUrl = (full) => `api/session?machine=${encodeURIComponent(machineId)}&session=${encodeURIComponent(sessionId)}${full ? '&full=1' : ''}`;
  const live = stream(
    sessionUrl(false),
    {
      snapshot(snap) {
        loadSnapshot(snap);
        schedule();
        releaseHeld();
        sendLater();
        // A place names another message now.
        for (const key of expanded) if (String(key).startsWith('said-')) expanded.delete(key);
        // An agent still starting would answer only once it is up.
        if (!c.starting) {
          refreshAll();
          if (c.working) readFeed();
        }
      },
      record(r) {
        if (!c.loaded) return;
        applyRecord(r);
        // The lists the feed pushes, taken as the desktop takes them.
        const fed = feedEvent(r);
        if (fed?.event === 'agents_update' && Array.isArray(fed.data?.agents)) useAgents(fed.data.agents);
        if (fed?.event === 'jobs_update' && Array.isArray(fed.data?.jobs)) useJobs(fed.data.jobs);
        schedule();
        sendLater();
        // The lists change when a subagent or a background process starts or
        // ends (and, as before, when a shell command ends), and when the
        // session says one finished.
        if (r?.type === 'agent_settled' || r?.type === 'compaction_end') refreshAll();
        else if (r?.type === 'tool_execution_start' && /^(subagent|job|bash_background|monitor)/.test(r.toolName || '')) refreshDesktop();
        else if (r?.type === 'tool_execution_end' && /^(subagent|job|bash|monitor)/.test(c.tools.get(r.toolCallId)?.name || '')) refreshDesktop();
        else if (r?.type === 'message_end' && r.message?.role === 'custom' && /^gentle-(agents|jobs)\./.test(r.message.customType || '')) refreshDesktop();
      },
      resolved(data) {
        c.questions.delete(data?.id);
        drawChrome();
      },
      ended(data) {
        c.ended = data?.reason || true;
        c.working = false;
        c.starting = false;
        schedule();
        live.close();
        c.linked = true;
        showBanner();
        drawChrome();
      },
    },
    (up, refusals) => {
      c.linked = up;
      c.refusals = refusals;
      showBanner();
      checkGone();
    },
  );

  // The host keeps refusing this session's stream and its machine, connected,
  // doesn't list it: say so instead of loading forever.
  function checkGone() {
    if (c.gone || c.ended || c.refusals < GONE_AFTER || !state.linked || !state.machines) return;
    const { machine, session } = meta();
    if (session || (machine && machine.status !== 'connected')) return;
    live.close();
    c.linked = true;
    showBanner();
    if (c.loaded) {
      c.ended = true;
      c.starting = false;
      schedule();
    } else {
      c.gone = true;
      tx.replaceChildren(h('div', { class: 'empty' },
        h('h2', {}, t('gone.title')),
        h('p', {}, t('gone.body', { machine: machine?.name || t('close.its_machine') })),
        h('a', { class: 'btn sec', href: '#/' }, icon('back'), t('nav.back_inbox'))));
    }
    drawChrome();
  }

  drawChrome();
  drawThumbs();
  // On a computer the composer takes the focus, as on the desktop; never on
  // a phone, where it would bring the keyboard up.
  if (hasMouse()) input.focus({ preventScroll: true });
  const stopTick = every(1000, tick);
  // While the agent works, or a subagent or a background process runs (also
  // after the turn ended), what runs changes on its own.
  const stopPoll = every(20000, () => {
    if ((isWorking() || c.work.agents || c.work.jobs) && document.visibilityState === 'visible') refreshDesktop();
  });
  return {
    machines() {
      drawChrome();
      checkGone();
      if (drawers.at().side === 'left') drawWorkspaces();
    },
    revive: () => live.revive(),
    streamDown: () => !c.linked,
    leave() {
      live.close();
      drawers.leave();
      stopTick();
      stopPoll();
      for (const wait of graceWaits) clearTimeout(wait);
      graceWaits.clear();
      // What Send now took out of the queue still goes: the turn stopped.
      if (typeof nowAsked === 'object') {
        const { message, images } = nowAsked;
        const cmd = { type: 'prompt', message };
        if (images.length) cmd.images = images.map(({ type, mimeType, data }) => ({ type, mimeType, data }));
        command(cmd).catch(() => {});
      }
      sheetOpen?.();
      showMore(false);
      resized.disconnect();
      cancelAnimationFrame(frame);
      document.title = 'Gentle Shell';
    },
  };
}

// ---------------------------------------------------------------------------
// 4 · Machines and a new session

// The folder above `path` (POSIX or Windows), or null at a root.
export function parentPath(path) {
  const trimmed = String(path || '').replace(/[\\/]+$/, '');
  if (!trimmed || /^[A-Za-z]:$/.test(trimmed)) return null;
  const at = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
  if (at < 0) return null;
  const parent = trimmed.slice(0, at);
  const sep = trimmed[at];
  if (!parent) return sep; // `/a` -> `/`
  return /^[A-Za-z]:$/.test(parent) ? parent + sep : parent; // `C:\a` -> `C:\`
}

// `name` inside `path`, with the separator `path` already uses.
export function joinPath(path, name) {
  const base = String(path || '');
  if (/[\\/]$/.test(base)) return base + name;
  const sep = base.match(/[\\/]/g)?.at(-1) || '/';
  return `${base}${sep}${name}`;
}

// One spelling of a folder, to tell two apart: `/` for `\`, no trailing
// separator but a root's, and on a Windows path (`C:…`) one letter case.
export function folderKey(path) {
  const slashed = String(path || '').replace(/\\/g, '/');
  const trimmed = slashed.replace(/\/+$/, '') || (slashed ? '/' : '');
  if (!/^[A-Za-z]:/.test(trimmed)) return trimmed;
  return (/^[A-Za-z]:$/.test(trimmed) ? `${trimmed}/` : trimmed).toLowerCase();
}

// The folders to start a session in: the machine's sessions' folders and
// those opened from this phone before (`{ path, at }`), the most recent
// first, each once.
export function projectFolders(sessions, opened) {
  const seen = new Set();
  return [
    ...(Array.isArray(sessions) ? sessions : []).map((s) => ({ path: s?.cwd, at: validTime(s?.since) ? s.since : 0 })),
    ...(Array.isArray(opened) ? opened : []),
  ]
    .filter((f) => typeof f?.path === 'string' && f.path)
    .sort((a, b) => b.at - a.at)
    .filter((f) => !seen.has(folderKey(f.path)) && seen.add(folderKey(f.path)))
    .map((f) => f.path);
}

// `text` as a part that may be cut and its last `keep` characters, kept
// whole: drawn side by side, a long text loses its middle, not its end.
export function middleSplit(text, keep) {
  const s = String(text ?? '');
  return s.length <= keep ? ['', s] : [s.slice(0, -keep), s.slice(-keep)];
}

// The folders this phone keeps for a machine: those pinned as favourites
// and the latest it opened sessions in. Stored as `folderMemoryText` writes
// them; anything else reads as none.
const OPENED_KEPT = 20;
export function folderMemory(text) {
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    // Not stored, or not ours.
  }
  const isPath = (p) => typeof p === 'string' && p !== '';
  if (data?.v !== 1) return { favourites: [], opened: [] };
  return {
    favourites: (Array.isArray(data.favourites) ? data.favourites : []).filter(isPath),
    opened: (Array.isArray(data.opened) ? data.opened : [])
      .filter((o) => isPath(o?.path) && validTime(o.at))
      .map((o) => ({ path: o.path, at: o.at })),
  };
}
export function folderMemoryText(memory) {
  return JSON.stringify({ v: 1, favourites: memory.favourites, opened: memory.opened });
}
const samePlace = (a, b) => folderKey(a) === folderKey(b);
export function pinFolder(memory, path) {
  return memory.favourites.some((f) => samePlace(f, path)) ? memory : { ...memory, favourites: [...memory.favourites, path] };
}
export function unpinFolder(memory, path) {
  return { ...memory, favourites: memory.favourites.filter((f) => !samePlace(f, path)) };
}
export function rememberFolder(memory, path, at) {
  return { ...memory, opened: [{ path, at }, ...memory.opened.filter((o) => !samePlace(o.path, path))].slice(0, OPENED_KEPT) };
}

// The host computer's Favourites as `api/favourites` answers them
// (`{ machine, folders }`): the machine they belong to and its starred
// folders, in the order starred. Null when the answer isn't that.
export function computerFavourites(answer) {
  if (typeof answer?.machine !== 'string' || !Array.isArray(answer.folders)) return null;
  return { machine: answer.machine, folders: answer.folders.filter((f) => typeof f === 'string' && f !== '') };
}

// Whether the host computer refused a star for good, so a favourite the
// phone kept leaves it: a path it can never star (`reason` `network` or
// `invalid`). One it can't take now (`missing`, `full`, `unreadable`, an
// error with no answer) may pass later. A host that gives no reason (before
// it) refuses for good with 400 or 409.
function refusedForGood(error) {
  if (typeof error?.reason === 'string') return error.reason === 'network' || error.reason === 'invalid';
  return error?.status === 400 || error?.status === 409;
}

// The drives a `folder` answer names to browse from (Windows hosts); none
// from other systems and from servers before it.
export function driveRoots(answer) {
  return Array.isArray(answer?.roots) ? answer.roots.filter((r) => typeof r === 'string' && r) : [];
}

// The phone's storage for a machine's folders. Private mode, a blocked or
// full storage: nothing is read, and what changes lasts for this visit.
const FOLDERS_KEY = 'gentle-shell.folders:';
function loadFolders(machine) {
  try {
    return folderMemory(globalThis.localStorage?.getItem(FOLDERS_KEY + machine));
  } catch {
    return folderMemory(null);
  }
}
function saveFolders(machine, memory) {
  try {
    globalThis.localStorage?.setItem(FOLDERS_KEY + machine, folderMemoryText(memory));
  } catch {
    // Kept for this visit only.
  }
}

function machineStatus(machine) {
  if (machine.status === 'connected') return { text: t('machine.online'), tone: 'on', icon: 'check' };
  if (machine.status === 'connecting') return { text: t('machine.connecting'), tone: 'wait', icon: 'spin' };
  return { text: unreachableText(machine), tone: 'off', icon: 'off' };
}

function sessionCounts(machine) {
  const sessions = machine.sessions || [];
  const working = sessions.filter((s) => s.state === 'working').length;
  const need = sessions.filter((s) => s.state === 'waiting').length;
  const parts = [];
  if (working) parts.push(t('count.working', { n: working }));
  if (need) parts.push(t('count.need_you', { n: need }));
  if (!parts.length) parts.push(t('count.sessions', { n: sessions.length }));
  return parts.join(', ');
}

function machinesScreen() {
  // `roots`: the machine's drives, as its server names them; `drives`: the
  // browser shows them, above every drive's root.
  const pick = { machine: null, path: null, entries: null, roots: [], drives: false, loading: false, error: '', opening: false, openError: '', seq: 0 };
  let left = false; // the screen was left: ignore what still comes back
  // The folders this phone keeps for the chosen machine.
  let kept = { machine: null, memory: null };
  const memory = () => {
    if (kept.machine !== pick.machine) kept = { machine: pick.machine, memory: loadFolders(pick.machine) };
    return kept.memory;
  };
  const keep = (next) => {
    kept.memory = next;
    saveFolders(pick.machine, next);
  };
  // The machine's Favourites: the host computer's own, kept on it
  // (`api/favourites`, `state.favourites`), else the phone's.
  let favouritesError = '';
  let favouritesDropped = ''; // the phone's own ones the computer can't use
  const onComputer = () => state.favourites?.machine === pick.machine;
  const favouriteList = () => (onComputer() ? state.favourites.folders : memory().favourites);
  const machineList = h('div', {});
  const folders = h('div', {});
  const startButton = h('button', { class: 'btn primary', type: 'button', onclick: start });
  const openError = h('p', { class: 'err', role: 'alert' });
  screen.replaceChildren(
    navbar(t('screen.machines')),
    h('main', {}, h('div', { class: 'scroll' }, machineList, folders), h('div', { class: 'foot' }, openError, startButton)),
  );

  const selected = () => (state.machines || []).find((m) => m.id === pick.machine) || null;

  function choose(machine) {
    if (machine.status !== 'connected' || machine.id === pick.machine) return;
    pick.machine = machine.id;
    pick.path = null;
    pick.entries = null;
    pick.roots = [];
    pick.drives = false;
    browse('');
    draw();
  }

  // The host computer's Favourites, read again; the phone's own ones of that
  // machine join them once and leave the phone. A host without them (404)
  // leaves the phone's; a read that fails keeps the list last read and
  // says why.
  async function readFavourites() {
    try {
      const read = computerFavourites(await request('api/favourites'));
      if (left || !read) return;
      state.favourites = read;
      await mergeFavourites(read.machine);
    } catch (error) {
      if (left) return;
      if (error.status !== 404) favouritesError = t('open.favourites_unread', { error: error.message });
    }
    drawFolders();
  }

  async function mergeFavourites(machine) {
    const phone = kept.machine === machine ? kept.memory : loadFolders(machine);
    if (!phone.favourites.length) return;
    const unmerged = [];
    const dropped = [];
    let failed = null;
    for (const path of phone.favourites) {
      if (state.favourites.folders.some((f) => samePlace(f, path))) continue;
      // One the computer refuses for good leaves the phone; one it couldn't
      // take now stays for next time. Each is said once, by name for those
      // that left, with the latest error of those that stay.
      const failure = await starOnComputer(machine, path, true);
      if (!failure) continue;
      if (refusedForGood(failure)) dropped.push(path);
      else {
        unmerged.push(path);
        failed = failure;
      }
    }
    favouritesError = failed ? t('open.favourite_failed', { error: failed.message }) : '';
    favouritesDropped = dropped.length ? t('open.favourites_dropped', { names: dropped.map(basename).join(', ') }) : '';
    const next = { ...phone, favourites: unmerged };
    if (kept.machine === machine) kept.memory = next;
    saveFolders(machine, next);
  }

  // Star or unstar `path` on the host computer; none when it took it, else
  // the error. One that fails keeps the list shown and says why.
  async function starOnComputer(machine, path, starred) {
    try {
      const read = computerFavourites(await request('api/favourites', { machine, folder: path, starred }));
      if (read) state.favourites = read;
      return null;
    } catch (error) {
      favouritesError = t('open.favourite_failed', { error: error.message });
      return error;
    }
  }

  async function toggleFavourite(path) {
    const was = favouriteList().some((f) => samePlace(f, path));
    if (!onComputer()) {
      keep(was ? unpinFolder(memory(), path) : pinFolder(memory(), path));
      drawFolders();
      return;
    }
    favouritesError = '';
    favouritesDropped = '';
    await starOnComputer(pick.machine, path, !was);
    if (!left) drawFolders();
  }

  async function browse(path) {
    const seq = ++pick.seq;
    pick.loading = true;
    pick.error = '';
    drawFolders();
    drawFoot();
    try {
      const data = await request(`api/browse?machine=${encodeURIComponent(pick.machine)}&path=${encodeURIComponent(path)}`);
      if (seq !== pick.seq) return;
      pick.path = data.path;
      pick.entries = Array.isArray(data.entries) ? data.entries : [];
      pick.roots = driveRoots(data);
      pick.drives = false;
    } catch (error) {
      if (seq !== pick.seq) return;
      pick.error = error.message;
    }
    pick.loading = false;
    drawFolders();
    drawFoot();
  }

  // The drives, above every drive's root (Up from one).
  function showDrives() {
    pick.seq++;
    pick.drives = true;
    pick.path = null;
    pick.entries = null;
    pick.loading = false;
    pick.error = '';
    drawFolders();
    drawFoot();
  }

  function start() {
    if (!pick.path || pick.loading) return;
    openIn(pick.path);
  }

  // A session in `path`, remembered under Projects once it started.
  async function openIn(path) {
    const machine = selected();
    if (!machine || !path || pick.opening) return;
    pick.opening = true;
    openError.textContent = '';
    drawFoot();
    try {
      const data = await request('api/open', { machine: machine.id, cwd: path });
      if (left) return;
      if (!data?.session) throw new Error(t('open.no_session', { machine: machine.name }));
      keep(rememberFolder(memory(), path, Date.now()));
      location.hash = sessionHref(machine.id, data.session);
      return;
    } catch (error) {
      if (left) return;
      openError.textContent = t('open.failed', { error: error.message });
    }
    pick.opening = false;
    drawFoot();
  }

  function radioKeys(event) {
    const radios = [...machineList.querySelectorAll('[role=radio]:not(:disabled)')];
    const at = radios.indexOf(document.activeElement);
    if (at < 0) return;
    const step = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[event.key];
    if (!step) return;
    event.preventDefault();
    const next = radios[(at + step + radios.length) % radios.length];
    next.focus();
    next.click();
  }

  function drawMachines() {
    if (!state.machines) {
      refill(machineList, h('p', { class: 'loading', role: 'status' }, icon('spin', 'spin'), t('machines.loading')));
      return;
    }
    if (!pick.machine || selected()?.status !== 'connected') {
      const first = [...state.machines].sort((a, b) => Number(b.host) - Number(a.host)).find((m) => m.status === 'connected');
      if (first && first.id !== pick.machine) {
        pick.machine = first.id;
        pick.path = null;
        pick.entries = null;
        pick.roots = [];
        pick.drives = false;
        browse('');
      }
    }
    const items = state.machines.map((machine) => {
      const status = machineStatus(machine);
      const descId = `m-${machine.id}-d`;
      const checked = machine.id === pick.machine;
      const selectable = machine.status === 'connected';
      return h('li', {}, h('button', {
        class: 'opt', type: 'button', role: 'radio', 'aria-checked': String(checked), disabled: !selectable,
        tabindex: checked || (!pick.machine && selectable) ? '0' : '-1', 'aria-describedby': descId, 'data-key': `m-${machine.id}`,
        onclick: () => choose(machine),
      },
      h('span', { class: 'oi' }, icon(machine.status === 'unreachable' ? 'off' : osIcon(machine.os))),
      h('span', { class: 'ol' },
        h('b', {}, machine.name, machine.host ? h('span', { class: 'tag' }, t('machine.host')) : null),
        h('span', { id: descId }, [osName(machine.os), status.text, machine.status === 'connected' ? sessionCounts(machine) : null].filter(Boolean).join(' · '))),
      h('span', { class: 'radio' })));
    });
    refill(machineList, [
      h('h2', { class: 'label eyebrow', id: 'start-on' }, t('open.start_on')),
      state.machines.length
        ? h('ul', { class: 'opts', role: 'radiogroup', 'aria-labelledby': 'start-on', onkeydown: radioKeys }, items)
        : h('p', { class: 'hint' }, t('machines.none')),
      state.machines.length && !state.machines.some((m) => m.status === 'connected')
        ? h('p', { class: 'hint' }, t('machines.none_connected'))
        : null,
    ]);
  }

  function drawFolders() {
    const machine = selected();
    if (!machine) {
      refill(folders, []);
      return;
    }
    const parent = parentPath(pick.path);
    // Up from a drive's root shows the drives, and so does Up from a drive
    // picked there that could not be read.
    const toDrives = !parent && ((Boolean(pick.path) && pick.roots.some((root) => samePlace(root, pick.path))) || (pick.drives && Boolean(pick.error)));
    const favourites = favouriteList();
    const pinned = (path) => favourites.some((f) => samePlace(f, path));
    const star = (path, rowKey) => h('button', {
      class: 'star', type: 'button', 'aria-pressed': String(pinned(path)), 'aria-label': t('open.favourite', { name: basename(path) }), 'data-key': `${rowKey}*`,
      onclick: () => toggleFavourite(path),
    }, icon('star'));
    // A text that loses its middle, not its end, when it is too long.
    const middle = (cls, text, end) => {
      const [head, tail] = middleSplit(text, end);
      return h('span', { class: `${cls} mid` }, h('span', { class: 'mh' }, head), h('span', { class: 'mt' }, tail));
    };
    // A folder's row: its name, its path when asked, and its star.
    const place = (path, rowKey, onclick, { name = basename(path), shown = path, tag = null, icon: look = 'folder', pin = true, go = false } = {}) => h('li', { class: 'place' },
      h('button', { class: 'opt compact', type: 'button', 'data-key': rowKey, onclick },
        h('span', { class: 'oi' }, icon(look)),
        h('span', { class: 'ol' },
          h('b', {}, middle('nm', name, 6), tag),
          shown ? middle('path', shown, Math.min(16, basename(shown).length + 1)) : null),
        go ? icon('chev', 'go') : null),
      pin ? star(path, rowKey) : null);
    const projects = projectFolders(machine.sessions, memory().opened);
    const children = [];
    if (projects.length) {
      children.push(h('h2', { class: 'label eyebrow', id: 'projects' }, t('open.projects')),
        h('ul', { class: 'opts', 'aria-labelledby': 'projects' }, projects.map((path) => place(path, `p-${path}`, () => openIn(path)))));
    }
    if (favourites.length) {
      children.push(h('h2', { class: 'label eyebrow', id: 'favourites' }, t('open.favourites')),
        h('ul', { class: 'opts', 'aria-labelledby': 'favourites' }, favourites.map((path) => place(path, `v-${path}`, () => openIn(path)))));
    }
    if (favouritesDropped) children.push(h('p', { class: 'err', role: 'alert' }, favouritesDropped));
    if (favouritesError) children.push(h('p', { class: 'err', role: 'alert' }, favouritesError));
    if (pick.roots.length) {
      children.push(h('h2', { class: 'label eyebrow', id: 'drives' }, t('open.this_computer')),
        h('div', { class: 'drives', role: 'group', 'aria-labelledby': 'drives' }, pick.roots.map((root) => h('button', {
          class: 'drive', type: 'button', 'data-key': `d-${root}`, 'aria-label': t('open.drive', { name: basename(root) }), onclick: () => browse(root),
        }, icon('drive'), h('span', { class: 'letter' }, basename(root))))));
    }
    if (projects.length || favourites.length) children.push(h('p', { class: 'hint' }, t('open.tap_hint')));
    children.push(
      h('h2', { class: 'label eyebrow', id: 'folder-on' }, t('open.folder_on', { machine: machine.name })),
      h('div', { class: 'where-row' },
        h('span', { class: 'path' }, pick.drives ? t('open.this_computer') : pick.path || '~'),
        pick.path && !pick.drives ? star(pick.path, 'here') : null,
        h('button', { class: 'btn sec small', type: 'button', disabled: !(parent || toDrives) || pick.loading, 'data-key': 'up', onclick: () => (parent ? browse(parent) : showDrives()) }, icon('up'), t('open.up'))),
    );
    if (pick.drives && !pick.loading && !pick.error) {
      children.push(h('ul', { class: 'opts', 'aria-label': t('open.drives'), 'data-list': 'browse' }, pick.roots.map((root) =>
        place(root, `r-${root}`, () => browse(root), { name: root, shown: '', icon: 'drive', pin: false, go: true }))));
    } else if (pick.loading) {
      children.push(h('p', { class: 'loading', role: 'status' }, icon('spin', 'spin'), t('open.reading')));
    } else if (pick.error) {
      children.push(h('p', { class: 'err', role: 'alert' }, t('open.read_failed', { error: pick.error })),
        h('button', { class: 'btn sec small', type: 'button', onclick: () => browse(pick.path || '') }, t('common.try_again')));
    } else if (pick.entries) {
      const dirs = pick.entries
        .filter((e) => e?.dir && e.name && !e.name.startsWith('.'))
        .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
      children.push(dirs.length
        ? h('ul', { class: 'opts', 'aria-label': t('open.folders_in', { name: basename(pick.path) }), 'data-list': 'browse' }, dirs.map((entry) => {
          const path = joinPath(pick.path, entry.name);
          return place(path, `f-${entry.name}`, () => browse(path), { shown: '', tag: entry.repo ? h('span', { class: 'tag' }, t('open.repo')) : null, go: true });
        }))
        : h('p', { class: 'hint' }, t('open.no_folders')));
    }
    refill(folders, children);
  }

  function drawFoot() {
    const machine = selected();
    const ready = machine?.status === 'connected' && pick.path && !pick.loading;
    startButton.disabled = !ready || pick.opening;
    startButton.textContent = pick.opening
      ? t('open.starting')
      : ready ? t('open.start_in', { name: basename(pick.path) }) : t('open.start');
  }

  function draw() {
    drawMachines();
    drawFolders();
    drawFoot();
  }
  draw();
  readFavourites();
  return {
    machines: draw,
    leave() {
      left = true;
      pick.seq++;
    },
  };
}

// ---------------------------------------------------------------------------
// 5 · Private bots: each machine's bots, and one bot's assignments as Inbox cards

// The bots' texts: the catalog the host writes into the page (index.html's
// `bot-text`; web.rs `localized_index`: crates/core/locales' `phone.bots.*`,
// `bots.*` and `bots.status.*`, by language), in the language the rest of the
// client shows (`language()`, the Settings choice), English where the
// catalog lacks it. Null in a page without them: an installed app may still
// run an older page, which has no Bots.
let botCatalogs; // read from the page once
function botTexts() {
  if (botCatalogs === undefined) {
    try {
      botCatalogs = JSON.parse(globalThis.document?.getElementById('bot-text')?.textContent ?? 'null');
    } catch {
      botCatalogs = null;
    }
  }
  if (!botCatalogs?.en) return null;
  return { ...botCatalogs.en, ...botCatalogs[language()] };
}

// The text of `texts` (`botTexts`) under `key`; one the catalog lacks (a page
// older than the script) is none.
const botText = (texts, key) => texts?.[key];

const queuedFor = (item, bot) => item?.botId === bot && item.state === 'queued' &&
  typeof item.id === 'string' && typeof item.submissionId === 'string' && typeof item.text === 'string';
const RUN_STATES = new Set(['queued', 'notDelivered', 'unconfirmed', 'delivered']);
// A run as the server reports it: a start's answer, or a list row's summary.
const validRun = (run) => RUN_STATES.has(run?.state) && typeof run.sessionAvailable === 'boolean' &&
  (run.sessionId === null ? !run.sessionAvailable : typeof run.sessionId === 'string' && /^[0-9a-f]{16}$/.test(run.sessionId));
// A row's one short label: a delivered run says what its live session does
// now; idle only says it rests, never that the work succeeded.
const runLabel = (run) => run.state !== 'delivered'
  ? { queued: 'queued', notDelivered: 'not_delivered', unconfirmed: 'unconfirmed' }[run.state]
  : !run.sessionAvailable ? 'session_unavailable'
    : ['working', 'waiting', 'idle'].includes(run.activity) ? run.activity : 'delivered';
// That label as a row shows it; the catalog can be older than the script.
const assignmentLabel = (texts, run) => (validRun(run) && botText(texts, `bots.status.${runLabel(run)}`)) ||
  botText(texts, 'phone.bots.assignment_recorded') || botText(texts, 'phone.bots.queued');

// An assignment as a card shows it: its group on the bot screen, the Inbox
// mark (`need`, `working`, `error`, `open`, or `off`) and one status line.
// Its session in the machines stream wins over the list's activity, so the
// card follows the session without reading the list again.
function assignmentState(texts, run, live) {
  if (!validRun(run)) return { group: 'rest', mark: 'open', line: assignmentLabel(texts, run) };
  const activity = ['working', 'waiting', 'idle'].includes(live?.state) ? live.state : run.activity;
  const label = runLabel({ ...run, activity });
  const line = [botText(texts, `bots.status.${label}`) || assignmentLabel(texts, run), run.reason, !run.sessionAvailable && run.unavailableReason]
    .filter((text) => typeof text === 'string' && text).join(' · ');
  if (label === 'waiting') return { group: 'need', mark: 'need', line };
  if (label === 'working') return { group: 'working', mark: 'working', line };
  if (run.state === 'queued') return { group: 'waiting', mark: 'open', line };
  if (run.state === 'notDelivered') return { group: 'waiting', mark: 'error', line };
  return { group: 'rest', mark: label === 'session_unavailable' ? 'off' : 'open', line };
}

// A state as one tag, always a word as well as its mark; a mark with no word
// of its own (a bot's resting assignment) draws none.
const TAGS = {
  need: () => t('group.need'),
  error: () => t('group.error'),
  working: () => t('group.working'),
  offline: () => t('tag.offline'),
};
function stateTag(mark) {
  if (!Object.hasOwn(TAGS, mark)) return null;
  return h('span', { class: `stag ${mark}` }, h('span', { 'aria-hidden': 'true', class: 'mk' }, stateMark(mark, mark === 'offline')), TAGS[mark]());
}

// Bots, a section of the Inbox: each connected machine's bots and what
// their latest assignment is doing, as Inbox cards. It only reads; a card
// opens that bot's screen.
export function botsOverview(root, texts) {
  const bt = (name) => botText(texts, `phone.bots.${name}`);
  const asked = new Map(); // connected machine id -> {bots: null while reading, failed}
  let machines = null;
  let left = false;
  const body = h('div', { class: 'scroll' });
  root.replaceChildren(navbar(botText(texts, 'bots.title')), h('main', {}, body));

  async function read(machine) {
    const entry = { bots: null, failed: false };
    asked.set(machine.id, entry);
    const id = encodeURIComponent(machine.id);
    const current = () => !left && asked.get(machine.id) === entry;
    try {
      const data = await request(`api/bots?machine=${id}`);
      if (!current()) return;
      if (data?.machine !== machine.id || !Array.isArray(data.bots) ||
          !data.bots.every((bot) => typeof bot?.id === 'string' && typeof bot.name === 'string')) throw new Error();
      entry.bots = await Promise.all(data.bots.map(async (bot) => {
        try {
          const list = await request(`api/bot-assignments?machine=${id}&botId=${encodeURIComponent(bot.id)}`);
          if (list?.machine !== machine.id || list.botId !== bot.id || !Array.isArray(list.assignments) ||
              !list.assignments.every((item) => queuedFor(item, bot.id))) throw new Error();
          const last = list.assignments.at(-1);
          return { ...bot, last, run: last && list.runs?.[last.id] };
        } catch {
          return { ...bot, failed: true };
        }
      }));
    } catch (error) {
      // Without private bots (501) or gone (404), a machine is left out.
      entry.bots = [];
      entry.failed = error.status !== 501 && error.status !== 404;
    }
    if (current()) draw();
  }

  function botCard(machine, bot) {
    const live = machine.sessions?.find((s) => s.id === bot.run?.sessionId);
    const { mark, line } = bot.failed ? { mark: 'off', line: bt('history_failed') }
      : !bot.last ? { mark: 'open', line: bt('history_empty') } : assignmentState(texts, bot.run, live);
    return h('a', {
      class: `card ${mark}`, href: `#/bots/${encodeURIComponent(machine.id)}/${encodeURIComponent(bot.id)}`, 'data-key': key(machine.id, bot.id),
    }, h('span', { class: 'ct' }, bot.name), h('span', { class: 'ca' }, line),
    h('span', { class: 'chips' }, h('span', { class: 'chip' }, icon(osIcon(machine.os)), machine.name), mark === 'open' ? null : stateTag(mark === 'off' ? 'offline' : mark)));
  }

  function draw() {
    if (!machines) {
      refill(body, h('p', { class: 'loading', role: 'status' }, icon('spin', 'spin'), botText(texts, 'bots.loading')));
      return;
    }
    const groups = machines.flatMap((machine) => {
      const entry = asked.get(machine.id);
      if (!entry?.failed && !entry?.bots?.length) return [];
      return [h('h2', { class: 'shead' }, h('span', { class: 'eyebrow' }, machine.name),
        entry.failed ? null : h('span', { class: 'count' }, String(entry.bots.length))), entry.failed
        ? h('p', { class: 'hint' }, botText(texts, 'bots.list_failed'))
        : h('ul', { class: 'cards' }, entry.bots.map((bot) => h('li', {}, botCard(machine, bot))))];
    });
    if ([...asked.values()].some((entry) => !entry.bots)) {
      groups.push(h('p', { class: 'loading', role: 'status' }, icon('spin', 'spin'), botText(texts, 'bots.loading')));
    } else if (!groups.length) {
      groups.push(h('div', { class: 'empty' }, h('span', { class: 'tile' }, icon('bot')), h('h2', {}, bt('overview_empty')), h('p', {}, bt('overview_create'))));
    }
    refill(body, groups);
  }

  return {
    machines(list) {
      machines = list;
      const connected = (list || []).filter((machine) => machine.status === 'connected');
      for (const id of asked.keys()) if (!connected.some((machine) => machine.id === id)) asked.delete(id);
      for (const machine of connected) if (!asked.has(machine.id)) read(machine);
      draw();
    },
    leave() {
      left = true;
    },
  };
}

// Deliberately page-memory only: private text never goes in browser storage.
const pendingBots = new Map(); // key(machine, bot) -> the submission not yet confirmed
const startingBots = new Map(); // [machine, bot, assignment] -> its start in flight
const newSubmissionId = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (n) => n.toString(16).padStart(2, '0')).join('');

// Only queued work, or work that failed before a session was reserved.
const startable = (run) => validRun(run) && (run.state === 'queued' || (run.state === 'notDelivered' && run.sessionId === null));

// One start per assignment at a time, whichever screen asked: its failure as
// {key, detail}, or null once the server confirmed it.
function startBot(target) {
  const id = JSON.stringify([target.machine, target.botId, target.assignmentId]);
  if (!startingBots.has(id)) {
    startingBots.set(id, (async () => {
      try {
        const data = await request('api/bot-assignment-run', target);
        if (data?.machine !== target.machine || data.botId !== target.botId || data.assignmentId !== target.assignmentId ||
            !validRun(data)) throw new Error();
        return null;
      } catch (error) {
        const key = error.status === 501 ? 'run_unsupported'
          : error.refused || [400, 403, 404, 415].includes(error.status) ? 'start_refused' : 'start_unconfirmed';
        return { key, detail: error.refused ? error.message : '' };
      } finally {
        startingBots.delete(id);
      }
    })());
  }
  return startingBots.get(id);
}

// Weekdays as the server numbers them (0 is Sunday), shown Monday first.
const WEEK = [1, 2, 3, 4, 5, 6, 0];
const isTime = (time) => typeof time === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(time);

// `days` in words (`bt`, the bots' texts by name): every day, or Monday-first
// names with runs of three or more as ranges.
function daysText(days, bt) {
  if (!days || days.length === 7) return bt('daily_every_day');
  const runs = [];
  for (const day of WEEK.filter((day) => days.includes(day))) {
    const last = runs.at(-1);
    if (last && WEEK.indexOf(day) === WEEK.indexOf(last.at(-1)) + 1) last.push(day);
    else runs.push([day]);
  }
  const name = (day) => bt(`day_${day}`);
  return runs.flatMap((run) => run.length >= 3 ? [`${name(run[0])}–${name(run.at(-1))}`] : run.map(name)).join(', ');
}

// A bot's daily rule as the server reports it: nothing, or a work key and text
// with an optional machine time and ascending weekdays.
const validDays = (days) => Array.isArray(days) && days.length > 0 &&
  days.every((day, i) => Number.isInteger(day) && day >= 0 && day < 7 && (i === 0 || days[i - 1] < day));
function validDaily(daily) {
  return daily === null || (typeof daily?.workKey === 'string' && typeof daily.text === 'string' &&
    Object.keys(daily).every((name) => ['workKey', 'text', 'time', 'days'].includes(name)) &&
    (daily.time === undefined || isTime(daily.time)) && (daily.days === undefined || (daily.time !== undefined && validDays(daily.days))));
}

// The bot's one scheduled rule, in `root`. Its work key stays internal: a new
// rule uses `daily`, an edit keeps the key read so the server keeps its
// schedule. A server that reports its `clock` takes a time and weekdays on
// that clock; a rule without them runs at 00:00 UTC and keeps doing so until
// either changes.
function botDailyPanel(root, target, bt, field) {
  const path = 'api/bot-daily';
  const validClock = (clock) => clock === undefined ||
    (isTime(clock?.time) && Number.isInteger(clock.utcOffsetMinutes) && Object.keys(clock).length === 2);
  let active = true;
  let busy = false;
  let rule;
  let clock;
  let chosen = new Set();
  const input = h('textarea', { rows: 3, maxlength: 8192, oninput: draw });
  const time = h('input', { type: 'time', oninput: draw });
  const dayButtons = WEEK.map((day) => h('button', { type: 'button', class: 'chip-btn', 'aria-pressed': 'false', onclick: () => {
    if (!chosen.delete(day)) chosen.add(day);
    draw();
  } }, h('span', {}, bt(`day_${day}`))));
  const now = h('p', { class: 'hint' });
  const schedule = h('div', { class: 'bot-history' }, field(bt('daily_time'), time),
    h('div', { class: 'bot-days', role: 'group', 'aria-label': bt('daily_days') }, dayButtons), now);
  const save = h('button', { type: 'button', class: 'btn primary small', onclick: () => send(false) }, bt('daily_save'));
  const off = h('button', { type: 'button', class: 'btn sec small', onclick: () => send(true) }, bt('daily_turn_off'));
  const note = h('div', { class: 'hint bot-work', role: 'status' });
  const when = h('p', { class: 'hint' }, bt('daily_hint'));
  root.replaceChildren(when, note, field(bt('daily_text'), input), schedule, h('div', { class: 'acts' }, save, off));
  schedule.hidden = true;

  function draw() {
    input.disabled = time.disabled = busy || rule === undefined;
    save.disabled = busy || rule === undefined || !input.value.trim() || (!!clock && (!isTime(time.value) || !chosen.size));
    off.hidden = !rule;
    off.disabled = busy;
    schedule.hidden = !clock;
    WEEK.forEach((day, i) => {
      dayButtons[i].setAttribute('aria-pressed', String(chosen.has(day)));
      dayButtons[i].className = chosen.has(day) ? 'chip-btn live' : 'chip-btn';
      dayButtons[i].disabled = busy || rule === undefined;
    });
  }

  function show(data) {
    if (data?.machine !== target.machine || data.botId !== target.botId || !validDaily(data.daily) || !validClock(data.clock)) throw new Error();
    rule = data.daily;
    clock = data.clock ?? clock;
    input.value = rule?.text ?? '';
    time.value = rule?.time ?? (rule ? '00:00' : '09:00');
    chosen = new Set(rule?.days ?? WEEK);
    note.textContent = bt(rule ? 'daily_on' : 'daily_off');
    when.textContent = !clock || (rule && !rule.time) ? bt('daily_hint')
      : rule ? bt('daily_when').replace('{days}', daysText(rule.days, bt)).replace('{time}', rule.time) : '';
    when.hidden = !when.textContent;
    if (clock) {
      const minutes = Math.abs(clock.utcOffsetMinutes);
      const pad = (n) => String(n).padStart(2, '0');
      const offset = `${clock.utcOffsetMinutes < 0 ? '-' : '+'}${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
      now.textContent = bt('daily_clock').replace('{time}', clock.time).replace('{offset}', offset);
    }
  }

  function failed(error) {
    note.replaceChildren(h('p', {}, bt(error.status === 501 ? 'daily_unavailable' : error.refused ? 'daily_refused' : 'daily_failed')),
      ...(error.refused ? [h('p', {}, error.message)] : []));
  }

  async function load() {
    busy = true;
    note.textContent = bt('daily_loading');
    draw();
    try {
      const data = await request(`${path}?${new URLSearchParams(target)}`);
      if (active) show(data);
    } catch (error) {
      if (active) failed(error);
    }
    busy = false;
    if (active) draw();
  }

  async function send(turnOff) {
    const text = input.value;
    if (!active || busy || (!turnOff && save.disabled)) return;
    if (!turnOff && (text.includes('\0') || new TextEncoder().encode(text).length > 8192)) {
      note.textContent = bt('text_limit');
      return;
    }
    const daily = { workKey: rule?.workKey ?? 'daily', text };
    // A rule at 00:00 UTC stays one until its time or days change.
    const unchanged = rule && !rule.time && time.value === '00:00' && chosen.size === 7;
    if (clock && !unchanged) Object.assign(daily, { time: time.value, days: [...chosen].sort((a, b) => a - b) });
    busy = true;
    note.textContent = bt('submitting');
    draw();
    try {
      const data = await request(path, { ...target, daily: turnOff ? null : daily });
      if (active) show(data);
    } catch (error) {
      if (active) failed(error);
    }
    busy = false;
    if (active) draw();
  }

  return { load, close() { active = false; root.replaceChildren(); } };
}

// Deleting the bot (`target()` its {machine, botId}; `bt` the bots' texts by
// name): one button, then a confirmation in place. The server removes the
// bot's own records and never a session's conversation; it says why when it
// refuses. `deleted` runs once the server confirmed.
export function botDeleteControl(bt, target, deleted) {
  const root = h('div', { class: 'bot-history' });
  let at = '';
  const show = (...nodes) => root.replaceChildren(...nodes);
  const idle = (...before) => show(...before, h('button', { type: 'button', class: 'btn sec small warn', onclick: () => ask() }, bt('delete')));
  const ask = () => show(h('p', { class: 'hint' }, bt('delete_warning')),
    h('div', { class: 'acts' },
      h('button', { type: 'button', class: 'btn danger small', onclick: remove }, bt('delete_confirm')),
      h('button', { type: 'button', class: 'btn sec small', onclick: () => idle() }, bt('delete_cancel'))));

  async function remove() {
    const { machine, botId } = target();
    const key = `${machine} ${botId}`;
    show(h('p', { class: 'hint', role: 'status' }, bt('deleting')));
    try {
      const data = await request('api/bot-delete', { machine, botId });
      if (data?.machine !== machine || data.botId !== botId || data.deleted !== true) throw new Error();
    } catch (error) {
      if (at !== key) return;
      const why = error.status === 501 ? bt('delete_unavailable') : error.refused ? error.message : bt('delete_failed');
      idle(h('p', { class: 'err', role: 'alert' }, why));
      return;
    }
    // The server confirmed: it is deleted, whatever the follow-up does.
    if (at !== key) return;
    show(h('p', { class: 'hint', role: 'status' }, bt('deleted')));
    try {
      await deleted();
    } catch {
      // A failed reload does not undo the deletion; Bots reads again.
    }
  }

  return {
    el: root,
    sync() {
      const { machine, botId } = target();
      const key = botId ? `${machine} ${botId}` : '';
      if (key === at) return;
      at = key;
      root.hidden = !key;
      if (key) idle();
      else show();
    },
  };
}

// The bot screen's groups, in the Inbox's order: what needs the owner first.
const BOT_GROUPS = ['need', 'working', 'waiting', 'rest'];
const BOT_MARKS = { need: 'error', working: 'mark', waiting: 'clock', rest: 'check' };

// One bot of one machine (`target` {machine, bot}, from `#/bots/<machine>/<bot>`):
// its assignments as Inbox cards grouped by state, newest first, and a
// composer that queues new work and starts it. The list reads itself again
// when that machine's sessions change, when the app comes back, and after
// every action; never twice at once. The gear opens what is not daily use.
export function botsScreen(root, texts, target) {
  const bt = (name) => botText(texts, `phone.bots.${name}`);
  const field = (label, input) => h('label', { class: 'field' }, h('span', { class: 'flabel' }, label), input);
  const machineId = target.machine;
  const botId = target.bot;
  const scope = key(machineId, botId);
  let machine = null; // as the machines stream last listed it
  let listed = false; // the stream listed the machines at least once
  let seen; // that machine's status and sessions as last seen
  let bot = null; // {id, name} once its machine lists it
  let botState = 'idle'; // loading, ready, gone, missing, unsupported or failed
  let items = null; // the assignments as last read, oldest first
  let runs = {};
  let listError = '';
  let daily = { state: 'idle', rule: null }; // what it does every day, for the row on top
  let doneShown = false; // the Done group, folded until asked
  let reading = false;
  let again = false;
  let left = false;
  let settings = null; // the open settings' daily panel
  let followedSubmission = null;
  let fitted = 0; // the length of the text the composer's field was last fitted to
  const notes = new Map(); // assignment id -> why its start did not go through
  const expanded = new Set(); // cards whose whole text the reader opened
  const followed = new Set(); // starts this screen waits for

  const reachable = () => machine?.status === 'connected';
  const ready = () => reachable() && botState === 'ready';

  const title = h('h1', { tabindex: '-1' });
  const chips = h('span', { class: 'chips' });
  const gear = h('button', { class: 'iconbtn', type: 'button', 'aria-label': bt('settings'), onclick: openSettings }, icon('gear'));
  const header = h('header', { class: 'navbar bothead' },
    h('a', { class: 'back', href: '#/all-bots', 'aria-label': bt('back') }, icon('back'), botText(texts, 'bots.title')),
    h('div', { class: 'tw' }, title, chips), gear);
  const notice = h('div', {});
  const list = h('div', { class: 'scroll bot-list' });
  const input = h('textarea', { id: 'bot-composer', rows: '1', autocomplete: 'off', maxlength: 8192, oninput: () => {
    fitted = fitField(input, fitted);
    drawComposer();
  }, onkeydown: (e) => {
    if (sendsOnEnter(e)) {
      e.preventDefault();
      send();
    }
  } });
  const sendButton = h('button', { class: 'round send', type: 'submit', 'aria-label': bt('send') }, icon('up'));
  const sendNote = h('p', { class: 'err', role: 'alert' });
  const form = h('form', { class: 'composer bot', onsubmit: (e) => {
    e.preventDefault();
    return send();
  } }, h('label', { class: 'sr', for: 'bot-composer' }, bt('compose_label')), h('div', { class: 'brow' }, input, sendButton), sendNote);
  const main = h('main', {}, notice, list, form);
  root.replaceChildren(header, main);

  // An unconfirmed submission of this bot, from before the screen was left.
  const waiting = pendingBots.get(scope);
  if (waiting) {
    input.value = waiting.text;
    if (waiting.sending) followSubmission(waiting);
    else sendNote.textContent = bt('unconfirmed');
  }

  async function loadBot() {
    botState = 'loading';
    draw();
    try {
      const data = await request(`api/bots?machine=${encodeURIComponent(machineId)}`);
      if (left) return;
      if (data?.machine !== machineId || !Array.isArray(data.bots) ||
          !data.bots.every((entry) => typeof entry?.id === 'string' && typeof entry.name === 'string')) throw new Error();
      bot = data.bots.find((entry) => entry.id === botId) || null;
      botState = bot ? 'ready' : 'gone';
    } catch (error) {
      if (left) return;
      // 404: the hub no longer knows the machine.
      botState = error.status === 501 ? 'unsupported' : error.status === 404 ? 'missing' : 'failed';
    }
    draw();
    reload();
  }

  // One read at a time; whatever asks meanwhile gets one more read after it.
  function reload() {
    if (left || !ready()) return;
    if (reading) {
      again = true;
      return;
    }
    reading = true;
    readList().finally(() => {
      reading = false;
      if (again) {
        again = false;
        reload();
      }
    });
  }

  async function readList() {
    try {
      const data = await request(`api/bot-assignments?machine=${encodeURIComponent(machineId)}&botId=${encodeURIComponent(botId)}`);
      if (left) return;
      if (data?.machine !== machineId || data.botId !== botId || !Array.isArray(data.assignments) ||
          !data.assignments.every((item) => queuedFor(item, botId))) throw new Error();
      items = data.assignments;
      runs = data.runs && typeof data.runs === 'object' ? data.runs : {};
      listError = '';
      // The list confirms a submission whose answer was lost.
      const attempt = pendingBots.get(scope);
      if (attempt && !attempt.sending && items.some((item) => item.submissionId === attempt.submissionId)) {
        pendingBots.delete(scope);
        if (input.value === attempt.text) input.value = '';
        sendNote.textContent = '';
      }
    } catch (error) {
      if (left) return;
      listError = error.status === 501 ? botText(texts, 'bots.unavailable') : error.status === 404 ? bt('machine_unavailable') : bt('history_failed');
    }
    draw();
  }

  function start(assignmentId) {
    if (startingBots.has(JSON.stringify([machineId, botId, assignmentId]))) return;
    notes.delete(assignmentId);
    const started = startBot({ machine: machineId, botId, assignmentId });
    draw();
    return follow(assignmentId, started);
  }

  // Once a start settles, its card says why it failed, and the list is read again.
  function follow(assignmentId, started) {
    if (followed.has(assignmentId)) return started;
    followed.add(assignmentId);
    return started.then((failure) => {
      followed.delete(assignmentId);
      if (left) return;
      if (failure) notes.set(assignmentId, [bt(failure.key), failure.detail].filter(Boolean).join(' '));
      reload();
    });
  }

  function card(item) {
    const run = runs[item.id];
    const live = validRun(run) ? machine?.sessions?.find((s) => s.id === run.sessionId) : null;
    const { mark, line } = assignmentState(texts, run, live);
    const queued = run?.state === 'queued';
    const href = validRun(run) && run.sessionAvailable ? sessionHref(machineId, run.sessionId) : null;
    const open = expanded.has(item.id);
    const text = href ? h('span', { class: 'ct clamp' }, item.text)
      : h('button', { class: open ? 'ct' : 'ct clamp', type: 'button', 'aria-expanded': String(open), 'data-key': `text-${item.id}`, onclick: () => {
        const now = !expanded.delete(item.id);
        if (now) expanded.add(item.id);
        text.className = now ? 'ct' : 'ct clamp';
        text.setAttribute('aria-expanded', String(now));
      } }, h('span', {}, item.text));
    const starting = startingBots.get(JSON.stringify([machineId, botId, item.id]));
    if (starting) follow(item.id, starting);
    const note = notes.get(item.id);
    // The state as one word: queued work says so with a clock, instead of
    // repeating it in the line below.
    const tag = queued ? h('span', { class: 'stag info' }, icon('clock', 'm'), botText(texts, 'bots.status.queued'))
      : mark === 'open' ? null : stateTag(mark === 'off' ? 'offline' : mark);
    const time = validTime(live?.since)
      ? h('time', { class: 'tm time', datetime: new Date(live.since).toISOString() }, ago(live.since))
      : null;
    let action = null;
    if (startable(run) && !href) {
      action = h('button', { class: 'btn sec small start', type: 'button', 'data-key': `start-${item.id}`, onclick: () => start(item.id) },
        starting ? bt('starting') : bt('start'));
      action.disabled = !!starting || !reachable();
    } else if (href && mark === 'need') {
      // The card is the link, so Reply is a mark of where the press goes, not a
      // second control: a button inside a link would be unreachable by keyboard.
      action = h('span', { class: 'btn sec small reply', 'aria-hidden': 'true' }, bt('reply'));
    }
    // Beside a time the tag waits in the meta row; on its own it sits top-right.
    const meta = [time ? tag : null, action].filter(Boolean);
    return h(href ? 'a' : 'div', { class: `card ${mark}`, href, 'data-key': href ? item.id : null },
      text,
      time || tag,
      queued && !note ? null : h('span', { class: 'ca' }, note ? `${line} · ${note}` : line),
      meta.length ? h('span', { class: 'chips' }, meta) : null);
  }

  // The bot's scheduled work, read once for its summary row: the row opens the
  // settings that can change it.
  async function readDaily() {
    if (daily.state !== 'idle') return;
    daily = { state: 'loading', rule: null };
    try {
      const data = await request(`api/bot-daily?${new URLSearchParams({ machine: machineId, botId })}`);
      if (left) return;
      if (data?.machine !== machineId || data.botId !== botId || !validDaily(data.daily)) throw new Error();
      daily = { state: 'ready', rule: data.daily };
    } catch {
      if (left) return;
      daily = { state: 'failed', rule: null };
    }
    draw();
  }

  function dailyRow() {
    if (!ready() || daily.state !== 'ready') return null;
    const rule = daily.rule;
    const when = !rule ? bt('daily_none')
      : rule.time ? bt('daily_at').replace('{days}', daysText(rule.days, bt)).replace('{time}', rule.time)
        : bt('daily_every_day');
    return h('button', { class: 'daily', type: 'button', 'data-key': 'daily', onclick: openSettings },
      h('span', { class: 'rb' }, h('span', { class: 'ct' }, bt('daily')), h('span', { class: 'ca' }, when)),
      icon('chev', 'tw'));
  }

  function draw() {
    title.textContent = bot?.name || botText(texts, 'bots.title');
    refill(chips, [h('span', { class: 'chip' }, icon(osIcon(machine?.os)), machine?.name || machineId)]);
    gear.disabled = !bot;
    const problem = (listed && !reachable()) || botState === 'missing' ? bt('machine_unavailable')
      : botState === 'unsupported' ? botText(texts, 'bots.unavailable')
        : botState === 'gone' ? bt('gone')
          : botState === 'failed' ? botText(texts, 'bots.list_failed') : '';
    refill(notice, problem ? h('p', { class: 'notice', role: 'status' }, icon('off'), h('span', {}, problem)) : null);
    const top = dailyRow();
    if (!items) {
      const loading = !listed || (reachable() && (botState === 'loading' || (botState === 'ready' && !listError)));
      refill(list, [top, loading ? h('p', { class: 'loading', role: 'status' }, icon('spin', 'spin'), bt('history_loading'))
        : listError ? h('p', { class: 'hint', role: 'status' }, listError) : null]);
    } else if (!items.length) {
      refill(list, [top, h('div', { class: 'empty' }, h('p', {}, bt('empty')))]);
    } else {
      const shown = items.map((item) => ({ item, group: assignmentState(texts, runs[item.id], machine?.sessions?.find((s) => s.id === runs[item.id]?.sessionId)).group }));
      refill(list, [top, listError ? h('p', { class: 'hint', role: 'status' }, listError) : null, ...BOT_GROUPS.flatMap((group) => {
        const rows = shown.filter((x) => x.group === group).reverse();
        if (!rows.length) return [];
        const id = `bot-group-${group}`;
        const cards = h('ul', { class: 'cards', id }, rows.map(({ item }) => h('li', {}, card(item))));
        const label = h('span', { class: `eyebrow ${group}` }, bt(`group_${group}`));
        const count = h('span', { class: 'count' }, String(rows.length));
        if (group !== 'rest') return [h('h2', { class: `shead ${group}` }, icon(BOT_MARKS[group], 'm'), label, count), cards];
        // Done work is folded into a row of its own, as the Inbox folds Open.
        cards.hidden = !doneShown;
        return [h('h2', {}, h('button', {
          class: 'shead rest', type: 'button', 'aria-expanded': String(doneShown), 'aria-controls': id, 'data-key': id,
          onclick: () => {
            doneShown = !doneShown;
            draw();
          },
        }, icon(BOT_MARKS[group], 'm'), label, count, icon('chev', 'tw'))), cards];
      })]);
    }
    if (ready() && daily.state === 'idle') readDaily();
    drawComposer();
  }

  function drawComposer() {
    const attempt = pendingBots.get(scope);
    input.disabled = !ready();
    input.readOnly = !!attempt?.sending;
    input.setAttribute('placeholder', bot ? bt('compose').replace('{}', bot.name) : '');
    sendButton.disabled = !ready() || !!attempt?.sending || !input.value?.trim();
    sendButton.setAttribute('aria-label', attempt?.sending ? bt('submitting') : bt('send'));
  }

  // Queue the text, then start it. A submission the server didn't confirm
  // keeps its id: sending the same text again retries it, so the server
  // records it once; other text is new work.
  async function send() {
    if (sendButton.disabled) return;
    const text = input.value;
    if (text.includes('\0') || new TextEncoder().encode(text).length > 8192) {
      sendNote.textContent = bt('text_limit');
      return;
    }
    const previous = pendingBots.get(scope);
    const retry = previous?.text === text ? previous : null;
    const attempt = retry ?? { text, submissionId: newSubmissionId() };
    attempt.sending = true;
    pendingBots.set(scope, attempt);
    followSubmission(attempt);
    sendNote.textContent = '';
    drawComposer();
    let status;
    let assignment;
    try {
      const data = await request('api/bot-assignments', { machine: machineId, botId, submissionId: attempt.submissionId, text });
      if (data?.machine !== machineId || !queuedFor(data.assignment, botId) || data.assignment.submissionId !== attempt.submissionId) throw new Error();
      assignment = data.assignment;
      pendingBots.delete(scope);
    } catch (error) {
      if (!retry && (error.refused || [400, 403, 413, 415, 501].includes(error.status))) {
        status = error.status === 501 ? 'unavailable' : 'refused';
        pendingBots.delete(scope);
      } else {
        status = 'unconfirmed';
      }
    }
    attempt.sending = false;
    // Queued work starts right away, also when its screen was left meanwhile.
    const started = assignment && startBot({ machine: machineId, botId, assignmentId: assignment.id });
    attempt.settled?.(status, assignment, started);
    await started;
  }

  // A submission can outlive its screen. Only the screen currently showing
  // that bot gets its outcome.
  function followSubmission(attempt) {
    if (followedSubmission?.settled === finishSubmission) delete followedSubmission.settled;
    followedSubmission = attempt;
    if (attempt) attempt.settled = finishSubmission;
  }

  function finishSubmission(status, assignment, started) {
    followSubmission(null);
    if (assignment) {
      input.value = '';
      fitted = fitField(input, fitted);
      sendNote.textContent = '';
      reload();
      follow(assignment.id, started);
    } else {
      sendNote.textContent = status === 'unavailable' ? botText(texts, 'bots.unavailable') : bt(status);
    }
    drawComposer();
  }

  // Settings: what is not daily use, in its own view over the bot's.
  function openSettings() {
    if (!bot || settings) return;
    const dailyPart = h('div', { class: 'gform' });
    const heading = h('h1', { tabindex: '-1' }, bt('settings_title'));
    // Once deleted, Bots reads the machine again; nothing here depends on that read.
    const removal = bt('delete') && botDeleteControl(bt, () => ({ machine: machineId, botId }), () => { location.hash = '#/all-bots'; });
    // Its folder and instructions, read only, when its server sends them.
    const facts = [[bt('folder'), bot.cwd], [bt('instructions'), bot.instructions]].flatMap(([label, value]) => typeof value === 'string' && value
      ? [h('h2', { class: 'label eyebrow' }, label), h('p', { class: 'bot-readonly' }, value)] : []);
    root.replaceChildren(
      h('header', { class: 'navbar' }, h('button', { class: 'back', type: 'button', 'aria-label': bot.name, onclick: closeSettings }, icon('back'), bot.name), heading, h('span', { class: 'pad' })),
      h('main', {}, h('div', { class: 'scroll bot-scroll' }, h('section', { class: 'bot-history' },
        ...facts, h('h2', { class: 'label eyebrow' }, bt('daily')), dailyPart, removal?.el))));
    removal?.sync();
    heading.focus();
    settings = botDailyPanel(dailyPart, { machine: machineId, botId }, bt, field);
    return settings.load();
  }

  function closeSettings() {
    settings?.close();
    settings = null;
    daily = { state: 'idle', rule: null }; // it may have changed there
    root.replaceChildren(header, main);
    draw();
    title.focus();
  }

  draw();
  return {
    machines(machines) {
      if (left) return;
      listed = !!machines;
      machine = (machines || []).find((m) => m.id === machineId) || null;
      const now = JSON.stringify([machine?.status, (machine?.sessions || []).map((s) => [s.id, s.state, s.since])]);
      const changed = now !== seen;
      seen = now;
      if (reachable()) {
        if (botState === 'idle' || (changed && botState === 'failed')) loadBot();
        else if (changed) reload();
      }
      draw();
    },
    revive() {
      if (!reachable()) return;
      if (botState === 'failed') loadBot();
      else reload();
    },
    leave() {
      left = true;
      followSubmission(null);
      settings?.close();
    },
  };
}

// ---------------------------------------------------------------------------
// Stats: what each machine's subscriptions have left, and its recent usage

// When a usage window starts over: unix seconds or ms.
function resetText(at) {
  if (typeof at !== 'number' || !Number.isFinite(at)) return '';
  const ms = at < 1e12 ? at * 1000 : at;
  const s = Math.round((ms - Date.now()) / 1000);
  if (s <= 0) return t('reset.now');
  const d = Math.floor(s / 86400);
  const hours = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  return t('reset.in', { time: d ? t('time.days_hours', { d, h: hours }) : hours ? t('time.hours_minutes', { h: hours, m }) : t('time.minutes', { n: m }) });
}

// A subscription window's name as the desktop gives it: Claude's weekly and
// 5-hour windows by name, any other as it came.
const WINDOW_NAMES = { week: () => t('usage.window.week'), '7d': () => t('usage.window.week'), '5h': () => t('usage.window.five_hours') };
const windowName = (label) => (Object.hasOwn(WINDOW_NAMES, label) ? WINDOW_NAMES[label]() : label);

export function usageRows(data) {
  return (Array.isArray(data?.providers) ? data.providers : []).map((p) => ({
    provider: String(p.provider || ''),
    plan: typeof p.plan === 'string' ? p.plan : '',
    status: String(p.status || ''),
    fetchedAt: p.fetchedAt,
    limits: (Array.isArray(p.limits) ? p.limits : []).map((l) => ({
      name: String(l.name || ''),
      reached: l.limitReached === true,
      windows: (Array.isArray(l.windows) ? l.windows : []).map((w) => ({
        label: windowName(String(w.label || '')),
        percent: Math.max(0, Math.min(100, Number(w.usedPercent) || 0)),
        reset: resetText(w.resetAt),
      })),
    })),
  }));
}

const PROVIDER_NAMES = { anthropic: 'Claude', openai: 'OpenAI', 'openai-codex': 'ChatGPT (Codex)', google: 'Gemini', 'google-gemini-cli': 'Gemini CLI', 'github-copilot': 'GitHub Copilot', xai: 'Grok' };

function statsScreen() {
  const body = h('div', { class: 'scroll' });
  const asked = new Map(); // machine id -> {loading, error, usage, stats, session}
  let left = false;
  screen.replaceChildren(navbar(t('screen.stats')), h('main', {}, body));

  async function load(machine, refresh = false) {
    const session = (machine.sessions || []).find((x) => x.state === 'working') || (machine.sessions || [])[0];
    if (!session) return;
    const entry = { loading: true, error: '', usage: asked.get(machine.id)?.usage || null, stats: asked.get(machine.id)?.stats || null, session: session.id };
    asked.set(machine.id, entry);
    draw();
    try {
      if (refresh) await desktop(machine.id, session.id, 'refresh_subscription_usage', {});
      entry.usage = usageRows(await desktop(machine.id, session.id, 'get_subscription_usage', {}));
      entry.stats = await desktop(machine.id, session.id, 'get_usage_stats', {}).catch(() => null);
    } catch (error) {
      entry.error = error.message;
    }
    entry.loading = false;
    if (!left) draw();
  }

  function usageCard(p) {
    return h('section', { class: 'usage' },
      h('h3', {}, PROVIDER_NAMES[p.provider] || p.provider, p.plan ? h('span', { class: 'tag' }, p.plan) : null),
      p.status && !/^(ok|ready|fresh)$/i.test(p.status) ? h('p', { class: 'line warn' }, p.status) : null,
      p.limits.map((l) => h('div', { class: 'limit' },
        (l.name && l.name !== (PROVIDER_NAMES[p.provider] || p.provider)) || l.reached
          ? h('p', { class: 'lname' }, l.name, l.reached ? h('span', { class: 'tag bad' }, t('usage.limit_reached')) : null) : null,
        l.windows.map((w) => h('div', { class: 'win' },
          h('div', { class: 'wl' }, h('span', {}, w.label), h('b', {}, t('usage.used', { percent: Math.round(w.percent) }))),
          h('div', { class: `meter${w.percent >= 90 ? ' bad' : w.percent >= 70 ? ' warn' : ''}`, role: 'meter', 'aria-valuenow': String(Math.round(w.percent)), 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-label': t('usage.window_used', { label: w.label }) }, h('span', { style: `width:${w.percent}%` })),
          w.reset ? h('p', { class: 'meta' }, t('usage.left', { left: Math.round(100 - w.percent), reset: w.reset })) : null)))));
  }

  function statsCard(stats) {
    const totals = stats?.totals;
    if (!totals || typeof totals !== 'object') return null;
    const row = (k, v) => h('div', { class: 'kv' }, h('span', {}, k), h('b', {}, v));
    const days = Array.isArray(stats.byDay) ? stats.byDay.slice(-14) : [];
    const most = Math.max(1, ...days.map((d) => Number(d.tokens) || 0));
    const models = Array.isArray(stats.byModel) ? stats.byModel.slice(0, 6) : [];
    return h('section', { class: 'usage' },
      h('h3', {}, stats.range === 'all' ? t('usage.project_ever') : t('usage.project_range', { range: stats.range || '7d' })),
      h('div', { class: 'kvs' },
        row(t('stats.cost'), money(Number(totals.cost)) || '$0'),
        row(t('usage.tokens'), count(totals.totalTokens)),
        row(t('usage.input_output'), `${count(totals.inputTokens)} · ${count(totals.outputTokens)}`),
        row(t('usage.cache'), `${count(totals.cacheReadTokens)} · ${count(totals.cacheWriteTokens)}`),
        row(t('usage.sessions_messages'), `${count(totals.sessions)} · ${count(totals.messages)}`)),
      days.length ? h('div', { class: 'days', role: 'img', 'aria-label': t('usage.by_day') }, days.map((d) => h('span', { class: 'day', title: t('usage.day', { day: d.day, tokens: count(d.tokens) }), style: `height:${Math.max(4, ((Number(d.tokens) || 0) / most) * 100)}%` }))) : null,
      models.length ? h('ul', { class: 'models' }, models.map((m) => h('li', {}, h('span', {}, m.model), h('b', {}, `${Math.round((Number(m.share) || 0) > 1 ? Number(m.share) : (Number(m.share) || 0) * 100)}% · ${money(Number(m.cost)) || count(m.tokens)}`)))) : null);
  }

  function draw() {
    if (!state.machines) {
      refill(body, h('p', { class: 'loading', role: 'status' }, icon('spin', 'spin'), t('common.loading')));
      return;
    }
    refill(body, state.machines.map((machine) => {
      const entry = asked.get(machine.id);
      const sessions = machine.sessions || [];
      let content;
      if (machine.status !== 'connected') content = h('p', { class: 'hint' }, unreachableText(machine));
      else if (!sessions.length) content = h('p', { class: 'hint' }, t('usage.open_session'));
      else if (!entry || (entry.loading && !entry.usage)) content = h('p', { class: 'loading', role: 'status' }, icon('spin', 'spin'), t('usage.reading'));
      else if (entry.error && !entry.usage) content = [h('p', { class: 'err' }, entry.error), h('button', { class: 'btn sec small', type: 'button', onclick: () => load(machine) }, t('common.try_again'))];
      else {
        content = [
          entry.usage.length ? entry.usage.map(usageCard) : h('p', { class: 'hint' }, t('usage.none')),
          statsCard(entry.stats),
          h('button', { class: 'btn sec small', type: 'button', disabled: entry.loading, onclick: () => load(machine, true) }, entry.loading ? t('usage.refreshing') : t('usage.refresh')),
        ];
      }
      return [h('h2', { class: 'label eyebrow' }, icon(osIcon(machine.os)), ' ', machine.name), h('div', { class: 'sgroup stats' }, content)];
    }));
    for (const machine of state.machines) {
      if (machine.status === 'connected' && machine.sessions?.length && !asked.has(machine.id)) load(machine);
    }
  }
  draw();
  return { machines: draw, leave() { left = true; } };
}

// ---------------------------------------------------------------------------
// The language: the one chosen on this phone, else the phone's own

// The choice made this visit (`auto`, `en`, `es`), which holds when the
// phone's storage could not keep it; null until one is made.
let chosen = null;
const phoneStorage = () => globalThis.localStorage;

// Show the client's texts in the language chosen, and tell the page
// (`<html lang>`).
function applyLanguage() {
  const languages = phoneLanguages(globalThis.navigator);
  setLanguage(pickLanguage(chosen ?? readChoice(phoneStorage), languages), languages);
  const root = globalThis.document?.documentElement;
  if (root) root.lang = language();
}

// Keep `choice` on this phone and draw what is on the screen again in it,
// without a reload; the focus stays on the choice.
function chooseLanguage(choice) {
  chosen = choice;
  saveChoice(phoneStorage, choice);
  applyLanguage();
  route();
  screen.querySelector(`[data-key="lang-${choice}"]`)?.focus();
}

const LANGUAGES = [['auto', () => t('language.auto')], ['en', () => t('language.en')], ['es', () => t('language.es')]];

// ---------------------------------------------------------------------------
// Settings: the language, the host and its machines, and notifications

function settingsScreen() {
  const body = h('div', { class: 'scroll' });
  screen.replaceChildren(navbar(t('screen.settings')), h('main', {}, body));
  // The language: automatic (the phone's), English or Spanish.
  const languagePart = () => {
    const current = chosen ?? readChoice(phoneStorage);
    return [
      h('h2', { class: 'label eyebrow', id: 'language' }, t('settings.language')),
      h('ul', { class: 'opts', role: 'radiogroup', 'aria-labelledby': 'language' }, LANGUAGES.map(([id, label]) => h('li', {}, h('button', {
        class: 'opt compact', type: 'button', role: 'radio', 'aria-checked': String(id === current), 'data-key': `lang-${id}`,
        onclick: () => chooseLanguage(id),
      }, h('span', { class: 'oi' }, icon('globe')), h('span', { class: 'ol' }, h('b', {}, label())), h('span', { class: 'radio' }))))),
      h('p', { class: 'hint' }, t('settings.language_hint')),
    ];
  };
  const draw = () => {
    if (!state.machines) {
      refill(body, [languagePart(), h('p', { class: 'loading', role: 'status' }, icon('spin', 'spin'), t('common.loading'))]);
      return;
    }
    const host = hostMachine();
    const row = (machine) => {
      const status = machineStatus(machine);
      return h('div', { class: 'srow' },
        h('span', { class: 'ci' }, icon(osIcon(machine.os))),
        h('b', {}, machine.name, machine.host ? h('span', { class: 'tag' }, t('machine.host')) : null),
        h('span', { class: 'd' }, [osName(machine.os), sessionCounts(machine)].filter(Boolean).join(' · ')),
        h('span', { class: `st ${status.tone}` }, icon(status.icon, status.tone === 'wait' ? 'spin' : ''), status.tone === 'off' ? t('machine.unreachable') : status.text));
    };
    refill(body, [
      languagePart(),
      h('h2', { class: 'label eyebrow' }, t('machine.host')),
      h('div', { class: 'sgroup' }, host
        ? h('div', { class: 'srow' }, h('span', { class: 'ci' }, icon('server')), h('b', {}, host.name), h('span', { class: 'd' }, t('settings.host_role')))
        : h('p', { class: 'hint' }, t('settings.host_unnamed'))),
      h('h2', { class: 'label eyebrow' }, t('screen.machines')),
      h('div', { class: 'sgroup' }, state.machines.length
        ? state.machines.map(row)
        : h('p', { class: 'hint' }, t('machines.none'))),
      h('h2', { class: 'label eyebrow' }, t('settings.notifications')),
      notes,
    ]);
  };
  // Notifications on this phone: the host pushes a session's title and
  // state when it needs you, stops with an error or finishes.
  const notes = h('div', { class: 'sgroup' });
  const push = { status: null, busy: false, error: '', note: '' };
  async function readPush() {
    try {
      push.status = await pushStatus();
    } catch (error) {
      push.status = { supported: true, error: error.message };
    }
    drawNotes();
  }
  async function act(fn) {
    push.busy = true;
    push.error = '';
    push.note = '';
    drawNotes();
    try {
      push.note = (await fn()) || '';
    } catch (error) {
      push.error = error.message;
    }
    push.busy = false;
    await readPush();
  }
  function drawNotes() {
    const st = push.status;
    if (!st) {
      refill(notes, h('p', { class: 'loading', role: 'status' }, icon('spin', 'spin'), t('push.checking')));
      return;
    }
    if (!st.supported) {
      refill(notes, h('p', { class: 'hint' }, t('push.unsupported')));
      return;
    }
    const on = Boolean(st.subscribed);
    refill(notes, [
      h('button', { class: 'srow', type: 'button', role: 'switch', 'aria-checked': String(on), disabled: push.busy, 'data-key': 'push',
        onclick: () => act(on ? pushOff : pushOn) },
      h('span', { class: 'ci' }, icon('bell')),
      h('b', {}, t('push.notify')),
      h('span', { class: 'd' }, st.permission === 'denied' ? t('push.blocked') : t('push.hint')),
      h('span', { class: `toggle${on ? ' on' : ''}`, 'aria-hidden': 'true' })),
      on ? h('button', { class: 'btn sec small', type: 'button', disabled: push.busy, onclick: () => act(pushTest) }, t('push.test')) : null,
      push.note ? h('p', { class: 'hint', role: 'status' }, push.note) : null,
      push.error || st.error ? h('p', { class: 'err', role: 'alert' }, push.error || st.error) : null,
    ]);
  }
  draw();
  readPush();
  return { machines: draw };
}

// The base64url `key` as the bytes `subscribe` takes.
function keyBytes(key) {
  const text = atob(key.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (key.length % 4)) % 4));
  return Uint8Array.from(text, (c) => c.charCodeAt(0));
}

function pushReady() {
  return 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window && window.isSecureContext;
}

// Whether this phone is subscribed with the host's current key.
async function pushStatus() {
  if (!pushReady()) return { supported: false };
  const registration = await navigator.serviceWorker.ready;
  const subscription = await registration.pushManager.getSubscription();
  const info = await request(`api/push${subscription ? `?endpoint=${encodeURIComponent(subscription.endpoint)}` : ''}`);
  return { supported: true, permission: Notification.permission, subscription, key: info.key, subscribed: Boolean(subscription && info.subscribed) };
}

async function pushOn() {
  const permission = await Notification.requestPermission();
  if (permission !== 'granted') throw new Error(t('push.denied'));
  const { key } = await request('api/push');
  const registration = await navigator.serviceWorker.ready;
  const wanted = keyBytes(key);
  let subscription = await registration.pushManager.getSubscription();
  const current = subscription?.options?.applicationServerKey;
  // A subscription made for another host key can't be used: start over.
  if (subscription && current && !new Uint8Array(current).every((b, i) => b === wanted[i])) {
    await subscription.unsubscribe();
    subscription = null;
  }
  subscription ||= await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: wanted });
  await request('api/push', { subscribe: subscription.toJSON() });
  return t('push.on');
}

async function pushOff() {
  const registration = await navigator.serviceWorker.ready;
  const subscription = await registration.pushManager.getSubscription();
  if (subscription) {
    await request('api/push', { unsubscribe: subscription.endpoint });
    await subscription.unsubscribe();
  }
  return t('push.off');
}

async function pushTest() {
  const registration = await navigator.serviceWorker.ready;
  const subscription = await registration.pushManager.getSubscription();
  if (!subscription) throw new Error(t('push.not_subscribed'));
  await request('api/push', { test: subscription.endpoint });
  return t('push.sent');
}

// ---------------------------------------------------------------------------
// Keyboard on iOS

// The keyboard on iOS. Older versions keep the layout at full height when it
// opens and pan the visible area instead: the app follows the visible area,
// its offset and its height. Newer ones shrink the layout for the keyboard,
// but then report a visible area shorter than what the screen shows and pan
// the page by the difference, past the end of the layout, where nothing is
// drawn: the app fills the layout from its top (`pinned`) and the page is
// slid back, as a finger would.
// `layout`: its height now and the tallest it has been at this width.
// `follow`: sliding back did not hold, so the visible area after all.
// While pinch-zoomed the visible area is not the screen, so null.
const KEYBOARD_MIN = 120;
const SLIDE_GAP = 250;
const SLIDE_LIMIT = 12;
const SETTLE = [300, 600, 1000];

export function appBox(viewport, layout, follow = false) {
  if (!viewport || Math.abs(viewport.scale - 1) > 0.01) return null;
  const pinned = !follow && !!layout && layout.height < layout.full - KEYBOARD_MIN;
  if (pinned) return { top: 0, height: layout.height, pinned };
  return { top: Math.max(0, Math.round(viewport.offsetTop)), height: Math.floor(viewport.height), pinned };
}

function fitViewport() {
  const viewport = window.visualViewport;
  if (!viewport) return;
  const root = document.documentElement;
  let width = 0;
  let full = 0;
  let follow = false;
  let slides = 0;
  let slidAt = -Infinity;
  let retry = false;
  const typing = () => {
    const focused = document.activeElement;
    return !!focused && (['TEXTAREA', 'INPUT', 'SELECT', 'IFRAME'].includes(focused.tagName) || focused.isContentEditable);
  };
  const fit = () => {
    const height = root.clientHeight;
    // A rotation starts over: the tallest layout belongs to one width.
    if (root.clientWidth !== width) {
      width = root.clientWidth;
      full = 0;
    }
    full = Math.max(full, height);
    const box = appBox(viewport, { height, full }, follow);
    if (!box) return;
    // With the keyboard up, the bottom of the screen is the keyboard's: no
    // room kept for the home indicator.
    root.classList.toggle('keyboard', Math.min(height, Math.floor(viewport.height)) < full - KEYBOARD_MIN);
    root.style.setProperty('--app-top', `${box.top}px`);
    root.style.setProperty('--app-height', `${box.height}px`);
    if (box.pinned && typing() && (viewport.offsetTop > 0.5 || window.scrollY > 0.5)) slideBack();
  };
  // One slide is enough where this was measured. Should a system pan again
  // each time, a few spaced tries, then the visible area is followed instead.
  const slideBack = () => {
    const wait = slidAt + SLIDE_GAP - Date.now();
    if (wait > 0) {
      if (retry) return;
      retry = true;
      setTimeout(() => {
        retry = false;
        fit();
      }, wait);
      return;
    }
    if (slides >= SLIDE_LIMIT) {
      follow = true;
      fit();
      return;
    }
    slides += 1;
    slidAt = Date.now();
    window.scrollTo(0, 0);
  };
  viewport.addEventListener('resize', fit);
  viewport.addEventListener('scroll', fit);
  // The layout can settle after the visible area's last event, and after
  // its own: a resize can read a layout still changing (turned upright, the
  // height it had on its side), so a few more looks as it settles.
  window.addEventListener('resize', () => {
    fit();
    for (const wait of SETTLE) setTimeout(fit, wait);
  });
  // Each field starts over. The keyboard can settle with no event at all, so
  // a few more looks while it opens.
  document.addEventListener('focusin', () => {
    slides = 0;
    follow = false;
    fit();
    for (const wait of SETTLE) setTimeout(fit, wait);
  });
  // The keyboard gone, put the page back where it started; never while typing.
  document.addEventListener('focusout', () => {
    setTimeout(() => {
      if (typing()) return;
      window.scrollTo(0, 0);
      fit();
    }, 150);
  });
  fit();
}

// ---------------------------------------------------------------------------

function boot() {
  fitViewport();
  applyLanguage();
  events = openEvents();
  for (const name of ['online', 'focus']) window.addEventListener(name, reviveAll);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') reviveAll();
  });
  window.addEventListener('hashchange', route);
  route();
  if ('serviceWorker' in navigator && window.isSecureContext) {
    navigator.serviceWorker.register('sw.js').catch(() => {});
    // A notification tapped while the app is open opens its session here.
    navigator.serviceWorker.addEventListener('message', (event) => {
      if (typeof event.data?.open === 'string') location.href = event.data.open;
    });
  }
}

if (globalThis.document) boot();
