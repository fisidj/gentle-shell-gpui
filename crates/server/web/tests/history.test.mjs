// The History tool of the tool drawer: the past conversations of the
// session's project, resumed in the session after a confirmation, driven
// through the same fake page and host as the other screens (harness.mjs):
// `node --test crates/server/web/tests/*.mjs`.
import test from 'node:test';
import assert from 'node:assert/strict';
import { page, MODELS, Refusal } from './harness.mjs';

const INHERITED = { kind: 'inherited', profile: null, origin: null };
const HOUR_AGO = Date.now() - 3_600_000;

// A saved session as `list_sessions` lists it.
const entry = (id, extra = {}) => ({ id, modified: HOUR_AGO, messageCount: 4, firstMessage: `About ${id}`, project: 'w', current: false, ...extra });
const ENTRIES = [entry('s1', { name: 'Phone parity', current: true }), entry('s2'), entry('s3', { messageCount: 1 })];

// The project's conversations, newest first, in pages of `size` (or the
// `limit` asked for) after an opaque cursor, as the extension pages them.
function project(entries, size = 2) {
  return (params) => {
    const from = params.cursor ? Number(params.cursor.slice(1)) : 0;
    const to = from + (params.limit ?? size);
    return { sessions: entries.slice(from, to), ...(to < entries.length ? { nextCursor: `@${to}` } : {}) };
  };
}

// A conversation on session `s`, its snapshot loaded and its reads landed.
async function conversation(host = {}, messages = [{ role: 'user', content: 'The question of now' }]) {
  const p = page({ model: MODELS.mythos, binding: INHERITED, ...host });
  p.snapshot({ state: { model: MODELS.opus }, messages });
  await p.settle();
  return p;
}

const drawer = (p) => p.screen.find((e) => e.attrs.id === 'drawer-right');
const isOpen = (p) => drawer(p).className.split(/\s+/).includes('open') && !drawer(p).hasAttribute('inert');
const named = (el, text) => el.find((e) => (e.tag === 'button' || e.tag === 'a') && e.textContent === text);
const tools = (p) => drawer(p).find((e) => e.tag === 'nav').children.map((e) => e.textContent);
const disabled = (el) => 'disabled' in el.attrs;
async function openTools(p) {
  await p.tap(p.screen.find((e) => e.tag === 'button' && e.attrs['aria-controls'] === 'drawer-right'));
}
async function openHistory(p, title = 'History') {
  await openTools(p);
  await p.tap(named(drawer(p), title));
}
// The panel's rows, each as its title and its line under it, its button, and
// the confirmation open under it.
const list = (p) => drawer(p).find((e) => e.tag === 'ul' && e.className.split(/\s+/).includes('hist'));
const rows = (p) => list(p).children.map((li) => {
  const ol = li.children[0].find((e) => e.className === 'ol');
  return [ol.children[0].textContent, ol.children[1].textContent];
});
const rowButton = (p, title) => list(p).children.map((li) => li.children[0]).find((b) => b.find((e) => e.tag === 'b').textContent === title);
const confirmation = (p) => drawer(p).find((e) => e.className === 'confirm');
const note = (p) => drawer(p).find((e) => e.className === 'note')?.textContent;
const reads = (p) => p.sent.filter((r) => r.method === 'list_sessions').map((r) => r.params);
const switches = (p) => p.sent.filter((r) => r.method === 'switch_session').map((r) => r.params);

test('the History tool lists the project’s past conversations, the current one marked, and Load more reads the next page through its cursor', async () => {
  const p = await conversation({ sessions: project(ENTRIES) });
  await openTools(p);
  assert.deepEqual(tools(p), ['Changes', 'Files', 'Git', 'Subagents', 'Background processes', 'Plan', 'Session', 'History', 'Stats', 'Profiles', 'Settings']);
  await p.tap(named(drawer(p), 'History'));
  assert.equal(drawer(p).attrs['aria-label'], 'History');
  assert.deepEqual(rows(p), [
    ['Phone parity', 'This conversation · 1h ago · 4 messages'],
    ['About s2', '1h ago · 4 messages'],
  ]);
  const current = rowButton(p, 'Phone parity');
  assert.equal(current.attrs['aria-current'], 'true');
  assert.equal(disabled(current), true, 'the conversation open now is not resumed again');
  assert.equal(disabled(rowButton(p, 'About s2')), false);
  await p.tap(named(drawer(p), 'Load more'));
  assert.deepEqual(rows(p).map((row) => row[0]), ['Phone parity', 'About s2', 'About s3']);
  assert.equal(rows(p)[2][1], '1h ago · 1 message');
  assert.equal(named(drawer(p), 'Load more'), null, 'the last page has no cursor');
  // Asked once to know the tool is offered, then page by page: the project's only.
  assert.deepEqual(reads(p), [{ scope: 'project', limit: 1 }, { scope: 'project' }, { scope: 'project', cursor: '@2' }]);
  assert.deepEqual(switches(p), []);
  assert.deepEqual(p.errors(), []);
});

test('a past conversation asks before it is resumed, and Cancel sends nothing', async () => {
  const p = await conversation({ sessions: project(ENTRIES), switched: { id: 's2', changed: true } });
  await openHistory(p);
  await p.tap(rowButton(p, 'About s2'));
  assert.equal(rowButton(p, 'About s2').attrs['aria-expanded'], 'true');
  assert.equal(confirmation(p).find((e) => e.tag === 'p').textContent,
    'Resume “About s2” in this session? It takes the place of the conversation open now, here and on the computer if it shows this session.');
  assert.deepEqual(confirmation(p).find((e) => e.className === 'acts').children.map((b) => b.textContent), ['Cancel', 'Resume']);
  await p.tap(named(confirmation(p), 'Cancel'));
  assert.equal(confirmation(p), null);
  assert.equal(rowButton(p, 'About s2').attrs['aria-expanded'], 'false');
  assert.equal(p.document.activeElement, rowButton(p, 'About s2'), 'the focus goes back to the row');
  assert.deepEqual(switches(p), []);
  assert.equal(isOpen(p), true);
  assert.deepEqual(p.seen().transcript, ['you: The question of now']);
});

test('Resume sends exactly the id; while it is on its way the panel and Send wait; once it changed, the session is read anew and the drawer closes', async () => {
  let answer;
  const p = await conversation({ sessions: project(ENTRIES), switched: new Promise((resolve) => { answer = resolve; }) });
  await openHistory(p);
  await p.tap(rowButton(p, 'About s2'));
  await p.tap(named(confirmation(p), 'Resume'));
  assert.deepEqual(switches(p), [{ id: 's2' }]);
  // Nothing else can be tapped meanwhile, and the composer waits too.
  for (const title of ['Phone parity', 'About s2']) assert.equal(disabled(rowButton(p, title)), true, title);
  assert.equal(disabled(named(drawer(p), 'Load more')), true);
  for (const button of confirmation(p).find((e) => e.className === 'acts').children) assert.equal(disabled(button), true, button.textContent);
  assert.ok(named(confirmation(p), 'Resuming…'));
  assert.equal(p.seen().send, 'blocked');
  await p.tap(rowButton(p, 'About s2'));
  assert.deepEqual(switches(p), [{ id: 's2' }], 'tapped twice, sent once');
  answer({ id: 's2', changed: true, cancelled: false });
  await p.settle();
  assert.equal(p.reopens.length, 1, 'the session stream opens anew for a fresh snapshot');
  assert.equal(isOpen(p), false);
  assert.equal(p.seen().send, 'open');
  // The snapshot the stream gives replaces the conversation.
  p.snapshot({ state: { model: MODELS.opus }, messages: [{ role: 'user', content: 'An earlier question' }] });
  await p.settle();
  assert.deepEqual(p.seen().transcript, ['you: An earlier question']);
  assert.deepEqual(p.errors(), []);
});

test('a switch that changed nothing leaves the conversation as it is, with a short note: cancelled, or already the one open', async () => {
  for (const [switched, said] of [
    [{ id: 's2', changed: false, cancelled: true }, 'The switch was cancelled; this conversation stays.'],
    [{ id: 's2', changed: false }, 'That conversation is already the one open; nothing changed.'],
  ]) {
    const p = await conversation({ sessions: project(ENTRIES), switched });
    await openHistory(p);
    await p.tap(rowButton(p, 'About s2'));
    await p.tap(named(confirmation(p), 'Resume'));
    assert.equal(note(p), said);
    assert.equal(p.reopens.length, 0);
    assert.equal(isOpen(p), true);
    assert.equal(confirmation(p), null);
    assert.equal(rows(p).length, 2, 'the list stays');
    assert.equal(disabled(rowButton(p, 'About s2')), false);
    assert.equal(p.seen().send, 'open');
    assert.deepEqual(p.seen().transcript, ['you: The question of now']);
    assert.deepEqual(p.errors(), []);
  }
});

test('a switch the extension refuses shows its message and keeps the list; a page that fails keeps the rows shown', async () => {
  const p = await conversation({ sessions: project(ENTRIES), switched: new Refusal('session_switching', 'Another session switch is in progress.') });
  await openHistory(p);
  await p.tap(rowButton(p, 'About s2'));
  await p.tap(named(confirmation(p), 'Resume'));
  assert.deepEqual(p.errors(), ['Another session switch is in progress.']);
  assert.equal(p.reopens.length, 0);
  assert.equal(isOpen(p), true);
  assert.equal(rows(p).length, 2);
  assert.equal(p.seen().send, 'open');
  // The next page fails: what was shown stays, with why, and Load more is
  // there to try again.
  p.context.fetch = ((fetch) => async (url, init) => {
    if (JSON.parse(init.body).method === 'list_sessions') throw new TypeError('offline');
    return fetch(url, init);
  })(p.context.fetch);
  await p.tap(named(drawer(p), 'Load more'));
  assert.equal(rows(p).length, 2);
  assert.match(p.errors().at(-1), /^Couldn't reach the host\. /);
  assert.ok(named(drawer(p), 'Load more'));
});

test('the first page that fails says why in the panel', async () => {
  const p = await conversation({ sessions: (params) => (params.limit === 1 ? project(ENTRIES)(params) : new Refusal('internal_error', 'Could not read the sessions.')) });
  await openHistory(p);
  assert.deepEqual(p.errors(), ['Could not read the sessions.']);
  assert.equal(list(p), null);
});

test('a Gentle Shell too old for the history keeps the tool in its place, greyed out, asked once', async () => {
  const p = await conversation();
  await openTools(p);
  assert.deepEqual(tools(p), ['Changes', 'Files', 'Git', 'Subagents', 'Background processes', 'Plan', 'Session', 'History', 'Stats', 'Profiles', 'Settings']);
  assert.equal(disabled(named(drawer(p), 'History')), true);
  await p.key('Escape');
  await openTools(p);
  assert.deepEqual(tools(p), ['Changes', 'Files', 'Git', 'Subagents', 'Background processes', 'Plan', 'Session', 'History', 'Stats', 'Profiles', 'Settings']);
  assert.equal(disabled(named(drawer(p), 'History')), true);
  assert.deepEqual(reads(p), [{ scope: 'project', limit: 1 }]);
  assert.deepEqual(p.errors(), []);
});

test('in Spanish the History tool, its rows, the confirmation and the notes read in Spanish', async () => {
  const p = await conversation({ language: 'es', sessions: project(ENTRIES), switched: { id: 's2', changed: false, cancelled: true } });
  await openTools(p);
  assert.deepEqual(tools(p), ['Cambios', 'Archivos', 'Git', 'Subagentes', 'Procesos en segundo plano', 'Tareas', 'Sesión', 'Historial', 'Estadísticas', 'Perfiles', 'Configuración']);
  await p.tap(named(drawer(p), 'Historial'));
  assert.equal(drawer(p).attrs['aria-label'], 'Historial');
  assert.deepEqual(rows(p), [
    ['Phone parity', 'Esta conversación · hace 1 h · 4 mensajes'],
    ['About s2', 'hace 1 h · 4 mensajes'],
  ]);
  assert.ok(named(drawer(p), 'Cargar más'));
  await p.tap(rowButton(p, 'About s2'));
  assert.equal(confirmation(p).find((e) => e.tag === 'p').textContent,
    '¿Retomar “About s2” en esta sesión? Ocupa el lugar de la conversación abierta ahora, aquí y en la computadora si muestra esta sesión.');
  assert.deepEqual(confirmation(p).find((e) => e.className === 'acts').children.map((b) => b.textContent), ['Cancelar', 'Retomar']);
  await p.tap(named(confirmation(p), 'Retomar'));
  assert.equal(note(p), 'Se canceló el cambio; esta conversación se queda.');
});
