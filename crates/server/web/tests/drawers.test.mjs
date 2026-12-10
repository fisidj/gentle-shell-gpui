// The conversation's two drawers, the desktop's rails on the phone, driven
// through the same fake page and host as conversation.test.mjs (harness.mjs):
// `node --test crates/server/web/tests/*.mjs`.
import test from 'node:test';
import assert from 'node:assert/strict';
import { page, MODELS, ServerRefusal } from './harness.mjs';

const INHERITED = { kind: 'inherited', profile: null, origin: null };

// A conversation on session `s`, its snapshot loaded and its reads landed.
async function conversation(host = {}, messages = []) {
  const p = page({ model: MODELS.mythos, binding: INHERITED, ...host });
  p.snapshot({ state: { model: MODELS.opus }, messages });
  await p.settle();
  return p;
}

const classes = (el) => el.className.split(/\s+/);
// The header's button for the drawer on `side`, the drawer, and whether it is
// open: shown and not inert.
const toggle = (p, side) => p.screen.find((e) => e.tag === 'button' && e.attrs['aria-controls'] === `drawer-${side}`);
const drawer = (p, side) => p.screen.find((e) => e.attrs.id === `drawer-${side}`);
const isOpen = (p, side) => classes(drawer(p, side)).includes('open') && !drawer(p, side).hasAttribute('inert');
const scrim = (p) => p.screen.find((e) => classes(e).includes('scrim'));
// Whether what the drawers cover (the header and the conversation panel) is inert.
const covered = (p) => ['convhead', 'panel'].map((c) => p.screen.find((e) => classes(e)[0] === c).hasAttribute('inert'));
// A button or link in `el` that reads `text`, or is labelled `label`.
const named = (el, text) => el.find((e) => (e.tag === 'button' || e.tag === 'a') && e.textContent === text);
const labelled = (el, label) => el.find((e) => (e.tag === 'button' || e.tag === 'a') && e.attrs['aria-label'] === label);
const heading = (el) => el.find((e) => e.tag === 'h2');
const sheets = (p) => p.app.find((e) => classes(e).includes('sheet-back'));
const focusIn = (p, el) => Boolean(p.document.activeElement) && el.contains(p.document.activeElement);

test('in Spanish the drawers, their tools and the way back read in Spanish', async () => {
  const p = await conversation({ language: 'es' });
  await p.tap(toggle(p, 'left'));
  const left = drawer(p, 'left');
  assert.equal(heading(left).textContent, 'Workspaces');
  assert.deepEqual(left.find((e) => e.className === 'dfoot').children.map((a) => a.textContent), ['Bandeja', 'Nueva sesión', 'Estadísticas', 'Configuración']);
  assert.equal(left.find((e) => e.className === 'pcol').textContent, 'w1 sesión');
  assert.equal(left.find((e) => e.className === 'sw').textContent, 'Abierta');
  assert.equal(labelled(left, 'Cerrar').tag, 'button');
  await p.key('Escape');
  await p.tap(toggle(p, 'right'));
  const right = drawer(p, 'right');
  assert.equal(right.attrs['aria-label'], 'Herramientas');
  assert.deepEqual(right.find((e) => e.tag === 'nav').children.map((e) => e.textContent), ['Cambios', 'Archivos', 'Git', 'Subagentes', 'Procesos en segundo plano', 'Tareas', 'Sesión', 'Historial', 'Estadísticas', 'Perfiles', 'Configuración']);
  await p.tap(named(right, 'Subagentes'));
  assert.equal(right.attrs['aria-label'], 'Subagentes');
  assert.equal(right.find((e) => e.className === 'dback').textContent, 'Herramientas');
  assert.equal(right.find((e) => e.className === 'hint').textContent, 'No hay subagentes en esta sesión.');
  // Its Settings entry opens the Settings screen, in Spanish too.
  await p.back();
  await p.tap(named(right, 'Configuración'));
  assert.equal(p.screen.find((e) => e.tag === 'h1').textContent, 'Configuración');
});

test('each header button opens its drawer as a labelled dialog, sets aria-expanded, and only one drawer is open', async () => {
  const p = await conversation();
  for (const side of ['left', 'right']) {
    assert.equal(toggle(p, side).attrs['aria-expanded'], 'false', side);
    assert.equal(isOpen(p, side), false, side);
  }
  assert.equal(scrim(p).hidden, true);
  await p.tap(toggle(p, 'left'));
  assert.equal(isOpen(p, 'left'), true);
  assert.equal(isOpen(p, 'right'), false);
  assert.equal(toggle(p, 'left').attrs['aria-expanded'], 'true');
  assert.equal(toggle(p, 'right').attrs['aria-expanded'], 'false');
  const left = drawer(p, 'left');
  assert.deepEqual([left.attrs.role, left.attrs['aria-modal'], left.attrs['aria-label']], ['dialog', 'true', 'Workspaces']);
  assert.equal(focusIn(p, left), true, 'the focus moves into the drawer');
  assert.equal(scrim(p).hidden, false);
  assert.deepEqual(covered(p), [true, true]);
  // The other button, under the scrim, opens nothing more.
  await p.tap(toggle(p, 'right'));
  assert.deepEqual([isOpen(p, 'left'), isOpen(p, 'right')], [true, false]);
  await p.key('Escape');
  await p.tap(toggle(p, 'right'));
  assert.deepEqual([isOpen(p, 'left'), isOpen(p, 'right')], [false, true]);
  assert.deepEqual([toggle(p, 'left').attrs['aria-expanded'], toggle(p, 'right').attrs['aria-expanded']], ['false', 'true']);
  assert.equal(drawer(p, 'right').attrs['aria-label'], 'Tools');
  assert.equal(focusIn(p, drawer(p, 'right')), true);
});

test('a scrim tap, Escape and the system Back close the drawer one level at a time and give the focus back to its button', async () => {
  const p = await conversation();
  const closedAgain = (side) => {
    assert.equal(isOpen(p, side), false, side);
    assert.equal(toggle(p, side).attrs['aria-expanded'], 'false', side);
    assert.equal(p.document.activeElement, toggle(p, side), side);
    assert.deepEqual(covered(p), [false, false]);
    assert.equal(scrim(p).hidden, true);
    // Nothing of the drawer is left in the history: Back now leaves the conversation.
    assert.equal(p.history.state, null);
    assert.equal(p.history.at, 0);
  };
  await p.tap(toggle(p, 'left'));
  assert.deepEqual({ ...p.history.state }, { drawer: 'left', tool: null });
  await p.tap(scrim(p));
  closedAgain('left');
  await p.tap(toggle(p, 'right'));
  await p.key('Escape');
  closedAgain('right');
  await p.tap(toggle(p, 'left'));
  await p.back();
  closedAgain('left');
  // A tool: Back and Escape go back to the list first, then close.
  await p.tap(toggle(p, 'right'));
  await p.tap(named(drawer(p, 'right'), 'Subagents'));
  assert.deepEqual({ ...p.history.state }, { drawer: 'right', tool: 'agents' });
  await p.back();
  assert.equal(isOpen(p, 'right'), true);
  assert.equal(drawer(p, 'right').attrs['aria-label'], 'Tools');
  assert.equal(focusIn(p, drawer(p, 'right')), true);
  await p.tap(named(drawer(p, 'right'), 'Subagents'));
  await p.key('Escape');
  assert.equal(drawer(p, 'right').attrs['aria-label'], 'Tools');
  await p.key('Escape');
  closedAgain('right');
  // Close in a tool closes the whole drawer.
  await p.tap(toggle(p, 'right'));
  await p.tap(named(drawer(p, 'right'), 'Changes'));
  await p.tap(labelled(drawer(p, 'right'), 'Close'));
  closedAgain('right');
});

test('the workspace drawer lists the sessions by project with their state and count, and a tapped session opens and closes the drawer', async () => {
  const p = await conversation();
  p.state.machines = [{ id: 'm', name: 'pc', status: 'connected', sessions: [
    { id: 's', title: 'T', cwd: 'E:\\Work\\gentle-shell-gpui', state: 'idle' },
    { id: 's2', title: 'Release notes', cwd: 'E:\\Work\\gentle-shell-gpui', state: 'waiting' },
    { id: 's3', title: 'Pricing page', cwd: 'E:\\Work\\event-dashboard', state: 'working' },
  ] }];
  p.view.machines();
  await p.settle();
  await p.tap(toggle(p, 'left'));
  const left = drawer(p, 'left');
  // One group per project folder: its badge, its name and its count; the
  // current one marked.
  const groups = [];
  left.find((e) => {
    if (classes(e).includes('proj')) groups.push(e);
    return false;
  });
  const shape = groups.map((g) => ({
    badge: g.find((e) => classes(e).includes('tile')).textContent,
    name: g.find((e) => e.tag === 'b').textContent,
    count: g.find((e) => classes(e).includes('meta')).textContent,
    current: g.attrs['aria-current'] === 'true',
    sessions: g.find((e) => e.tag === 'ul').children.map((li) => {
      const a = li.children[0];
      return [a.attrs.href, a.textContent, a.attrs['aria-current'] || '', classes(a).includes('need')];
    }),
  }));
  assert.deepEqual(shape, [
    { badge: 'GS', name: 'gentle-shell-gpui', count: '2 sessions', current: true, sessions: [['#/s/m/s', 'TOpen', 'page', false], ['#/s/m/s2', 'Release notesNeeds you', '', true]] },
    { badge: 'ED', name: 'event-dashboard', count: '1 session', current: false, sessions: [['#/s/m/s3', 'Pricing pageWorking', '', false]] },
  ]);
  // The Inbox's and the Machines screen's entries.
  for (const [text, href] of [['Inbox', '#/'], ['New session', '#/machines'], ['Stats', '#/stats'], ['Settings', '#/settings']]) {
    assert.equal(named(left, text)?.attrs.href, href, text);
  }
  // The current session only closes the drawer.
  await p.tap(named(left, 'TOpen'));
  assert.equal(isOpen(p, 'left'), false);
  assert.equal(p.location.hash, '#/s/m/s');
  // Another opens in place of the drawer's entry: Back comes back here.
  await p.tap(toggle(p, 'left'));
  await p.tap(named(drawer(p, 'left'), 'Pricing pageWorking'));
  assert.equal(p.location.hash, '#/s/m/s3');
  assert.deepEqual(p.history.entries, [{ state: null, url: '#/s/m/s' }, { state: null, url: '#/s/m/s3' }]);
  assert.equal(p.screen.find((e) => e.tag === 'h1').textContent, 'Pricing page');
  assert.equal(isOpen(p, 'left'), false);
});

// The workspace drawer's groups as read: the badge's classes, icon and
// letters, the name, the count, whether it holds the session open here, and
// its sessions' links.
const projects = (p) => {
  const groups = [];
  drawer(p, 'left').find((e) => {
    if (classes(e).includes('proj')) groups.push(e);
    return false;
  });
  return groups.map((g) => {
    const tile = g.find((e) => classes(e).includes('tile'));
    return {
      tile: classes(tile),
      badge: tile.textContent,
      icon: tile.find((e) => e.tag === 'svg')?.attrs['data-icon'] || null,
      name: g.find((e) => e.tag === 'b').textContent,
      count: g.find((e) => classes(e).includes('meta')).textContent,
      current: g.attrs['aria-current'] === 'true',
      sessions: g.find((e) => e.tag === 'ul').children.map((li) => li.children[0].attrs.href),
    };
  });
};

// This computer's sessions: two in the gentle-shell-gpui workspace's folder
// (one deeper, spelled otherwise), one in a folder no workspace holds, and
// two in another such folder (one written with a trailing `\`).
const DESK = [{ id: 'm', name: 'pc', os: 'windows', status: 'connected', sessions: [
  { id: 's', title: 'T', cwd: 'e:\\work\\gentle-shell-gpui\\crates', state: 'idle' },
  { id: 's2', title: 'Release notes', cwd: 'E:\\Work\\gentle-shell-gpui', state: 'waiting' },
  { id: 's3', title: 'Pricing page', cwd: 'E:\\Work\\event-dashboard', state: 'working' },
  { id: 's4', title: 'Short', cwd: 'E:\\Work\\ANIMATRONIC VIDEO', state: 'idle' },
  { id: 's5', title: 'Thumbnails', cwd: 'E:\\Work\\ANIMATRONIC VIDEO\\', state: 'idle' },
] }];
const SPACES = { machine: 'm', workspaces: [
  { name: 'gentle-shell-gpui', root: 'E:\\Work\\gentle-shell-gpui', color: 'info' },
  { name: 'Site', root: 'E:\\Work\\site', icon: 'code', color: 'teal' },
] };

// A conversation on DESK's session `s` with its workspace drawer open.
async function desk(host) {
  const p = await conversation(host);
  p.state.machines = DESK;
  p.view.machines();
  await p.settle();
  await p.tap(toggle(p, 'left'));
  return p;
}

const IN_SPACES = [
  { tile: ['tile', 'hue', 'hue-info', 'cur'], badge: 'GS', icon: null, name: 'gentle-shell-gpui', count: '2 sessions', current: true, sessions: ['#/s/m/s', '#/s/m/s2'] },
  { tile: ['tile', 'hue', 'hue-teal'], badge: '', icon: 'code', name: 'Site', count: '0 sessions', current: false, sessions: [] },
  { tile: ['tile'], badge: 'ED', icon: null, name: 'event-dashboard', count: '1 session', current: false, sessions: ['#/s/m/s3'] },
  { tile: ['tile'], badge: 'AV', icon: null, name: 'ANIMATRONIC VIDEO', count: '2 sessions', current: false, sessions: ['#/s/m/s4', '#/s/m/s5'] },
];

test('the workspace drawer groups this computer’s sessions by its desktop workspaces, in their order with their names, badges and colors, the rest by their own folder after them', async () => {
  const p = await desk({ workspaces: SPACES });
  assert.ok(p.gets.includes('api/workspaces'));
  assert.deepEqual(projects(p), IN_SPACES);
  // A session tapped still opens in place of the drawer.
  await p.tap(named(drawer(p, 'left'), 'Pricing pageWorking'));
  assert.equal(p.location.hash, '#/s/m/s3');
  const es = await desk({ workspaces: SPACES, language: 'es' });
  assert.deepEqual(projects(es).map((g) => [g.name, g.count]), [['gentle-shell-gpui', '2 sesiones'], ['Site', '0 sesiones'], ['event-dashboard', '1 sesión'], ['ANIMATRONIC VIDEO', '2 sesiones']]);
});

test('when the desktop’s workspaces can’t be read (an older host, a failure, none defined) the drawer groups by folder as before', async () => {
  const byFolder = [
    { tile: ['tile', 'cur'], badge: 'Cr', icon: null, name: 'crates', count: '1 session', current: true, sessions: ['#/s/m/s'] },
    { tile: ['tile'], badge: 'GS', icon: null, name: 'gentle-shell-gpui', count: '1 session', current: false, sessions: ['#/s/m/s2'] },
    { tile: ['tile'], badge: 'ED', icon: null, name: 'event-dashboard', count: '1 session', current: false, sessions: ['#/s/m/s3'] },
    { tile: ['tile'], badge: 'AV', icon: null, name: 'ANIMATRONIC VIDEO', count: '2 sessions', current: false, sessions: ['#/s/m/s4', '#/s/m/s5'] },
  ];
  const cases = { older: {}, failed: { workspaces: new Error('host down') }, refused: { workspaces: new ServerRefusal(403, 'not yours') }, none: { workspaces: { machine: 'm', workspaces: [] } } };
  for (const [why, host] of Object.entries(cases)) {
    const p = await desk(host);
    assert.ok(p.gets.includes('api/workspaces'), why);
    assert.deepEqual(projects(p), byFolder, why);
    assert.deepEqual(p.errors(), [], why);
  }
});

test('each opening reads the workspaces again, and a read that fails keeps those last shown', async () => {
  let answer = SPACES;
  const p = await desk({ workspaces: () => answer });
  assert.deepEqual(projects(p), IN_SPACES);
  await p.key('Escape');
  answer = new Error('host down');
  await p.tap(toggle(p, 'left'));
  assert.deepEqual(projects(p), IN_SPACES);
  await p.key('Escape');
  // Reordered on the computer: the next opening shows it.
  answer = { machine: 'm', workspaces: [SPACES.workspaces[1], SPACES.workspaces[0]] };
  await p.tap(toggle(p, 'left'));
  assert.deepEqual(projects(p).map((g) => g.name), ['Site', 'gentle-shell-gpui', 'event-dashboard', 'ANIMATRONIC VIDEO']);
  assert.equal(p.gets.filter((url) => url === 'api/workspaces').length, 3);
});

test('every tool opens in the tool drawer at full width, with Back to the list and Close; the plan opens only while there is one', async () => {
  const p = await conversation({ agents: [] });
  await p.tap(toggle(p, 'right'));
  const right = drawer(p, 'right');
  const list = () => right.find((e) => e.tag === 'nav').children.map((e) => [e.tag, e.textContent, e.attrs.href || '']);
  assert.deepEqual(list(), [
    ['button', 'Changes', ''], ['button', 'Files', ''], ['button', 'Git', ''], ['button', 'Subagents', ''], ['button', 'Background processes', ''],
    ['button', 'Plan', ''], ['button', 'Session', ''], ['button', 'History', ''], ['a', 'Stats', '#/stats'], ['button', 'Profiles', ''], ['a', 'Settings', '#/settings'],
  ]);
  assert.equal(classes(right).includes('wide'), false);
  const content = {
    Changes: 'No uncommitted changes.',
    Subagents: 'No subagents in this session.',
    'Background processes': 'No background processes in this session.',
    Session: 'Compact the context now',
    Profiles: 'Expert',
  };
  for (const [tool, text] of Object.entries(content)) {
    await p.tap(named(right, tool));
    assert.equal(right.attrs['aria-label'], tool, tool);
    assert.equal(heading(right).textContent, tool, tool);
    assert.equal(classes(right).includes('wide'), true, tool);
    assert.ok(labelled(right, 'Close'), tool);
    assert.ok(right.textContent.includes(text), tool);
    assert.equal(focusIn(p, right), true, tool);
    await p.tap(named(right, 'Tools'));
    assert.equal(right.attrs['aria-label'], 'Tools', tool);
    assert.equal(classes(right).includes('wide'), false, tool);
    assert.equal(p.history.state.tool, null, tool);
  }
  assert.equal(sheets(p), null, 'no tool opened a sheet');

  // With a plan, the drawer lists it, and the task pill opens it there.
  const plan = await conversation({}, [
    { role: 'assistant', content: [{ type: 'toolCall', id: 't1', name: 'todo', arguments: { action: 'write' } }] },
    { role: 'toolResult', toolCallId: 't1', content: [], details: { gentleTodo: { tasks: [{ title: 'Draw the drawers', status: 'in_progress' }, { title: 'Test them', status: 'pending' }] } } },
  ]);
  await plan.tap(toggle(plan, 'right'));
  assert.equal('disabled' in named(drawer(plan, 'right'), 'Plan').attrs, false);
  await plan.key('Escape');
  await plan.tap(plan.screen.find((e) => e.className === 'todo-pill'));
  assert.equal(drawer(plan, 'right').attrs['aria-label'], 'Plan');
  assert.match(drawer(plan, 'right').textContent, /Draw the drawers.*Test them/);
  assert.equal(sheets(plan), null);
});

test('a chip opens its tool in the drawer, the same panel the list opens; the model and effort still open their sheets', async () => {
  const p = await conversation({ agents: [] });
  const chip = (label) => p.screen.find((e) => e.className.startsWith('chip-btn') && String(e.attrs['aria-label']).startsWith(label));
  for (const [label, tool] of [['Subagents', 'Subagents'], ['Background processes', 'Background processes'], ['Changes', 'Changes'], ['Profiles', 'Profiles'], ['Context used', 'Session']]) {
    await p.tap(chip(label));
    const right = drawer(p, 'right');
    assert.equal(isOpen(p, 'right'), true, label);
    assert.equal(right.attrs['aria-label'], tool, label);
    const fromChip = right.textContent;
    // Back goes to the list; the list opens the same panel.
    await p.back();
    assert.equal(right.attrs['aria-label'], 'Tools', label);
    await p.tap(named(right, tool));
    assert.equal(right.textContent, fromChip, label);
    await p.key('Escape');
    await p.key('Escape');
    assert.equal(isOpen(p, 'right'), false, label);
  }
  assert.equal(sheets(p), null);
  await p.tap(chip('Model'));
  assert.ok(sheets(p), 'the model sheet');
  assert.equal(isOpen(p, 'right'), false);
});

test('while a drawer is open the conversation keeps drawing records, and the typed text and the keyboard stay as they were', async () => {
  const p = await conversation({}, [{ role: 'user', content: 'Hello' }]);
  p.type('half a thought');
  // The field has the focus (the keyboard is up): opening a drawer takes it away.
  p.field().focus();
  await p.tap(toggle(p, 'left'));
  assert.notEqual(p.document.activeElement, p.field());
  assert.equal(focusIn(p, drawer(p, 'left')), true);
  p.record({ type: 'message_start', message: { role: 'user', content: [{ type: 'text', text: 'From the computer' }] } });
  p.record({ type: 'message_start', message: { role: 'assistant', content: [] } });
  p.record({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'On it.' }] } });
  await p.settle();
  assert.deepEqual(p.seen().transcript, ['you: Hello', 'you: From the computer', 'agent: On it.']);
  await p.key('Escape');
  // Closed, the focus goes to the button, not the field: the keyboard stays down.
  assert.equal(p.document.activeElement, toggle(p, 'left'));
  assert.equal(p.field().value, 'half a thought');
  await p.tap(toggle(p, 'right'));
  await p.tap(named(drawer(p, 'right'), 'Changes'));
  await p.back();
  await p.back();
  assert.equal(p.field().value, 'half a thought');
  assert.deepEqual(p.seen().transcript, ['you: Hello', 'you: From the computer', 'agent: On it.']);
});

test('the drawers slide in, except with reduced motion, where no transition class is used', async () => {
  const p = await conversation();
  await p.tap(toggle(p, 'left'));
  assert.equal(classes(drawer(p, 'left')).includes('slide'), true);
  const still = await conversation({ reducedMotion: true });
  await still.tap(toggle(still, 'left'));
  assert.equal(isOpen(still, 'left'), true);
  for (const el of [drawer(still, 'left'), drawer(still, 'right'), scrim(still)]) assert.equal(classes(el).includes('slide'), false);
});

test('a sideways swipe from a narrow edge opens that side’s drawer; a scroll, a start away from the edge or in the chips row does not', async () => {
  const p = await conversation();
  const swipe = async (from, to, target = p.screen) => {
    const fire = (type, touches) => { for (const fn of p.screen.listeners?.[type] || []) fn({ touches, target }); };
    fire('touchstart', [{ clientX: from[0], clientY: from[1] }]);
    fire('touchmove', [{ clientX: to[0], clientY: to[1] }]);
    fire('touchend', []);
    await p.settle();
  };
  await swipe([8, 400], [80, 404]);
  assert.equal(isOpen(p, 'left'), true);
  await p.key('Escape');
  await swipe([384, 400], [300, 396]);
  assert.equal(isOpen(p, 'right'), true);
  await p.key('Escape');
  await swipe([8, 400], [12, 460]);
  await swipe([60, 400], [160, 400]);
  await swipe([8, 700], [80, 700], p.screen.find((e) => e.className === 'cbar'));
  assert.deepEqual([isOpen(p, 'left'), isOpen(p, 'right')], [false, false]);
});

// The conversation opened from the Inbox: its entry in the history comes
// after the Inbox's.
const FROM_INBOX = { entries: [{ state: null, url: '#/' }, { state: null, url: '#/s/m/s' }], at: 1 };

test('two closes before the history lands (scrim, Escape or Close tapped twice) close the drawer once and stay in the conversation', async () => {
  const twice = {
    scrim: (p) => { scrim(p).click(); scrim(p).click(); },
    Escape: (p) => { p.key('Escape'); p.key('Escape'); },
    Close: (p) => { const close = labelled(drawer(p, 'left'), 'Close'); close.click(); close.click(); },
  };
  const after = {};
  for (const [how, tap] of Object.entries(twice)) {
    const p = await conversation({ history: FROM_INBOX });
    await p.tap(toggle(p, 'left'));
    tap(p);
    await p.settle();
    const closed = { open: isOpen(p, 'left'), hash: p.location.hash, at: p.history.at, state: p.history.state };
    // The drawer still opens, and one Back still leaves for the Inbox.
    await p.tap(toggle(p, 'left'));
    const reopened = isOpen(p, 'left');
    await p.back();
    await p.back();
    after[how] = { ...closed, reopened, left: p.location.hash };
  }
  const once = { open: false, hash: '#/s/m/s', at: 1, state: null, reopened: true, left: '#/' };
  assert.deepEqual(after, { scrim: once, Escape: once, Close: once });
});

test('a close whose history.go never lands closes the drawer after a moment, and the drawers then open and close as before', async () => {
  const p = await conversation();
  await p.tap(toggle(p, 'left'));
  // The browser lost the entries before the drawer's: going back lands
  // nowhere and no popstate comes.
  p.history.entries.splice(0, p.history.at);
  p.history.at = 0;
  await p.key('Escape');
  const waiting = isOpen(p, 'left');
  await p.wait(500);
  const closed = { open: isOpen(p, 'left'), focus: p.document.activeElement === toggle(p, 'left'), covered: covered(p), scrim: scrim(p).hidden };
  await p.tap(toggle(p, 'left'));
  const reopened = isOpen(p, 'left');
  await p.key('Escape');
  assert.deepEqual([waiting, closed, reopened, isOpen(p, 'left'), p.location.hash], [
    true, { open: false, focus: true, covered: [false, false], scrim: true }, true, false, '#/s/m/s',
  ]);
});

test('a page reloaded with a tool open starts closed, and Back then leaves as it did before the drawer opened', async () => {
  const p = await conversation({ history: { entries: [
    ...FROM_INBOX.entries,
    { state: { drawer: 'right', tool: null }, url: '#/s/m/s' },
    { state: { drawer: 'right', tool: 'agents' }, url: '#/s/m/s' },
  ], at: 3 } });
  assert.deepEqual([isOpen(p, 'left'), isOpen(p, 'right')], [false, false]);
  await p.back();
  assert.deepEqual([isOpen(p, 'left'), isOpen(p, 'right')], [false, false]);
  assert.equal(p.location.hash, '#/');
  // A drawer opened before the Back works as before.
  const q = await conversation({ history: { entries: [...FROM_INBOX.entries, { state: { drawer: 'left', tool: null }, url: '#/s/m/s' }], at: 2 } });
  await q.tap(toggle(q, 'right'));
  assert.equal(isOpen(q, 'right'), true);
  await q.back();
  assert.equal(isOpen(q, 'right'), false);
  assert.equal(q.location.hash, '#/s/m/s');
  await q.back();
  assert.equal(q.location.hash, '#/');
});

// P31 (B5): a sheet is modal for the keyboard too, as the drawers are.
test('a sheet holds the keyboard as the drawers do: what is behind it is inert while it shows, the focus goes into it and back to what opened it, and Escape closes it', async () => {
  const p = await conversation();
  const closer = p.screen.find((e) => e.tag === 'button' && e.className === 'iconbtn close');
  const behind = () => p.app.children.filter((e) => !classes(e).includes('sheet-back'));
  const inert = () => behind().map((e) => e.hasAttribute('inert'));
  assert.deepEqual(inert(), [false, false]);
  for (const how of ['Escape', 'button', 'backdrop']) {
    closer.focus();
    await p.tap(closer);
    const back = sheets(p);
    assert.ok(back, how);
    assert.deepEqual(inert(), [true, true], `${how}: the screen and the banner behind the sheet`);
    assert.equal(focusIn(p, back), true, `${how}: the focus is in the sheet`);
    if (how === 'Escape') await p.key('Escape');
    else if (how === 'button') await p.tap(labelled(back, 'Close'));
    else await p.tap(back);
    assert.equal(sheets(p), null, how);
    assert.deepEqual(inert(), [false, false], `${how}: the page is back`);
    assert.equal(p.document.activeElement, closer, `${how}: the focus is back on what opened it`);
  }
  // What was inert before the sheet opened stays so once it closes.
  p.app.children[1].setAttribute('inert', '');
  await p.tap(closer);
  await p.key('Escape');
  assert.deepEqual(inert(), [false, true]);
});

// P31 (B6): the tool list never moves under the finger.
test('the tool list keeps every tool in its place from the start: the plan and the history wait, greyed out, until there is a plan and the session’s extension offers its history', async () => {
  let offer;
  const p = await conversation({ agents: [], sessions: () => new Promise((resolve) => { offer = resolve; }) });
  await p.tap(toggle(p, 'right'));
  const right = drawer(p, 'right');
  const rows = () => right.find((e) => e.tag === 'nav').children.map((e) => [e.textContent, 'disabled' in e.attrs]);
  const ORDER = ['Changes', 'Files', 'Git', 'Subagents', 'Background processes', 'Plan', 'Session', 'History', 'Stats', 'Profiles', 'Settings'];
  assert.deepEqual(rows().map(([name]) => name), ORDER);
  assert.deepEqual(rows().filter(([, off]) => off).map(([name]) => name), ['Plan', 'History']);
  // The history offered while the list shows: it lights up where it was.
  offer({ sessions: [{ id: 'a', modified: Date.now(), firstMessage: 'Before', current: true }] });
  await p.settle();
  assert.deepEqual(rows().map(([name]) => name), ORDER);
  assert.deepEqual(rows().filter(([, off]) => off).map(([name]) => name), ['Plan']);
  // A plan written while the list shows: the same.
  p.record({ type: 'agent_start' });
  p.record({ type: 'tool_execution_start', toolCallId: 'p1', toolName: 'todo', args: { action: 'write' } });
  p.record({ type: 'tool_execution_end', toolCallId: 'p1', toolName: 'todo', result: { content: [], details: { gentleTodo: { tasks: [{ title: 'Keep the rows', status: 'in_progress' }] } } } });
  await p.settle();
  assert.deepEqual(rows().map(([name]) => name), ORDER);
  assert.deepEqual(rows().filter(([, off]) => off).map(([name]) => name), []);
  await p.tap(named(right, 'Plan'));
  assert.equal(right.attrs['aria-label'], 'Plan');
  assert.match(right.textContent, /Keep the rows/);
  // A greyed-out row is a disabled button: it opens nothing.
  const q = await conversation({ agents: [] });
  await q.tap(toggle(q, 'right'));
  assert.equal('disabled' in named(drawer(q, 'right'), 'Plan').attrs, true);
});
