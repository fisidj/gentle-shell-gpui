// Phone client tests: `node --test crates/server/web/tests/app.test.mjs crates/server/web/tests/rich.test.mjs`.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as app from '../app.js';
import { markdown } from '../rich.js';
import {
  agentDefinitions,
  ago,
  appBox,
  badgeInitials,
  backgroundPolicy,
  boundProfile,
  confirmationOf,
  contextTone,
  currentModel,
  desktopWorkspaces,
  diffRows,
  drawerStep,
  drawerTools,
  driveRoots,
  edgeSwipe,
  explicitProfile,
  folderKey,
  folderMemory,
  folderMemoryText,
  fileEntries,
  fileSize,
  fileView,
  gitView,
  groupOf,
  historyPage,
  historyRow,
  isSlash,
  joinPath,
  middleSplit,
  parentPath,
  pendingGrace,
  permissionChoices,
  permissionMode,
  placeSession,
  profilesOf,
  projectGroups,
  pinFolder,
  projectFolders,
  PROMPT_GRACE_MS,
  rememberFolder,
  renderItem,
  reviewMode,
  reviewSwitch,
  routeParts,
  SLASH_GRACE_MS,
  stepDuration,
  subagentThread,
  testSummary,
  thinkingLook,
  tokenCount,
  toolLine,
  toolLook,
  toolResult,
  transcriptModel,
  unpinFolder,
} from '../app.js';

test('appBox follows the visible area, fills a layout shrunk for the keyboard, and gives up while pinch-zoomed', () => {
  assert.deepEqual(appBox({ offsetTop: 0, height: 844, scale: 1 }), { top: 0, height: 844, pinned: false });
  // The keyboard open, the layout left at full height and the page panned:
  // the part above the keyboard, never past it.
  assert.deepEqual(appBox({ offsetTop: 211.4, height: 497.6, scale: 1 }, { height: 844, full: 844 }), { top: 211, height: 497, pinned: false });
  // The keyboard open and the layout shrunk for it (newer iOS reports a shorter
  // visible area and pans by the difference): the whole layout, from its top.
  assert.deepEqual(appBox({ offsetTop: 98, height: 349, scale: 1 }, { height: 447, full: 796 }), { top: 0, height: 447, pinned: true });
  // Sliding the page back did not hold: the visible area after all.
  assert.deepEqual(appBox({ offsetTop: 98, height: 349, scale: 1 }, { height: 447, full: 796 }, true), { top: 98, height: 349, pinned: false });
  // Android resizes the layout too, and both heights agree.
  assert.deepEqual(appBox({ offsetTop: 0, height: 500, scale: 1 }, { height: 500, full: 850 }), { top: 0, height: 500, pinned: true });
  // A layout a little shorter than its tallest (a browser bar) is not a
  // keyboard, and neither is one shorter by exactly the threshold.
  assert.deepEqual(appBox({ offsetTop: 0, height: 796, scale: 1 }, { height: 796, full: 836 }), { top: 0, height: 796, pinned: false });
  assert.deepEqual(appBox({ offsetTop: 0, height: 676, scale: 1 }, { height: 676, full: 796 }), { top: 0, height: 676, pinned: false });
  // Loaded or rotated with the keyboard open: no taller layout known yet.
  assert.deepEqual(appBox({ offsetTop: 98, height: 349, scale: 1 }, { height: 447, full: 447 }), { top: 98, height: 349, pinned: false });
  assert.deepEqual(appBox({ offsetTop: 0, height: 600, scale: 1 }, { height: NaN, full: 796 }), { top: 0, height: 600, pinned: false });
  assert.deepEqual(appBox({ offsetTop: -3, height: 600, scale: 1 }), { top: 0, height: 600, pinned: false });
  assert.equal(appBox({ offsetTop: 0, height: 300, scale: 2 }), null);
  assert.equal(appBox(undefined), null);
});

test('testSummary sums cargo crates and reads node and plain summaries', () => {
  const cargo = 'test result: ok. 3 passed; 0 failed; 0 ignored\n…\ntest result: FAILED. 4 passed; 2 failed; 0 ignored';
  assert.deepEqual(testSummary(cargo), { passed: 7, failed: 2 });
  assert.deepEqual(testSummary('# tests 5\n# pass 4\n# fail 1\n'), { passed: 4, failed: 1 });
  assert.deepEqual(testSummary('Tests: 1 failed, 40 passed, 41 total'), { passed: 40, failed: 1 });
  assert.deepEqual(testSummary('=== 20 passed in 1.2s ==='), { passed: 20, failed: 0 });
  assert.equal(testSummary('compiled'), null);
});

test('diffRows reads added, removed, context and gap lines', () => {
  assert.deepEqual(diffRows('+12 added\n-3 removed\n 4 kept\n   ...\n'), [
    { kind: 'add', sign: '+', num: '12', text: 'added' },
    { kind: 'del', sign: '−', num: '3', text: 'removed' },
    { kind: 'ctx', sign: ' ', num: '4', text: 'kept' },
    { kind: 'gap', sign: ' ', num: '', text: '...' },
  ]);
});

test('toolResult summarizes bash, edit, read and running tools', () => {
  assert.deepEqual(toolResult({ name: 'bash', status: 'running' }), { text: 'Running…' });
  assert.deepEqual(
    toolResult({ name: 'bash', status: 'done', output: 'test result: ok. 9 passed; 1 failed; 0 ignored' }),
    { text: '9 passed · 1 failed', tone: 'bad' },
  );
  assert.deepEqual(
    toolResult({ name: 'bash', status: 'failed', output: 'boom\nexited with code 2' }),
    { text: 'Exit code 2', tone: 'bad' },
  );
  assert.deepEqual(
    toolResult({ name: 'edit', status: 'done', details: { diff: '+1 a\n+2 b\n-3 c' } }),
    { text: 'Added 2 lines, removed 1' },
  );
  assert.deepEqual(toolResult({ name: 'read', status: 'done', output: 'a\nb\nc' }), { text: 'Read 3 lines' });
});

test('applyRecord builds a turn from live records', () => {
  const latest = [];
  const { c, loadSnapshot, applyRecord } = transcriptModel({ onLatest: (l) => latest.push(l) });
  loadSnapshot({ messages: [], state: { isStreaming: false }, questions: [] });
  for (const r of [
    { type: 'agent_start' },
    { type: 'message_start', message: { role: 'user', content: 'run the tests' } },
    { type: 'message_start', message: { role: 'assistant', content: [] } },
    { type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'On it' } },
    { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'On it.' }] } },
    { type: 'tool_execution_start', toolCallId: 't1', toolName: 'bash', args: { command: 'cargo test' } },
    { type: 'tool_execution_update', toolCallId: 't1', partialResult: { content: [{ type: 'text', text: 'Compiling' }] } },
    { type: 'tool_execution_end', toolCallId: 't1', isError: false, result: { content: [{ type: 'text', text: 'ok' }] } },
    { type: 'agent_settled' },
  ]) applyRecord(r);
  assert.deepEqual(c.items.map((i) => i.kind), ['user', 'assistant', 'tool', 'worked']);
  assert.equal(c.items[1].blocks[0].text, 'On it.');
  assert.equal(c.items[1].streaming, false);
  assert.equal(c.items[2].status, 'done');
  assert.equal(c.items[2].output, 'ok');
  assert.equal(c.working, false);
  assert.deepEqual(latest, [{ lead: 'On it.' }, { lead: 'Running', code: 'cargo test' }]);
});

test('a message update before its start leaves a pending block for the gap', () => {
  const { c, loadSnapshot, applyRecord } = transcriptModel();
  loadSnapshot({ messages: [] });
  applyRecord({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 1, delta: 'hi' } });
  assert.deepEqual(c.items[0].blocks, [{ type: 'pending', text: '' }, { type: 'text', text: 'hi' }]);
});

const turn = [
  { role: 'user', content: 'go' },
  {
    role: 'assistant',
    content: [
      { type: 'toolCall', id: 'ok', name: 'read', arguments: { path: 'a' } },
      { type: 'toolCall', id: 'bad', name: 'read', arguments: { path: 'b' } },
      { type: 'toolCall', id: 'open', name: 'bash', arguments: { command: 'sleep 9' } },
    ],
  },
  { role: 'toolResult', toolCallId: 'ok', content: 'x' },
  { role: 'toolResult', toolCallId: 'bad', content: 'nope', isError: true },
];
const statuses = (c) => c.items.filter((i) => i.kind === 'tool').map((i) => [i.id, i.status]);

test('loadSnapshot keeps unanswered calls running while the agent streams', () => {
  const { c, loadSnapshot, applyRecord } = transcriptModel();
  loadSnapshot({ messages: turn, state: { isStreaming: true } });
  assert.deepEqual(statuses(c), [['ok', 'done'], ['bad', 'failed'], ['open', 'running']]);
  // Its start record reuses the snapshot's item instead of adding a second.
  applyRecord({ type: 'tool_execution_start', toolCallId: 'open', toolName: 'bash', args: { command: 'sleep 9' } });
  assert.deepEqual(statuses(c), [['ok', 'done'], ['bad', 'failed'], ['open', 'running']]);
});

test('loadSnapshot marks unanswered calls failed once the agent stopped', () => {
  const { c, loadSnapshot } = transcriptModel();
  loadSnapshot({ messages: turn, state: { isStreaming: false } });
  assert.deepEqual(statuses(c), [['ok', 'done'], ['bad', 'failed'], ['open', 'failed']]);
});

test('a new snapshot keeps each still-asked question\u2019s answer state and draft', () => {
  const { c, loadSnapshot } = transcriptModel();
  const ask = (id) => ({ id, method: 'input', title: `Q ${id}` });
  loadSnapshot({ messages: [], questions: [ask('a'), ask('b'), ask('c')] });
  Object.assign(c.questions.get('a'), { done: true });
  Object.assign(c.questions.get('b'), { busy: true, draft: 'half typed' });
  loadSnapshot({ messages: [], questions: [ask('a'), ask('b')] });
  assert.deepEqual([...c.questions.keys()], ['a', 'b']);
  assert.equal(c.questions.get('a').done, true);
  assert.equal(c.questions.get('b').busy, true);
  assert.equal(c.questions.get('b').draft, 'half typed');
});

// S9: what the reader sends from this phone, until the session shows it.
const user = (text) => ({ type: 'message_start', message: { role: 'user', content: [{ type: 'text', text }] } });
const said = (c) => c.items.filter((i) => i.kind === 'user').map((i) => i.text);

test('pendingGrace gives a command that starts no turn the desktop\u2019s grace: 1.5 s for slash text, 8 s for anything else', () => {
  assert.equal(SLASH_GRACE_MS, 1500);
  assert.equal(PROMPT_GRACE_MS, 8000);
  assert.equal(pendingGrace('/handoff now'), 1500);
  assert.equal(pendingGrace('Fix the bug'), 8000);
  assert.equal(pendingGrace('use /tmp'), 8000);
  assert.equal(isSlash('/x'), true);
  assert.equal(isSlash(' x/'), false);
});

test('a prompt on its way gives its place to the real message, and its turn is timed from the tap', () => {
  const { c, loadSnapshot, applyRecord, outgoing } = transcriptModel();
  loadSnapshot({ messages: [{ role: 'user', content: 'Hello' }], state: { isStreaming: false } });
  const entry = outgoing({ text: 'Fix the bug', images: [{ data: 'a' }], at: 1234 });
  assert.deepEqual(c.outbox, [{ id: entry.id, text: 'Fix the bug', images: [{ data: 'a' }], steer: false, at: 1234, users: 1, acked: false, started: false, failed: '' }]);
  // A wake-up the agent got is no reader's message: the prompt stays on its way.
  applyRecord(user('[System-generated Gentle Agents notification, not written by the user] done'));
  assert.equal(c.outbox.length, 1);
  applyRecord({ type: 'agent_start' });
  assert.equal(entry.started, true);
  assert.equal(c.startedAt, 1234);
  applyRecord(user('Fix the bug'));
  assert.deepEqual(c.outbox, []);
  assert.deepEqual(said(c), ['Hello', 'Fix the bug']);
});

test('a prompt on its way ends when the agent answers it or its turn settles, and a failed one stays until the reader acts on it', () => {
  const answered = transcriptModel();
  answered.loadSnapshot({ messages: [] });
  answered.outgoing({ text: '/review' });
  answered.applyRecord({ type: 'message_start', message: { role: 'assistant', content: [] } });
  assert.deepEqual(answered.c.outbox, []);

  const settled = transcriptModel();
  settled.loadSnapshot({ messages: [] });
  const failed = settled.outgoing({ text: 'first' });
  failed.failed = 'pc is not reachable';
  settled.outgoing({ text: '/skill:plan' });
  settled.applyRecord({ type: 'agent_start' });
  settled.applyRecord({ type: 'agent_settled' });
  assert.deepEqual(settled.c.outbox, [failed]);
  // A real message never takes a failed one's place.
  settled.applyRecord(user('first'));
  settled.applyRecord({ type: 'message_start', message: { role: 'assistant', content: [] } });
  assert.deepEqual(settled.c.outbox, [failed]);
});

test('a snapshot ends the prompt on its way once it holds the message, and otherwise keeps it', () => {
  const { c, loadSnapshot, outgoing } = transcriptModel();
  const before = [{ role: 'user', content: 'Hello' }];
  loadSnapshot({ messages: before });
  const entry = outgoing({ text: 'Fix the bug' });
  loadSnapshot({ messages: before, state: { isStreaming: false } });
  assert.deepEqual(c.outbox, [entry]);
  assert.equal(entry.started, false);
  // Its turn started while the phone was away.
  loadSnapshot({ messages: before, state: { isStreaming: true } });
  assert.equal(entry.started, true);
  loadSnapshot({ messages: [...before, { role: 'user', content: 'Fix the bug' }], state: { isStreaming: true } });
  assert.deepEqual(c.outbox, []);
  assert.deepEqual(said(c), ['Hello', 'Fix the bug']);
});

test('a snapshot after a compaction, with fewer of the reader\u2019s messages than when the prompt was sent, ends the prompt once its last user message is the prompt\u2019s', () => {
  const { c, loadSnapshot, outgoing } = transcriptModel();
  const said3 = ['Hello', 'Second', 'Third'].flatMap((text) => [{ role: 'user', content: text }, { role: 'assistant', content: [{ type: 'text', text: 'ok' }] }]);
  loadSnapshot({ messages: said3 });
  const entry = outgoing({ text: 'Fix the bug' });
  const summary = { role: 'compactionSummary', summary: 'Earlier work', tokensBefore: 90000 };
  // Compacted before it came: still on its way.
  loadSnapshot({ messages: [summary, { role: 'user', content: 'Third' }], state: { isStreaming: false } });
  assert.deepEqual(c.outbox, [entry]);
  // Compacted, and holding it: once, as the real message.
  loadSnapshot({ messages: [summary, { role: 'user', content: 'Fix the bug' }], state: { isStreaming: true } });
  assert.deepEqual(c.outbox, []);
  assert.deepEqual(said(c), ['Fix the bug']);
});

test('a prompt sent before the transcript loaded is not taken for shown by a snapshot of earlier messages, and a wake-up\u2019s turn is not its turn', () => {
  const { c, loadSnapshot, outgoing } = transcriptModel();
  const entry = outgoing({ text: 'Fix the bug' });
  loadSnapshot({ messages: [{ role: 'user', content: 'Hello' }], state: { isStreaming: false } });
  assert.deepEqual(c.outbox, [entry]);
  const wake = '[System-generated Gentle Agents notification, not written by the user] done';
  loadSnapshot({ messages: [{ role: 'user', content: 'Hello' }, { role: 'user', content: wake }], state: { isStreaming: true } });
  assert.deepEqual(c.outbox, [entry]);
  assert.equal(entry.started, false);
  loadSnapshot({ messages: [{ role: 'user', content: 'Hello' }, { role: 'user', content: 'Fix the bug' }], state: { isStreaming: true } });
  assert.deepEqual(c.outbox, []);
});

test('a steer on its way stays until Pi delivers it: its user message, or the queue no longer listing it once it did', () => {
  const { c, loadSnapshot, applyRecord, outgoing } = transcriptModel();
  loadSnapshot({ messages: [], state: { isStreaming: true } });
  const first = outgoing({ text: 'Use rg', steer: true });
  const second = outgoing({ text: 'And skip docs', steer: true });
  // Queued, taken, or listed with another: all stay.
  applyRecord({ type: 'queue_update', steering: ['older'], followUp: [] });
  second.acked = true;
  applyRecord({ type: 'queue_update', steering: ['older', 'Use rg'], followUp: [] });
  assert.deepEqual(c.outbox, [first, second]);
  // Listed, then no more: delivered.
  applyRecord({ type: 'queue_update', steering: ['Use rg', 'And skip docs'], followUp: [] });
  applyRecord({ type: 'queue_update', steering: ['And skip docs'], followUp: [] });
  assert.deepEqual(c.outbox, [second]);
  // Its user message: delivered, shown once as the reader's message.
  applyRecord({ type: 'message_start', message: { role: 'user', content: 'And skip docs' } });
  assert.deepEqual(c.outbox, []);
  assert.deepEqual(c.items.filter((i) => i.kind === 'user').map((i) => i.text), ['And skip docs']);
  // A turn's other records leave a steer alone.
  const third = outgoing({ text: 'Later', steer: true });
  applyRecord({ type: 'agent_start' });
  applyRecord({ type: 'message_start', message: { role: 'assistant', content: [] } });
  applyRecord({ type: 'agent_settled' });
  assert.deepEqual(c.outbox, [third]);
  // A snapshot that holds it after it was sent: delivered meanwhile.
  loadSnapshot({ messages: [{ role: 'user', content: 'And skip docs' }, { role: 'user', content: 'Later' }], state: { isStreaming: true } });
  assert.deepEqual(c.outbox, []);
});

test('parentPath and joinPath handle POSIX and Windows paths', () => {
  assert.equal(parentPath('/'), null);
  assert.equal(parentPath(''), null);
  assert.equal(parentPath('/home'), '/');
  assert.equal(parentPath('/home/me/'), '/home');
  assert.equal(parentPath('C:\\'), null);
  assert.equal(parentPath('C:/'), null);
  assert.equal(parentPath('C:\\Users'), 'C:\\');
  assert.equal(parentPath('C:\\Users\\me'), 'C:\\Users');
  assert.equal(parentPath('C:/Users/me'), 'C:/Users');
  assert.equal(joinPath('/', 'home'), '/home');
  assert.equal(joinPath('/home', 'me'), '/home/me');
  assert.equal(joinPath('C:\\', 'Users'), 'C:\\Users');
  assert.equal(joinPath('C:\\Users', 'me'), 'C:\\Users\\me');
});

test('folderKey treats / and \\ and letter case alike on Windows paths only', () => {
  assert.equal(folderKey('C:\\Users\\Me\\'), 'c:/users/me');
  assert.equal(folderKey('c:/users/me'), 'c:/users/me');
  assert.equal(folderKey('D:\\'), 'd:/');
  assert.equal(folderKey('D:/'), 'd:/');
  assert.equal(folderKey('/home/Me/'), '/home/Me');
  assert.notEqual(folderKey('/home/Me'), folderKey('/home/me'));
  assert.equal(folderKey('/'), '/');
});

test('projectFolders joins the sessions’ folders and the folders opened before, most recent first, each once', () => {
  const sessions = [
    { cwd: 'C:/Users/x/proj', since: 3000 },
    { cwd: 'c:\\users\\x\\PROJ\\', since: 1000 },
    { cwd: 'D:/work', since: 2000 },
    { cwd: '', since: 9000 },
    { cwd: 'E:/old' },
  ];
  const opened = [{ path: 'C:/Users/x/docs', at: 2500 }, { path: 'd:\\WORK', at: 1500 }];
  assert.deepEqual(projectFolders(sessions, opened), ['C:/Users/x/proj', 'C:/Users/x/docs', 'D:/work', 'E:/old']);
  // No limit of five.
  const many = Array.from({ length: 7 }, (_, i) => ({ cwd: `/p${i}`, since: i }));
  assert.equal(projectFolders(many, []).length, 7);
  assert.deepEqual(projectFolders(undefined, undefined), []);
});

test('middleSplit keeps the end of a long text whole, so only the middle is cut', () => {
  assert.deepEqual(middleSplit('C:/Users/x/projects/gentle-shell', 13), ['C:/Users/x/projects', '/gentle-shell']);
  assert.deepEqual(middleSplit('short', 8), ['', 'short']);
  assert.deepEqual(middleSplit('a-very-long-folder-name', 6), ['a-very-long-folde', 'r-name']);
  assert.deepEqual(middleSplit('', 6), ['', '']);
});

test('the folders a phone remembers: pin, unpin, remember, and their stored text with its version', () => {
  const empty = { favourites: [], opened: [] };
  for (const text of [null, '', 'not json', '[]', '{"v":2,"favourites":["/a"]}', '{"favourites":["/a"]}']) {
    assert.deepEqual(folderMemory(text), empty, String(text));
  }
  let memory = pinFolder(folderMemory(null), 'C:/Users/x');
  memory = pinFolder(memory, 'c:\\users\\X');
  memory = pinFolder(memory, '/srv');
  assert.deepEqual(memory.favourites, ['C:/Users/x', '/srv']);
  memory = unpinFolder(memory, 'C:\\USERS\\x\\');
  assert.deepEqual(memory.favourites, ['/srv']);
  memory = rememberFolder(memory, 'D:/work', 10);
  memory = rememberFolder(memory, '/srv', 20);
  memory = rememberFolder(memory, 'd:\\work', 30);
  assert.deepEqual(memory.opened, [{ path: 'd:\\work', at: 30 }, { path: '/srv', at: 20 }]);
  const text = folderMemoryText(memory);
  assert.deepEqual(JSON.parse(text), { v: 1, favourites: ['/srv'], opened: [{ path: 'd:\\work', at: 30 }, { path: '/srv', at: 20 }] });
  assert.deepEqual(folderMemory(text), memory);
  // What can't be a folder or a time is dropped when read.
  assert.deepEqual(folderMemory('{"v":1,"favourites":["/a",3,"",null],"opened":[{"path":"/b","at":1},{"path":"/c"},{"at":2},"x"]}'),
    { favourites: ['/a'], opened: [{ path: '/b', at: 1 }] });
  // The folders opened before are bounded, the latest kept.
  let many = folderMemory(null);
  for (let i = 0; i < 30; i++) many = rememberFolder(many, `/p${i}`, i);
  assert.equal(many.opened.length, 20);
  assert.equal(many.opened[0].path, '/p29');
});

test('driveRoots keeps the folder answer’s roots that are text, and none without them', () => {
  assert.deepEqual(driveRoots({ roots: ['C:/', 'D:/'] }), ['C:/', 'D:/']);
  assert.deepEqual(driveRoots({ roots: ['C:/', 3, '', null] }), ['C:/']);
  assert.deepEqual(driveRoots({ roots: [] }), []);
  assert.deepEqual(driveRoots({ path: '/home/x', entries: [] }), []);
  assert.deepEqual(driveRoots({ roots: 'C:/' }), []);
  assert.deepEqual(driveRoots(null), []);
});

test('a malformed hash routes to the inbox and an invalid time reads as unknown', () => {
  assert.deepEqual(routeParts('#/s/%E0%A4%A/x'), []);
  assert.deepEqual(routeParts('#/s/m%201/s1'), ['s', 'm 1', 's1']);
  assert.equal(ago(Number.NaN), 'unknown time');
  assert.equal(ago(1e20), 'unknown time');
  assert.equal(ago('soon'), 'unknown time');
});

test('groupOf maps states to inbox groups, unknown ones to done', () => {
  assert.deepEqual(['waiting', 'error', 'working', 'idle', 'odd'].map(groupOf), ['need', 'error', 'working', 'open', 'open']);
});

test('boundProfile names the profile bound to the session, else the default one, else none', () => {
  const list = { names: ['deep', 'fast'], active: 'fast' };
  // A session bound to another profile shows that one, not the default.
  assert.equal(boundProfile({ kind: 'explicit', profile: 'deep', origin: 'session' }, list), 'deep');
  // No binding read, or a routing without a profile: the default.
  assert.equal(boundProfile(undefined, list), 'fast');
  assert.equal(boundProfile(null, list), 'fast');
  assert.equal(boundProfile({ kind: 'follow', profile: null, origin: null }, list), 'fast');
  // Neither: no profile.
  assert.equal(boundProfile({ kind: 'live', profile: null, origin: null }, { names: [], active: null }), null);
  assert.equal(boundProfile(undefined, undefined), null);
});

test('currentModel takes the model the agent last reported, else the snapshot’s, else none', () => {
  const live = { provider: 'anthropic', id: 'claude-mythos-5-2', name: 'Claude Mythos 5.2' };
  const stale = { provider: 'anthropic', id: 'claude-opus-5-5', name: 'Claude Opus 5.5' };
  // The session's model changed after the snapshot: the bar's model wins.
  assert.equal(currentModel(live, { model: stale, thinkingLevel: 'high' }), live);
  assert.equal(currentModel(live, null), live);
  // Not read yet, or the read failed: the snapshot's model.
  assert.equal(currentModel(null, { model: stale }), stale);
  assert.equal(currentModel(undefined, { model: stale }), stale);
  // Neither: no model.
  assert.equal(currentModel(null, { isStreaming: false }), null);
  assert.equal(currentModel(null, null), null);
  assert.equal(currentModel(undefined, undefined), null);
});

test('permissionMode names each permission mode as the desktop app does, and nothing for an unknown mode or no answer', () => {
  // `get_permission_mode` answers the session's mode and the default.
  assert.equal(permissionMode({ mode: 'normal', default_mode: 'normal' }), 'Normal');
  assert.equal(permissionMode({ mode: 'auto', default_mode: 'normal' }), 'Auto');
  assert.equal(permissionMode({ mode: 'yolo', default_mode: 'normal' }), 'YOLO');
  assert.equal(permissionMode({ mode: 'super-yolo', default_mode: 'auto' }), 'Super YOLO');
  // A mode the desktop app does not name either.
  assert.equal(permissionMode({ mode: 'turbo', default_mode: 'normal' }), null);
  assert.equal(permissionMode({ mode: 'constructor', default_mode: 'normal' }), null);
  assert.equal(permissionMode({ mode: 7, default_mode: 'normal' }), null);
  // A missing answer, or none because the read failed.
  assert.equal(permissionMode({}), null);
  assert.equal(permissionMode(null), null);
  assert.equal(permissionMode(undefined), null);
});

test('reviewMode names the review switch in effect as the desktop app does, and nothing for an unknown value or no answer', () => {
  // `get_review_mode` answers what is in effect, what decided it and both settings.
  assert.equal(reviewMode({ effective: 'enabled', source: 'default', scopes: { global: 'unset', clone: 'unset' } }), 'On');
  assert.equal(reviewMode({ effective: 'disabled', source: 'global', scopes: { global: 'disabled', clone: 'unset' } }), 'Off');
  // Gentle Shell could not read it: said so, nothing assumed.
  assert.equal(reviewMode({ effective: 'unknown', source: 'unknown', scopes: { global: 'unknown', clone: 'unknown' } }), 'Unknown');
  // A value the desktop app does not name either.
  assert.equal(reviewMode({ effective: 'maybe', source: 'default' }), null);
  assert.equal(reviewMode({ effective: 'constructor', source: 'default' }), null);
  // A missing answer, or none because the read failed.
  assert.equal(reviewMode({}), null);
  assert.equal(reviewMode(null), null);
  assert.equal(reviewMode(undefined), null);
});

test('permissionChoices offers the four permission modes with the desktop’s names and words, YOLO and Super YOLO marked as asking first', () => {
  assert.deepEqual(permissionChoices(), [
    { mode: 'normal', name: 'Normal', detail: 'Asks before risky actions', risky: false },
    { mode: 'auto', name: 'Auto', detail: 'A classifier decides with the conversation’s context', risky: false },
    { mode: 'yolo', name: 'YOLO', detail: 'Ordinary work runs freely; destructive confirmations remain', risky: true },
    { mode: 'super-yolo', name: 'Super YOLO', detail: 'No permission prompts; private paths stay blocked', risky: true },
  ]);
});

test('reviewSwitch reads this repository’s switch as the desktop does: on while reviews run, with what decides it; unknown can’t be switched; nothing for no answer', () => {
  const mode = (effective, source, global = 'unset', clone = 'unset') => ({ effective, source, scopes: { global, clone } });
  assert.deepEqual(reviewSwitch(mode('enabled', 'default')), { on: true, known: true, summary: 'On: nothing turned it off.' });
  assert.deepEqual(reviewSwitch(mode('enabled', 'clone', 'unset', 'enabled')), { on: true, known: true, summary: 'On: turned on for this repository.' });
  assert.deepEqual(reviewSwitch(mode('enabled', 'global', 'enabled')), { on: true, known: true, summary: 'On: turned on machine-wide.' });
  assert.deepEqual(reviewSwitch(mode('disabled', 'global', 'disabled')), { on: false, known: true, summary: 'Off machine-wide, which wins over this repository’s setting.' });
  assert.deepEqual(reviewSwitch(mode('disabled', 'clone', 'unset', 'disabled')), { on: false, known: true, summary: 'Off for this repository.' });
  assert.deepEqual(reviewSwitch(mode('disabled', 'default')), { on: false, known: true, summary: 'Off.' });
  const unknown = { on: false, known: false, summary: 'Gentle Shell could not read the review mode; nothing is assumed.' };
  assert.deepEqual(reviewSwitch(mode('unknown', 'unknown', 'unknown', 'unknown')), unknown);
  assert.deepEqual(reviewSwitch(mode('enabled', 'unknown')), { ...unknown, on: true });
  assert.equal(reviewSwitch(mode('maybe', 'default')), null);
  assert.equal(reviewSwitch({}), null);
  assert.equal(reviewSwitch(null), null);
});

test('backgroundPolicy reads the background-subagents policy with what decided it, in the desktop’s words; nothing for no answer', () => {
  const state = (effective, source, malformed = false) => ({ effective, source, malformed, projectFile: 'absent', globalFile: 'present', capability: 'ready' });
  assert.deepEqual(backgroundPolicy(state('on', 'global')), { on: true, text: 'on · global file' });
  assert.deepEqual(backgroundPolicy(state('off', 'default')), { on: false, text: 'off · default' });
  assert.deepEqual(backgroundPolicy(state('on', 'project')), { on: true, text: 'on · project file' });
  assert.deepEqual(backgroundPolicy(state('off', 'environment')), { on: false, text: 'off · environment variable' });
  assert.deepEqual(backgroundPolicy(state('off', 'project', true)), { on: false, text: 'off · project file (malformed)' });
  assert.equal(backgroundPolicy(state('maybe', 'global')), null);
  assert.equal(backgroundPolicy({}), null);
  assert.equal(backgroundPolicy(undefined), null);
});

test('explicitProfile names the profile chosen for this session alone, the one a clear undoes', () => {
  assert.equal(explicitProfile({ kind: 'explicit', profile: 'Clau-Experto', origin: 'session' }), 'Clau-Experto');
  assert.equal(explicitProfile({ kind: 'inherited', profile: 'Clau-Normal', origin: 'global' }), null);
  assert.equal(explicitProfile({ kind: 'follow', profile: 'Clau-Normal', origin: 'repo' }), null);
  assert.equal(explicitProfile({ kind: 'explicit', profile: null, origin: null }), null);
  assert.equal(explicitProfile(undefined), null);
});

test('confirmationOf takes the extension’s confirmation, its title, message and token, from a confirmation_required answer only', () => {
  const confirmation = { title: 'Turn off review mode?', message: 'Reviews stop in this repository.', token: 'c1' };
  assert.deepEqual(confirmationOf({ status: 'confirmation_required', confirmation }), confirmation);
  assert.deepEqual(confirmationOf({ status: 'confirmation_required', confirmation: { token: 'c1' } }), { title: '', message: '', token: 'c1' });
  assert.equal(confirmationOf({ status: 'confirmation_required', confirmation: { ...confirmation, token: '' } }), null);
  assert.equal(confirmationOf({ status: 'applied', changed: true, confirmation }), null);
  assert.equal(confirmationOf(null), null);
});

test('subagentThread turns a subagent’s thread into the messages, tool calls and notices the conversation draws', () => {
  // `get_subagent_thread` answers its items oldest first.
  const shown = subagentThread({
    id: 'm3a1-worker',
    version: 57,
    items: [
      { kind: 'text', text: 'Mapping the repository layout.' },
      { kind: 'tool', name: 'read', args: '{"path":"README.md"}', running: false, isError: false, output: '# Project…' },
      { kind: 'note', text: 'retrying (2/3)' },
      { kind: 'thinking', text: 'Considering the layout' },
      { kind: 'tool', name: 'bash', args: '{"command":"cargo test"}', running: true, isError: false, output: '' },
      { kind: 'tool', name: 'bash', args: '{"command":"cargo te…', running: false, isError: true, output: 'exit code 101' },
      { kind: 'text', text: 'Done: **3** files.' },
    ],
    dropped: 0,
    truncated: false,
  });
  assert.deepEqual(shown, {
    items: [
      { kind: 'assistant', blocks: [{ type: 'text', text: 'Mapping the repository layout.' }], streaming: false, error: null },
      { kind: 'tool', id: 'thread-m3a1-worker-1', name: 'read', args: { path: 'README.md' }, status: 'done', output: '# Project…', details: null },
      { kind: 'notice', text: 'retrying (2/3)' },
      // Its thinking is left out.
      { kind: 'tool', id: 'thread-m3a1-worker-4', name: 'bash', args: { command: 'cargo test' }, status: 'running', output: '', details: null },
      // Arguments cut short are no longer JSON: shown as they came.
      { kind: 'tool', id: 'thread-m3a1-worker-5', name: 'bash', args: { args: '{"command":"cargo te…' }, status: 'failed', output: 'exit code 101', details: null },
      { kind: 'assistant', blocks: [{ type: 'text', text: 'Done: **3** files.' }], streaming: false, error: null },
    ],
    earlier: '',
  });
});

test('subagentThread says what the thread’s window leaves out and keeps at most its last 40 items', () => {
  const thread = (extra) => ({ id: 'w', version: 1, items: [{ kind: 'note', text: 'n' }], dropped: 0, truncated: false, ...extra });
  assert.equal(subagentThread(thread({ dropped: 3 })).earlier, '… 3 earlier items dropped');
  assert.equal(subagentThread(thread({ dropped: 1 })).earlier, '… 1 earlier item dropped');
  assert.equal(subagentThread(thread({ truncated: true })).earlier, '… earlier items not shown');
  const long = subagentThread(thread({ items: Array.from({ length: 45 }, (_, i) => ({ kind: 'note', text: `step ${i}` })) }));
  assert.equal(long.items.length, 40);
  assert.deepEqual(long.items[0], { kind: 'notice', text: 'step 5' });
  assert.equal(long.earlier, '… earlier items not shown');
});

test('subagentThread draws an empty thread as no items, and nothing for a malformed or missing answer', () => {
  assert.deepEqual(subagentThread({ id: 'w', version: 3, items: [], dropped: 0, truncated: false }), { items: [], earlier: '' });
  // Items of a kind it does not know, or without their fields, are left out.
  assert.deepEqual(subagentThread({ id: 'w', version: 3, items: [{ kind: 'image', text: 'x' }, { kind: 'tool' }, { kind: 'text' }, null], dropped: 0, truncated: false }), { items: [], earlier: '' });
  assert.equal(subagentThread({ id: 'w', version: 3, items: 'none' }), null);
  assert.equal(subagentThread({}), null);
  assert.equal(subagentThread('thread'), null);
  assert.equal(subagentThread(null), null);
  assert.equal(subagentThread(undefined), null);
});

test('agentDefinitions lists each defined agent with its description, model and effort when it declares them', () => {
  // `list_agent_definitions` answers the definitions sorted by name.
  const answer = {
    agents: [
      { name: 'explore', description: 'Global explorer.', scope: 'global', model: 'openai-codex/gpt-5.6-terra', thinking: 'high', mode: null, tools: ['read', 'grep'], toolsTruncated: false },
      { name: 'reviewer', description: 'Reads diffs.', scope: 'global', source: 'builtin', model: 'anthropic/claude-luna', thinking: null, mode: null, tools: [], toolsTruncated: false },
      { name: 'tester', description: null, scope: 'project', model: null, thinking: 'low', mode: null, tools: [], toolsTruncated: false },
      { name: 'worker', description: null, scope: 'project', model: null, thinking: null, mode: 'background', tools: [], toolsTruncated: false },
    ],
    truncated: false,
    problems: { invalid: 1, notices: 0 },
    subagentDefaults: { model: 'anthropic/claude-luna', thinking: null, mode: 'background' },
    defaultOrchestrator: { status: 'set', model: 'openai-codex/gpt-5.6-terra', thinking: 'medium' },
  };
  assert.deepEqual(agentDefinitions(answer), [
    { name: 'explore', description: 'Global explorer.', meta: 'openai-codex/gpt-5.6-terra · high' },
    { name: 'reviewer', description: 'Reads diffs.', meta: 'anthropic/claude-luna' },
    { name: 'tester', description: '', meta: 'low' },
    { name: 'worker', description: '', meta: '' },
  ]);
});

test('agentDefinitions answers no agents when none is defined, and nothing for a malformed or missing answer', () => {
  assert.deepEqual(agentDefinitions({ agents: [], truncated: false, problems: { invalid: 0, notices: 0 } }), []);
  // A definition without a name is left out.
  assert.deepEqual(agentDefinitions({ agents: [{ description: 'nameless' }, { name: '' }, null] }), []);
  assert.equal(agentDefinitions({ agents: 'explore' }), null);
  assert.equal(agentDefinitions({}), null);
  assert.equal(agentDefinitions(null), null);
  assert.equal(agentDefinitions(undefined), null);
});

// The declarations of the stylesheet's rule for exactly `selector`.
const css = readFileSync(new URL('../app.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const rule = (selector) => {
  const found = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].find(([, sel]) => sel.split(',').map((s) => s.trim()).includes(selector));
  return found ? found[2].replace(/\s+/g, ' ') : '';
};

test('only the lists scroll: the page stays put and the keyboard resizes the layout', () => {
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.match(html, /name="viewport" content="[^"]*interactive-widget=resizes-content/);
  for (const page of ['html', 'body']) {
    assert.match(rule(page), /overflow: hidden/, page);
    assert.match(rule(page), /overscroll-behavior: none/, page);
  }
  for (const list of ['.scroll', '.tx', '.asks']) {
    assert.match(rule(list), /overflow-y: auto/, list);
    assert.match(rule(list), /overscroll-behavior: contain/, list);
  }
});

test('a subagent\u2019s buttons share one row that wraps only when they cannot fit, each a 44 px target', () => {
  assert.match(rule('.runs .acts'), /display: flex/);
  assert.match(rule('.runs .acts'), /flex-wrap: wrap/);
  assert.match(rule('.runs .acts .btn.small'), /min-height: 44px/);
  assert.match(rule('.runs .acts .btn.small'), /flex: none/);
});

test('toolLine gives each tool call one short line: name, subject and result', () => {
  const lines = (n) => Array.from({ length: n }, (_, i) => `line ${i}`).join('\n');
  assert.deepEqual(
    toolLine({ kind: 'tool', name: 'write', status: 'done', output: 'ok', args: { path: '/Users/me/work/odd/tasks/path-consent-reads-and-children.md', content: lines(24) } }),
    { name: 'Write', subject: 'path-consent-reads-and-children.md', result: { text: 'Wrote 24 lines' } },
  );
  assert.deepEqual(
    toolLine({ kind: 'tool', name: 'read', status: 'done', output: 'a\nb', args: { path: 'C:\\src\\main.rs' } }),
    { name: 'Read', subject: 'main.rs', result: { text: 'Read 2 lines' } },
  );
  assert.deepEqual(
    toolLine({ kind: 'tool', name: 'bash', status: 'failed', output: 'boom\nexited with code 1', args: { command: '  cargo test -p gentle-shell-server\n&& echo done' } }),
    { name: 'Bash', subject: 'cargo test -p gentle-shell-server', result: { text: 'Exit code 1', tone: 'bad' } },
  );
  const prompt = 'Spec: odd/tasks/remote-server-stack-help.md, T39\nRead the document until `## Log`';
  const started = 'Started gentle-ai-worker in the background as task t_1.\nUse subagent_wait.';
  assert.deepEqual(
    toolLine({ kind: 'tool', name: 'subagent_run', status: 'done', output: started, args: { agent: 'gentle-ai-worker', label: 'Phone tool rows', prompt } }),
    { name: 'Subagent run', subject: 'Phone tool rows', result: { text: 'Started gentle-ai-worker in the background as task t_1.' } },
  );
  assert.deepEqual(
    toolLine({ kind: 'tool', name: 'subagent_run', status: 'running', output: '', args: { agent: 'gentle-ai-worker', prompt } }).subject,
    'Spec: odd/tasks/remote-server-stack-help.md, T39',
  );
  assert.deepEqual(toolLine({ kind: 'tool', name: 'todo', status: 'running', args: { action: 'write' } }).result, { text: 'Running…' });
});

// Just enough of a DOM for renderItem: elements, text, attributes and clicks.
class FakeNode {
  get textContent() { return this.data ?? this.childNodes.map((n) => n.textContent).join(''); }
}
class FakeText extends FakeNode {
  constructor(data) { super(); this.data = data; }
}
class FakeElement extends FakeNode {
  constructor(tag) { super(); Object.assign(this, { tagName: tag.toUpperCase(), attrs: new Map(), childNodes: [], listeners: {}, className: '', style: {} }); }
  setAttribute(name, value) { this.attrs.set(name, String(value)); }
  getAttribute(name) { return this.attrs.has(name) ? this.attrs.get(name) : null; }
  removeAttribute(name) { this.attrs.delete(name); }
  hasAttribute(name) { return this.attrs.has(name); }
  get hidden() { return this.attrs.has('hidden'); }
  set hidden(on) { if (on) this.attrs.set('hidden', ''); else this.attrs.delete('hidden'); }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  fire(type) { return Promise.all((this.listeners[type] || []).map((fn) => fn({ type, currentTarget: this, preventDefault() {} }))); }
  click() { return this.fire('click'); }
  focus() { document.activeElement = this; }
  set textContent(value) { this.replaceChildren(value); }
  get textContent() { return super.textContent; }
  append(...nodes) { this.childNodes.push(...nodes.map((n) => (n instanceof FakeNode ? n : new FakeText(String(n))))); }
  replaceChildren(...nodes) { this.childNodes = []; this.append(...nodes); }
}
const all = (el) => [el, ...(el.childNodes || []).flatMap(all)];
const byTag = (el, tag) => all(el).filter((n) => n.tagName === tag);
const fakeDom = () => {
  globalThis.Node = FakeNode;
  globalThis.document = { createElement: (t) => new FakeElement(t), createElementNS: (_, t) => new FakeElement(t) };
};

test('a message on its way draws as the real one with a spinner and its image count; one not sent says why, with Retry and Edit', (t) => {
  fakeDom();
  t.after(() => { delete globalThis.document; delete globalThis.Node; });
  const real = renderItem({ kind: 'user', text: 'Fix the bug' });
  assert.equal(real.className, 'prompt');
  assert.equal(real.textContent, 'Fix the bug');
  const pending = renderItem({ kind: 'user', id: 1, text: 'Fix the bug', images: 2, pending: true, failed: '' });
  assert.equal(pending.className, 'prompt pending');
  assert.deepEqual(pending.childNodes.map((n) => [n.className, n.textContent]), [['', 'Fix the bug'], ['imgs', '2 images'], ['pmark', ''], ['sr', 'Sending\u2026']]);
  const calls = [];
  const ctx = { busy: () => false, retry: (id) => calls.push(['retry', id]), edit: (id) => calls.push(['edit', id]) };
  const failed = renderItem({ kind: 'user', id: 7, text: 'Fix the bug', images: 0, pending: false, failed: 'pc is not reachable' }, new Set(), ctx);
  assert.equal(failed.className, 'unsent');
  assert.deepEqual(failed.childNodes.map((n) => [n.className, n.textContent]), [['prompt failed', 'Fix the bug'], ['fail', 'Not sent: pc is not reachable'], ['acts', 'RetryEdit']]);
  const [retry, edit] = byTag(failed, 'BUTTON');
  retry.click();
  edit.click();
  assert.deepEqual(calls, [['retry', 7], ['edit', 7]]);
  // While another message is on its way, Retry waits; Edit does not.
  const busy = renderItem({ kind: 'user', id: 7, text: 'x', failed: 'no' }, new Set(), { ...ctx, busy: () => true });
  assert.deepEqual(byTag(busy, 'BUTTON').map((b) => b.hasAttribute('disabled')), [true, false]);
});

test('a tool call renders collapsed as one button, and a tap expands it until tapped again', (t) => {
  fakeDom();
  t.after(() => { delete globalThis.document; delete globalThis.Node; });
  const expanded = new Set();
  const item = { kind: 'tool', id: 'w1', name: 'write', status: 'running', output: '', args: { path: '/a/b/notes.md', content: 'one\ntwo' } };
  const row = renderItem(item, expanded);
  const [button] = byTag(row, 'BUTTON');
  assert.ok(button, 'the line is a button');
  assert.equal(button.getAttribute('type'), 'button');
  assert.equal(button.getAttribute('aria-expanded'), 'false');
  assert.match(button.textContent, /Write.*notes\.md.*Running…/);
  const region = all(row).find((n) => n.getAttribute?.('id') === button.getAttribute('aria-controls'));
  assert.ok(region, 'aria-controls names the detail region');
  assert.equal(byTag(row, 'PRE').length, 0, 'collapsed: no arguments or output shown');

  button.click();
  assert.equal(button.getAttribute('aria-expanded'), 'true');
  assert.ok(expanded.has('w1'));
  assert.match(byTag(row, 'PRE').map((p) => p.textContent).join('\n'), /\/a\/b\/notes\.md/);

  // A stream update re-renders the call: it stays open and shows the new output.
  Object.assign(item, { status: 'done', output: 'wrote it\nall' });
  const again = renderItem(item, expanded);
  const [button2] = byTag(again, 'BUTTON');
  assert.equal(button2.getAttribute('aria-expanded'), 'true');
  assert.match(button2.textContent, /Wrote 2 lines/);
  assert.match(byTag(again, 'PRE').map((p) => p.textContent).join('\n'), /wrote it\nall/);

  button2.click();
  assert.equal(button2.getAttribute('aria-expanded'), 'false');
  assert.equal(expanded.has('w1'), false);
  assert.equal(byTag(again, 'PRE').length, 0);
});

test('an expanded tool shows its output in its own contained scroll', () => {
  assert.match(rule('.tool-detail'), /max-height:/);
  assert.match(rule('.tool-detail'), /overflow-y: auto/);
  assert.match(rule('.tool-detail'), /overscroll-behavior: contain/);
  assert.match(rule('.tool-line'), /font: [^;]*var\(--ui\)/);
  assert.match(rule('.tool-line'), /text-overflow: ellipsis|overflow: hidden/);
});

// The desktop look (T9a): durations, tokens, tool and thinking rows.

test('stepDuration writes a step’s time as the desktop does: tenths of a second under a minute, then minutes and seconds', () => {
  assert.equal(stepDuration(9300), '9.3s');
  assert.equal(stepDuration(600), '0.6s');
  assert.equal(stepDuration(0), '0.0s');
  assert.equal(stepDuration(59_949), '59.9s');
  assert.equal(stepDuration(60_000), '1m0s');
  assert.equal(stepDuration(172_400), '2m52s');
  // No time, or one that isn't a time: nothing shown.
  for (const bad of [undefined, null, Number.NaN, -5, '9300', Infinity]) assert.equal(stepDuration(bad), '', String(bad));
});

test('tokenCount writes a token count as the desktop does: as is under a thousand, then k and M with one decimal', () => {
  assert.equal(tokenCount(0), '0');
  assert.equal(tokenCount(999), '999');
  assert.equal(tokenCount(1000), '1k');
  assert.equal(tokenCount(3300), '3.3k');
  assert.equal(tokenCount(3340), '3.3k');
  assert.equal(tokenCount(2_000_000), '2M');
  assert.equal(tokenCount(1_240_000), '1.2M');
  for (const bad of [undefined, null, Number.NaN, -1, '3300']) assert.equal(tokenCount(bad), '', String(bad));
});

test('stepDuration never writes 60.0s: from 59 950 ms, which tenths would round to a minute, it writes minutes', () => {
  assert.equal(stepDuration(59_900), '59.9s');
  assert.equal(stepDuration(59_949), '59.9s');
  assert.equal(stepDuration(59_950), '1m0s');
  assert.equal(stepDuration(59_999), '1m0s');
  assert.equal(stepDuration(60_000), '1m0s');
  assert.equal(stepDuration(119_999), '1m59s');
});

test('tokenCount never writes 1000 or 1000k: a count that rounds up to the next unit is written in it', () => {
  assert.equal(tokenCount(999.4), '999');
  assert.equal(tokenCount(999.6), '1k');
  assert.equal(tokenCount(999_949), '999.9k');
  assert.equal(tokenCount(999_950), '1M');
  assert.equal(tokenCount(999_999), '1M');
  assert.equal(tokenCount(1_000_000), '1M');
  assert.equal(tokenCount(1_049_999), '1M');
  assert.equal(tokenCount(1_050_000), '1.1M');
});

test('contextTone colors the context ring as the desktop does: success below 70 %, warning from 70, danger from 90', () => {
  assert.equal(contextTone(15), 'ok');
  assert.equal(contextTone(69.9), 'ok');
  assert.equal(contextTone(70), 'warn');
  assert.equal(contextTone(89), 'warn');
  assert.equal(contextTone(90), 'bad');
  assert.equal(contextTone(null), '');
  assert.equal(contextTone(undefined), '');
});

test('toolLook gives each tool call the desktop’s icon and tone by kind, the agent of a subagent run, and its time', () => {
  const look = (item) => toolLook({ kind: 'tool', status: 'done', args: {}, ...item });
  assert.deepEqual(look({ name: 'bash', ms: 4600 }), { icon: 'code', tone: 'cmd', tag: '', time: '4.6s' });
  assert.deepEqual(look({ name: 'read' }), { icon: 'doc', tone: 'read', tag: '', time: '' });
  assert.deepEqual(look({ name: 'grep' }), { icon: 'search', tone: 'read', tag: '', time: '' });
  assert.deepEqual(look({ name: 'ls' }), { icon: 'folder', tone: 'read', tag: '', time: '' });
  assert.deepEqual(look({ name: 'edit' }), { icon: 'pen', tone: 'edit', tag: '', time: '' });
  assert.deepEqual(look({ name: 'write' }), { icon: 'pen', tone: 'edit', tag: '', time: '' });
  assert.deepEqual(look({ name: 'todo' }), { icon: 'list', tone: '', tag: '', time: '' });
  assert.deepEqual(look({ name: 'web_fetch' }), { icon: 'globe', tone: 'web', tag: '', time: '' });
  assert.deepEqual(look({ name: 'gentle_review' }), { icon: 'tool', tone: '', tag: '', time: '' });
  assert.deepEqual(
    look({ name: 'subagent_run', args: { agent: 'gentle-ai-verify', prompt: 'Verify T2' }, ms: 172_000 }),
    { icon: 'agents', tone: 'help', tag: 'gentle-ai-verify', time: '2m52s' },
  );
  // A shell command typed with `!`, a failed call, and a time under 50 ms.
  assert.deepEqual(toolLook({ kind: 'shell', command: 'ls', status: 'done' }), { icon: 'code', tone: 'cmd', tag: '', time: '' });
  assert.deepEqual(look({ name: 'bash', status: 'failed', ms: 1200 }), { icon: 'code', tone: 'bad', tag: '', time: '1.2s' });
  assert.equal(look({ name: 'read', ms: 20 }).time, '');
  // An agent that isn't a name is not a tag.
  assert.equal(look({ name: 'subagent_run', args: { agent: 7 } }).tag, '');
});

test('thinkingLook names a thought live or done, with its time once it is over', () => {
  assert.deepEqual(thinkingLook({ type: 'thinking', text: '', startedAt: 1000 }, true), { live: true, label: 'Thinking…', time: '' });
  assert.deepEqual(thinkingLook({ type: 'thinking', text: '', startedAt: 1000, ms: 9300 }, true), { live: false, label: 'Thought', time: '9.3s' });
  // From a snapshot: no time known.
  assert.deepEqual(thinkingLook({ type: 'thinking', text: '' }, false), { live: false, label: 'Thought', time: '' });
  // A message that stopped mid-thought is not live any more.
  assert.deepEqual(thinkingLook({ type: 'thinking', text: '', startedAt: 1000 }, false), { live: false, label: 'Thought', time: '' });
});

test('a thought’s text is kept, and its time is measured from its start to its end and kept when its message ends; a tool’s time is the one its end record carries', (t) => {
  const now = Date.now;
  t.after(() => { Date.now = now; });
  let clockMs = 50_000;
  Date.now = () => clockMs;
  const { c, loadSnapshot, applyRecord } = transcriptModel();
  loadSnapshot({ messages: [] });
  applyRecord({ type: 'message_start', message: { role: 'assistant', content: [] } });
  applyRecord({ type: 'message_update', assistantMessageEvent: { type: 'thinking_start', contentIndex: 0 } });
  clockMs += 4000;
  applyRecord({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: 'hmm' } });
  assert.deepEqual(c.items[0].blocks[0], { type: 'thinking', text: 'hmm', cut: false, startedAt: 50_000 });
  clockMs += 5300;
  applyRecord({ type: 'message_update', assistantMessageEvent: { type: 'thinking_end', contentIndex: 0, content: 'hmm, yes' } });
  assert.deepEqual(c.items[0].blocks[0], { type: 'thinking', text: 'hmm, yes', cut: false, startedAt: 50_000, ms: 9300 });
  applyRecord({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'hmm, yes' }, { type: 'text', text: 'Done.' }] } });
  assert.deepEqual(c.items[0].blocks, [{ type: 'thinking', text: 'hmm, yes', cut: false, startedAt: 50_000, ms: 9300 }, { type: 'text', text: 'Done.' }]);
  applyRecord({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'bash', args: { command: 'ls' } });
  applyRecord({ type: 'tool_execution_end', toolCallId: 't1', isError: false, durationMs: 4600, result: { content: [] } });
  assert.equal(c.tools.get('t1').ms, 4600);
  // An end record without a time leaves none.
  applyRecord({ type: 'tool_execution_start', toolCallId: 't2', toolName: 'bash', args: { command: 'ls' } });
  applyRecord({ type: 'tool_execution_end', toolCallId: 't2', isError: false, result: { content: [] } });
  assert.equal(c.tools.get('t2').ms, undefined);
});

test('an agent message with a thought draws a compact thinking row before its text; one without draws as before', (t) => {
  fakeDom();
  t.after(() => { delete globalThis.document; delete globalThis.Node; });
  const row = renderItem({ kind: 'assistant', streaming: false, error: null, blocks: [{ type: 'thinking', text: '', ms: 9300 }, { type: 'text', text: 'Hi' }] });
  const think = all(row).find((n) => n.className === 'think');
  assert.ok(think, 'a thinking row');
  assert.match(think.textContent, /^Thought9\.3s$/);
  // Its text is not on the phone, so the row opens nothing.
  assert.equal(byTag(row, 'BUTTON').length, 0);
  assert.match(row.textContent, /Hi$/);
  const live = renderItem({ kind: 'assistant', streaming: true, error: null, blocks: [{ type: 'thinking', text: '', startedAt: 1 }] });
  assert.equal(all(live).find((n) => n.className === 'think live')?.textContent, 'Thinking…');
  // A thought alone still shows; no thought and no text, nothing.
  assert.equal(renderItem({ kind: 'assistant', streaming: false, error: null, blocks: [] }).hidden, true);
  assert.equal(renderItem({ kind: 'assistant', streaming: false, error: null, blocks: [{ type: 'text', text: 'Plain' }] }).className, 'say');
});

test('a tool row shows its kind’s icon, a subagent’s agent as a tag, and its time, and still opens in place', (t) => {
  fakeDom();
  t.after(() => { delete globalThis.document; delete globalThis.Node; });
  const row = renderItem({ kind: 'tool', id: 's1', name: 'subagent_run', status: 'done', output: 'Started', ms: 172_000, args: { agent: 'gentle-ai-verify', prompt: 'Verify T2\nmore' } });
  const [button] = byTag(row, 'BUTTON');
  assert.equal(all(button).find((n) => n.tagName === 'USE')?.getAttribute('href'), '#i-agents');
  assert.equal(all(button).find((n) => n.className === 'tag')?.textContent, 'gentle-ai-verify');
  assert.equal(all(button).find((n) => n.className === 'dur')?.textContent, '2m52s');
  assert.match(button.textContent, /Subagent run.*gentle-ai-verify.*Verify T2.*Started.*2m52s/);
  button.click();
  assert.equal(button.getAttribute('aria-expanded'), 'true');
});

test('the look keeps its floors: 44 px touch targets, 16 px text fields, and a shell that rides the keyboard', () => {
  for (const target of ['.iconbtn', '.chip-btn', '.round', '.wschip', '.tool-line', '.thinking .stop', '.todo-pill']) {
    assert.match(rule(target), /min-height: 44px|height: 44px/, target);
  }
  assert.match(rule('.composer textarea'), /font-size: var\(--title-size\)/);
  // The composer card is laid out in the shell, which the keyboard sizes.
  assert.match(rule('.app'), /top: var\(--app-top, 0px\)/);
  assert.match(rule('.app'), /height: var\(--app-height, 100dvh\)/);
  assert.doesNotMatch(rule('.composer'), /position: (fixed|absolute)/);
  assert.match(rule('.composer'), /flex: none/);
});

test('the backdrop is drawn in the page, still, and reaches nothing outside it', () => {
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const backdrop = /<div class="backdrop" aria-hidden="true">([\s\S]*?)<\/div>/.exec(html)?.[1] || '';
  assert.match(backdrop, /<svg[^>]*>[\s\S]*<\/svg>/);
  // It refers to nothing but its own gradients.
  assert.doesNotMatch(backdrop, /<(script|image|animate|set|use)\b|href=|url\((?!#bd-)/);
  assert.doesNotMatch(rule('.backdrop'), /animation|transition/);
  assert.match(rule('.backdrop'), /pointer-events: none/);
});

// The drawers: the desktop's workspace rail and tool rail on the phone.

test('badgeInitials writes a workspace badge as the desktop does: the first letters of two words, else a word’s first two', () => {
  assert.equal(badgeInitials('gentle-shell-gpui'), 'GS');
  assert.equal(badgeInitials('egdev-dashboard'), 'ED');
  assert.equal(badgeInitials('my app'), 'MA');
  assert.equal(badgeInitials('élan vital'), 'ÉV');
  assert.equal(badgeInitials('2024_notes'), '2N');
  assert.equal(badgeInitials('foo'), 'Fo');
  assert.equal(badgeInitials('x'), 'X');
  assert.equal(badgeInitials('--'), '·');
  assert.equal(badgeInitials(''), '·');
});

test('projectGroups groups each machine’s sessions by their folder, counts them and marks the current one', () => {
  const machines = [
    { id: 'pc', name: 'pc', status: 'connected', sessions: [
      { id: 'a', title: 'Landing', cwd: 'E:\\DEV\\egdev-dashboard', state: 'idle' },
      { id: 'b', title: 'Phone parity', cwd: 'E:\\DEV\\gentle-shell-gpui', state: 'working' },
      { id: 'c', title: '', cwd: 'E:\\DEV\\gentle-shell-gpui\\', state: 'waiting' },
      { id: 'd', title: 'Scratch', state: 'idle' },
    ] },
    { id: 'mac', name: 'mac', status: 'unreachable', sessions: [{ id: 'e', title: 'Labels', cwd: '/Users/me/gentle-shell-gpui', state: 'error' }] },
    { id: 'idle', name: 'nas', status: 'connected', sessions: [] },
  ];
  const shape = (groups) => groups.map((g) => ({ machine: g.machine.id, name: g.name, path: g.path, initials: g.initials, sessions: g.sessions.map((x) => x.session.id), current: g.current }));
  assert.deepEqual(shape(projectGroups(machines, { machine: 'pc', session: 'b' })), [
    { machine: 'pc', name: 'egdev-dashboard', path: 'E:\\DEV\\egdev-dashboard', initials: 'ED', sessions: ['a'], current: false },
    { machine: 'pc', name: 'gentle-shell-gpui', path: 'E:\\DEV\\gentle-shell-gpui', initials: 'GS', sessions: ['b', 'c'], current: true },
    { machine: 'pc', name: '', path: '', initials: '·', sessions: ['d'], current: false },
    { machine: 'mac', name: 'gentle-shell-gpui', path: '/Users/me/gentle-shell-gpui', initials: 'GS', sessions: ['e'], current: false },
  ]);
  // No session open, or none listed yet: nothing current, no groups.
  assert.equal(projectGroups(machines).some((g) => g.current), false);
  assert.deepEqual(projectGroups(null), []);
  assert.deepEqual(projectGroups([{ id: 'x', name: 'x' }]), []);
});

test('placeSession puts a session under the workspace whose folder holds its own, the deepest, as the desktop does', () => {
  // The cases of gentle_core::remote_machines::place_sessions' own tests.
  const roots = ['/code', '/code/app', 'C:\\Work\\Site'];
  const placed = ['/code/app/src', '/code/app/', '/code/other', '/codex', 'c:/work/site/web', '/tmp/scratch', undefined, null]
    .map((cwd) => placeSession(cwd, roots, true));
  assert.deepEqual(placed, [1, 1, 0, -1, 2, -1, -1, -1]);
  // Case matters where the file system tells it apart.
  assert.equal(placeSession('/Code/app', ['/code'], false), -1);
  // Two workspaces on the same folder: the first.
  assert.equal(placeSession('/code', ['/code', '/code/'], false), 0);
  // However Windows spells it: separators, a trailing one, drive case, `\\?\`.
  const desk = ['E:\\DEV\\gentle-shell-gpui'];
  for (const cwd of ['E:\\DEV\\gentle-shell-gpui', 'e:/dev/gentle-shell-gpui/crates', 'E:\\DEV\\gentle-shell-gpui\\', '\\\\?\\E:\\DEV\\gentle-shell-gpui\\web']) {
    assert.equal(placeSession(cwd, desk, true), 0, cwd);
  }
  assert.equal(placeSession('E:\\DEV\\gentle-shell-gpui-old', desk, true), -1);
  assert.equal(placeSession('\\\\?\\UNC\\server\\share\\app', ['\\\\server\\share'], true), 0);
  // On Unix a backslash is part of a name.
  assert.equal(placeSession('/code\\app', ['/code'], false), -1);
  assert.equal(placeSession('/anything', ['/'], false), 0);
  assert.equal(placeSession('/code', [], false), -1);
});

test('desktopWorkspaces keeps each workspace’s name, folder, an icon the phone draws and a badge color, and nothing that is not one', () => {
  assert.deepEqual(desktopWorkspaces({ machine: 'this', workspaces: [
    { name: 'gentle-shell-gpui', root: 'E:\\DEV\\gentle-shell-gpui', color: 'info' },
    { name: 'Site', root: '/srv/site', icon: 'code', color: 'teal' },
    { name: 'Bot', root: '/srv/bot', icon: 'rocket', color: 'purple' },
    { name: 'Odd', root: '/srv/odd', icon: 'constructor', color: 'toString' },
    { name: 'No root' },
    { root: '/no/name' },
    null,
  ] }), { machine: 'this', workspaces: [
    { name: 'gentle-shell-gpui', root: 'E:\\DEV\\gentle-shell-gpui', icon: null, color: 'info' },
    { name: 'Site', root: '/srv/site', icon: 'code', color: 'teal' },
    // An icon the phone has no drawing of: the initials stand in.
    { name: 'Bot', root: '/srv/bot', icon: null, color: 'purple' },
    { name: 'Odd', root: '/srv/odd', icon: null, color: null },
  ] });
  assert.deepEqual(desktopWorkspaces({ machine: 'this', workspaces: [] }), { machine: 'this', workspaces: [] });
  for (const answer of [null, {}, { machine: 'this' }, { workspaces: [] }, { machine: 'this', workspaces: {} }, 'text']) {
    assert.equal(desktopWorkspaces(answer), null, JSON.stringify(answer));
  }
});

test('desktopWorkspaces leaves out a workspace whose folder or name is empty or blank, so it never takes every session', () => {
  const read = desktopWorkspaces({ machine: 'this', workspaces: [
    { name: 'All', root: '', color: 'info' },
    { name: 'Blank', root: '  \t', color: 'teal' },
    { name: '', root: '/srv/nameless' },
    { name: '   ', root: '/srv/blank-name' },
    { name: 'Site', root: '/srv/site', icon: 'code', color: 'teal' },
  ] });
  assert.deepEqual(read, { machine: 'this', workspaces: [{ name: 'Site', root: '/srv/site', icon: 'code', color: 'teal' }] });
  const machines = [{ id: 'this', name: 'box', os: 'linux', status: 'connected', sessions: [
    { id: 'a', cwd: '/srv/site/app', state: 'idle' },
    { id: 'b', cwd: '/home/me/notes', state: 'idle' },
  ] }];
  const groups = projectGroups(machines, null, read).map((g) => [g.name, g.initials, g.sessions.map((x) => x.session.id)]);
  assert.deepEqual(groups, [['Site', 'Si', ['a']], ['notes', 'No', ['b']]]);
  // Only workspaces like those: by folder, as with none.
  const blank = desktopWorkspaces({ machine: 'this', workspaces: [{ name: 'All', root: '' }, { name: ' ', root: ' ' }] });
  assert.deepEqual(blank, { machine: 'this', workspaces: [] });
  assert.deepEqual(projectGroups(machines, null, blank).map((g) => g.name), projectGroups(machines, null).map((g) => g.name));
});

test('projectGroups with the desktop’s workspaces groups that machine’s sessions under them in their order, the rest by their own folder after them, other machines by folder', () => {
  const machines = [
    { id: 'mac', name: 'mac', os: 'macos', status: 'connected', sessions: [{ id: 'e', title: 'Labels', cwd: '/Users/me/site', state: 'idle' }] },
    { id: 'this', name: 'pc', os: 'windows', status: 'connected', sessions: [
      { id: 'a', title: 'Landing', cwd: 'E:\\DEV\\egdev-dashboard', state: 'idle' },
      { id: 'b', title: 'Phone parity', cwd: 'e:\\dev\\gentle-shell-gpui\\crates', state: 'working' },
      { id: 'c', title: 'Scratch', cwd: 'D:\\tmp', state: 'idle' },
      { id: 'd', title: 'Nowhere', state: 'idle' },
      { id: 'f', title: 'Repo', cwd: 'E:\\DEV\\gentle-shell-gpui', state: 'waiting' },
      { id: 'g', title: 'Short', cwd: 'E:\\DEV\\AUTOMATIZAR VIDEO', state: 'idle' },
      { id: 'h', title: 'Thumbnails', cwd: 'E:\\DEV\\AUTOMATIZAR VIDEO\\', state: 'idle' },
    ] },
  ];
  const desktop = { machine: 'this', workspaces: [
    { name: 'gentle-shell-gpui', root: 'E:\\DEV\\gentle-shell-gpui', icon: null, color: 'info' },
    { name: 'Empty', root: 'F:\\empty', icon: 'code', color: 'teal' },
    { name: 'egdev', root: 'E:\\DEV\\egdev-dashboard', icon: null, color: null },
  ] };
  const shape = (groups) => groups.map((g) => ({ machine: g.machine.id, path: g.path, name: g.name, initials: g.initials, icon: g.icon, color: g.color, sessions: g.sessions.map((x) => x.session.id), current: g.current }));
  assert.deepEqual(shape(projectGroups(machines, { machine: 'this', session: 'b' }, desktop)), [
    // Another machine: by folder, as before.
    { machine: 'mac', path: '/Users/me/site', name: 'site', initials: 'Si', icon: null, color: null, sessions: ['e'], current: false },
    // The workspaces in the desktop's order, an empty one too, then the
    // sessions no workspace's folder holds, each under its own folder as
    // with no workspaces (one written with a trailing `\` shares it).
    { machine: 'this', path: 'E:\\DEV\\gentle-shell-gpui', name: 'gentle-shell-gpui', initials: 'GS', icon: null, color: 'info', sessions: ['b', 'f'], current: true },
    { machine: 'this', path: 'F:\\empty', name: 'Empty', initials: 'Em', icon: 'code', color: 'teal', sessions: [], current: false },
    { machine: 'this', path: 'E:\\DEV\\egdev-dashboard', name: 'egdev', initials: 'Eg', icon: null, color: null, sessions: ['a'], current: false },
    { machine: 'this', path: 'D:\\tmp', name: 'tmp', initials: 'Tm', icon: null, color: null, sessions: ['c'], current: false },
    { machine: 'this', path: '', name: '', initials: '·', icon: null, color: null, sessions: ['d'], current: false },
    { machine: 'this', path: 'E:\\DEV\\AUTOMATIZAR VIDEO', name: 'AUTOMATIZAR VIDEO', initials: 'AV', icon: null, color: null, sessions: ['g', 'h'], current: false },
  ]);
  // Case where the machine's file system tells it apart.
  const linux = [{ id: 'this', name: 'box', os: 'linux', sessions: [{ id: 'x', cwd: '/Code/app', state: 'idle' }] }];
  const onLinux = projectGroups(linux, null, { machine: 'this', workspaces: [{ name: 'code', root: '/code', icon: null, color: null }] });
  assert.deepEqual(shape(onLinux).map((g) => [g.name, g.initials, g.sessions]), [['code', 'Co', []], ['app', 'Ap', ['x']]]);
  // Only the session with no folder is outside them: one group for it alone.
  const inside = projectGroups([machines[1]], null, { machine: 'this', workspaces: [{ name: 'all', root: 'E:\\', icon: null, color: null }, { name: 'd', root: 'D:\\', icon: null, color: null }] });
  assert.deepEqual(shape(inside).map((g) => [g.name, g.sessions]), [['all', ['a', 'b', 'f', 'g', 'h']], ['d', ['c']], ['', ['d']]]);
  // None defined, none read, or another machine's: by folder, as before.
  const byFolder = shape(projectGroups(machines, null));
  for (const fallback of [null, { machine: 'this', workspaces: [] }, { machine: 'elsewhere', workspaces: desktop.workspaces }]) {
    assert.deepEqual(shape(projectGroups(machines, null, fallback)), byFolder, JSON.stringify(fallback));
  }
  assert.deepEqual(byFolder.map((g) => g.name), ['site', 'egdev-dashboard', 'crates', 'tmp', '', 'gentle-shell-gpui', 'AUTOMATIZAR VIDEO']);
});

test('drawerTools lists the tools of the tool drawer in the desktop rail’s order, the plan only while the agent has one', () => {
  assert.deepEqual(drawerTools({ plan: false }), ['changes', 'files', 'git', 'agents', 'jobs', 'session', 'stats', 'profiles', 'settings']);
  assert.deepEqual(drawerTools({ plan: true }), ['changes', 'files', 'git', 'agents', 'jobs', 'plan', 'session', 'stats', 'profiles', 'settings']);
});

test('drawerTools lists History after Session once the session’s extension offers it', () => {
  assert.deepEqual(drawerTools({ history: true }), ['changes', 'files', 'git', 'agents', 'jobs', 'session', 'history', 'stats', 'profiles', 'settings']);
  assert.deepEqual(drawerTools({ plan: true, history: true }), ['changes', 'files', 'git', 'agents', 'jobs', 'plan', 'session', 'history', 'stats', 'profiles', 'settings']);
});

test('historyRow names a past conversation by its name, else its first message, with when it was last used, its messages and whether it runs now', () => {
  const now = Date.now();
  assert.deepEqual(
    historyRow({ id: 'a', name: '  Fix the login  ', modified: now - 5 * 60_000, messageCount: 12, firstMessage: 'hello', project: 'w', current: false }),
    { id: 'a', title: 'Fix the login', when: '5m ago', count: '12 messages', current: false },
  );
  assert.deepEqual(
    historyRow({ id: 'b', modified: now, messageCount: 1, firstMessage: 'Add a History tool', project: 'w', current: true }),
    { id: 'b', title: 'Add a History tool', when: 'just now', count: '1 message', current: true },
  );
  // No count when Pi counted none, nothing for a time it can’t read, the id
  // when nothing else names it, and current only when it says so.
  assert.deepEqual(
    historyRow({ id: 'c', name: ' ', modified: 'yesterday', messageCount: -1, firstMessage: '  ', current: 'yes' }),
    { id: 'c', title: 'c', when: '', count: '', current: false },
  );
  for (const entry of [null, 'a', {}, { id: '' }, { id: 7 }]) assert.equal(historyRow(entry), null);
});

test('historyPage keeps the rows of the pages read so far and the next page’s cursor; a first page starts over, and an answer that is no page is null', () => {
  const entry = (id, current = false) => ({ id, modified: Date.now(), firstMessage: `about ${id}`, project: 'w', current });
  const ids = (shown) => shown.rows.map((row) => row.id);
  const first = historyPage(null, { sessions: [entry('a', true), entry('b')], nextCursor: 'c1' });
  assert.deepEqual(ids(first), ['a', 'b']);
  assert.equal(first.cursor, 'c1');
  assert.equal(first.rows[0].current, true);
  // The next page adds what isn’t shown yet: a conversation used meanwhile
  // is not listed twice, and an entry with no id is left out.
  const second = historyPage(first, { sessions: [entry('b'), entry('c'), { id: '' }] }, true);
  assert.deepEqual(ids(second), ['a', 'b', 'c']);
  assert.equal(second.cursor, null);
  assert.deepEqual(ids(first), ['a', 'b'], 'the page before stays as it was');
  // Read anew, the first page replaces what was shown; an empty cursor is none.
  const again = historyPage(second, { sessions: [entry('d')], nextCursor: '' });
  assert.deepEqual(ids(again), ['d']);
  assert.equal(again.cursor, null);
  assert.deepEqual(historyPage(null, { sessions: [] }), { rows: [], cursor: null });
  for (const answer of [null, undefined, {}, { sessions: 'a' }, []]) assert.equal(historyPage(first, answer, true), null);
});

test('gitView reads a git answer: the branches with the checked-out one and how far each is from its upstream, or the commits with hash, author and how long ago; anything else is null', () => {
  const now = Math.floor(Date.now() / 1000);
  assert.deepEqual(gitView({
    type: 'git', view: 'branches', branch: 'main', commits: [], truncated: false,
    branches: [
      { name: 'main', current: true, upstream: 'origin/main', ahead: 0, behind: 3 },
      { name: 'old', current: false, upstream: 'origin/old' },
      { name: 'local', current: false },
      { name: '', current: false },
    ],
  }), {
    view: 'branches', branch: 'main', truncated: false,
    rows: [
      { title: 'main', current: true, line: 'origin/main · ↑0 ↓3' },
      { title: 'old', current: false, line: 'origin/old · gone' },
      { title: 'local', current: false, line: '' },
    ],
  });
  // A detached HEAD has no branch; a commit with no subject goes by its
  // hash, one with no time it can read says so.
  assert.deepEqual(gitView({
    type: 'git', view: 'log', branch: null, branches: [], truncated: true,
    commits: [
      { hash: 'abc1234567', short: 'abc1234', subject: 'Fix it', author: 'Ann Lee', time: now - 2 * 3600 },
      { hash: 'def4567890', short: 'def4567', subject: '  ', author: '', time: 'soon' },
      { hash: 'x', short: '', subject: 'no hash', author: 'x', time: now },
    ],
  }), {
    view: 'log', branch: null, truncated: true,
    rows: [
      { title: 'Fix it', current: false, line: 'abc1234 · Ann Lee · 2h' },
      { title: 'def4567', current: false, line: 'def4567 · unknown time' },
    ],
  });
  for (const answer of [null, {}, { error: 'not a git repository' }, { type: 'git', view: 'status', branches: [], commits: [] }, { type: 'git', view: 'log', branches: [] }, { type: 'file', view: 'log', branches: [], commits: [] }]) {
    assert.equal(gitView(answer), null, JSON.stringify(answer));
  }
});

test('fileEntries lists a folder answer as the desktop’s file tree does: folders first, then files, each by name regardless of case, .git left out; anything else is null', () => {
  assert.deepEqual(fileEntries({
    type: 'folder', path: '/w',
    entries: [
      { name: 'b.md', dir: false },
      { name: 'src', dir: true, repo: false },
      { name: '.git', dir: true },
      { name: 'A.txt', dir: false },
      { name: '.env', dir: false },
      { name: 'Docs', dir: true },
      { name: 'a.txt' },
      { name: '', dir: false },
      { dir: true },
      null,
    ],
  }), [
    { name: 'Docs', dir: true },
    { name: 'src', dir: true },
    { name: '.env', dir: false },
    { name: 'A.txt', dir: false },
    { name: 'a.txt', dir: false },
    { name: 'b.md', dir: false },
  ]);
  assert.deepEqual(fileEntries({ type: 'folder', path: '/w', entries: [] }), []);
  for (const answer of [null, {}, { error: 'denied' }, { type: 'folder', path: '/w' }, { type: 'file', entries: [] }]) {
    assert.equal(fileEntries(answer), null, JSON.stringify(answer));
  }
});

test('fileSize writes a size as the desktop’s file viewer does: bytes, then KB and MB with one decimal', () => {
  assert.equal(fileSize(0), '0 B');
  assert.equal(fileSize(1023), '1023 B');
  assert.equal(fileSize(1024), '1.0 KB');
  assert.equal(fileSize(262144), '256.0 KB');
  assert.equal(fileSize(1024 * 1024 - 1), '1024.0 KB');
  assert.equal(fileSize(1024 * 1024), '1.0 MB');
  assert.equal(fileSize(5 * 1024 * 1024 + 512 * 1024), '5.5 MB');
});

test('fileView reads a file answer: its text as it came, its size written out and whether it was cut; anything else is null', () => {
  assert.deepEqual(fileView({ type: 'file', id: 'web-file-1', path: '/w/src/a.rs', size: 2048, text: 'fn main() {}\n', truncated: false }),
    { path: '/w/src/a.rs', size: '2.0 KB', text: 'fn main() {}\n', truncated: false });
  assert.deepEqual(fileView({ type: 'file', path: '/w/big.log', size: 300000, text: '<b>x</b>', truncated: true }),
    { path: '/w/big.log', size: '293.0 KB', text: '<b>x</b>', truncated: true });
  assert.deepEqual(fileView({ type: 'file', path: '/w/empty', size: 0, text: '' }), { path: '/w/empty', size: '0 B', text: '', truncated: false });
  for (const answer of [null, {}, { error: 'not a text file' }, { type: 'file', path: '/w/a', size: 1 }, { type: 'file', path: '/w/a', size: -1, text: '' }, { type: 'file', path: '/w/a', size: '1', text: '' }, { type: 'folder', path: '/w/a', size: 1, text: '' }]) {
    assert.equal(fileView(answer), null, JSON.stringify(answer));
  }
});

test('drawerStep opens one drawer at a time, opens a tool in the right one, and goes back one level', () => {
  const closed = { side: null, tool: null };
  const left = { side: 'left', tool: null };
  const right = { side: 'right', tool: null };
  const agents = { side: 'right', tool: 'agents' };
  assert.deepEqual(drawerStep(closed, { type: 'open', side: 'left' }), left);
  assert.deepEqual(drawerStep(closed, { type: 'open', side: 'right' }), right);
  // One open: the other stays shut.
  assert.deepEqual(drawerStep(left, { type: 'open', side: 'right' }), left);
  assert.deepEqual(drawerStep(agents, { type: 'open', side: 'left' }), agents);
  // A tool opens in the right drawer from anywhere, and replaces another.
  assert.deepEqual(drawerStep(closed, { type: 'tool', tool: 'agents' }), agents);
  assert.deepEqual(drawerStep(left, { type: 'tool', tool: 'agents' }), agents);
  assert.deepEqual(drawerStep(agents, { type: 'tool', tool: 'jobs' }), { side: 'right', tool: 'jobs' });
  // Back: from a tool to the list, from a list to closed.
  assert.deepEqual(drawerStep(agents, { type: 'back' }), right);
  assert.deepEqual(drawerStep(right, { type: 'back' }), closed);
  assert.deepEqual(drawerStep(left, { type: 'back' }), closed);
  assert.deepEqual(drawerStep(closed, { type: 'back' }), closed);
  assert.deepEqual(drawerStep(agents, { type: 'close' }), closed);
});

test('the drawers keep the floors: 44 px targets, laid out in the shell, a strip of the conversation in sight, and sliding only by class', () => {
  for (const target of ['.sess', '.dtool', '.fbtn', '.dback', '.phead']) assert.match(rule(target), /min-height: 44px/, target);
  // In the screen, inside the shell the keyboard sizes: no fixed layer of their own.
  assert.match(rule('.screen'), /position: relative/);
  assert.match(rule('.drawer'), /position: absolute/);
  // The scrim covers the whole viewport, so a tap anywhere outside closes them.
  assert.match(rule('.scrim'), /position: fixed; inset: 0/);
  // From the screen's edges, inside a notch's inset, past the centred column.
  assert.match(rule('.drawer.left'), /left: calc\(env\(safe-area-inset-left\) \+ var\(--gutter\) - var\(--pad-l\)\)/);
  assert.match(rule('.drawer.right'), /right: calc\(env\(safe-area-inset-right\) \+ var\(--gutter\) - var\(--pad-r\)\)/);
  assert.match(rule('.drawer'), /width: min\(20rem, calc\(100vw - env\(safe-area-inset-left\) - env\(safe-area-inset-right\) - 3\.5rem\)\)/);
  assert.match(rule('.drawer.wide'), /width: min\(calc\(100vw - env\(safe-area-inset-left\) - env\(safe-area-inset-right\) - 2 \* var\(--gutter\)\), calc\(var\(--col\) - 2 \* var\(--gutter\)\)\)/);
  assert.match(rule('.dbody'), /overflow-y: auto/);
  assert.match(rule('.dbody'), /overscroll-behavior: contain/);
  assert.doesNotMatch(rule('.drawer'), /transition/);
  assert.match(rule('.drawer.slide'), /transition: transform/);
});

test('edgeSwipe opens a drawer only from a narrow edge, on a mostly sideways move toward the middle, and gives up on a scroll', () => {
  const box = { left: 0, right: 390 };
  const at = (x, y = 300) => ({ x, y });
  assert.equal(edgeSwipe(at(10), at(60, 305), box), 'left');
  assert.equal(edgeSwipe(at(380), at(330, 296), box), 'right');
  // Not far enough yet.
  assert.equal(edgeSwipe(at(10), at(30), box), null);
  // Away from the edges, or outward.
  assert.equal(edgeSwipe(at(40), at(140), box), null);
  assert.equal(edgeSwipe(at(10), at(-40), box), null);
  assert.equal(edgeSwipe(at(380), at(430), box), null);
  // Diagonal: not yet sideways enough.
  assert.equal(edgeSwipe(at(10), at(60, 330), box), null);
  // Mostly down or up: a scroll, given up.
  assert.equal(edgeSwipe(at(10), at(14, 330), box), 'cancel');
  // The box is the shell's, wherever it sits on a wide screen.
  assert.equal(edgeSwipe(at(210), at(260), { left: 200, right: 840 }), 'left');
});

test('a message’s text can be selected, a part of it copied the phone’s own way: nothing turns selection or its menu off', () => {
  assert.equal(css.match(/[^{}]*\{[^{}]*(user-select|touch-callout):\s*none[^{}]*\}/g), null);
});

test('a message’s actions button and a link’s copy button are 44 px targets', () => {
  assert.match(rule('.msgact'), /min-width: 44px/);
  assert.match(rule('.msgact'), /min-height: 44px/);
  // The link's button is small in the line; its target reaches 44 px.
  assert.match(rule('.link .copy::before'), /inset: -8px/);
  assert.match(rule('.link .copy'), /width: 28px/);
  assert.match(rule('.link .copy'), /height: 28px/);
  // The link's text is cut to the line, its whole address in its title.
  assert.match(rule('.link a'), /text-overflow: ellipsis/);
});

test('a code block’s copy button is a 44 px target over the code’s corner', () => {
  assert.match(rule('.md .code .copy'), /min-width: 44px/);
  assert.match(rule('.md .code .copy'), /min-height: 44px/);
  assert.match(rule('.md .code .copy'), /position: absolute/);
});

test('the Profiles sheet names the machine whose profiles it shows when it is not the host', () => {
  const there = profilesOf({ id: 'ssh://me@bee', name: 'bee', host: false });
  assert.equal(there.title, 'Profiles on bee');
  assert.equal(there.using('openai'), 'Using \u201copenai\u201d in this session on bee.');
  assert.equal(there.failed('the session did not answer the request'), 'bee can\u2019t show its profiles here: the session did not answer the request');
  assert.match(there.empty, /No profiles on bee yet/);
  const here = profilesOf({ id: 'this', name: 'mac', host: true });
  assert.equal(here.title, 'Profiles');
  assert.equal(here.using('openai'), 'Using \u201copenai\u201d in this session.');
  assert.equal(here.failed('nope'), 'nope');
  assert.equal(profilesOf(null).title, 'Profiles');
});

const botCatalog = JSON.parse(readFileSync(new URL('../../../core/locales/en.json', import.meta.url), 'utf8'));
const thisBot = '0000000000000001';
const thatBot = '0000000000000002';
const machinesForBots = [
  { id: 'one', name: 'One', status: 'connected' },
  { id: 'ssh://two', name: 'Two', status: 'connected' },
  { id: 'off', name: 'Off', status: 'unreachable' },
  { id: 'legacy', name: 'Legacy', status: 'connected' },
];
const answer = (data, status = 200) => ({ ok: status === 200, status, json: async () => data });

// The bot screen: one bot of one machine, its assignments as Inbox cards.
const settle = () => new Promise((resolve) => setImmediate(resolve));
const session = (n) => `00000000000000${n}0`;
const two = 'ssh://two';
const ofClass = (root, cls) => all(root).filter((n) => String(n.className || n.getAttribute?.('class') || '').split(' ').includes(cls));
const buttonNamed = (root, name) => byTag(root, 'BUTTON').find((b) => b.textContent === name || b.getAttribute('aria-label') === name);
const cardsOf = (root) => ofClass(root, 'card');
const titleOf = (card) => ofClass(card, 'ct')[0].textContent;
const heads = (root) => byTag(root, 'H2').filter((h2) => hasClass(h2, 'shead') || ofClass(h2, 'shead').length)
  .map((h2) => [ofClass(h2, 'eyebrow')[0].textContent, ofClass(h2, 'count')[0].textContent]);
const work = (n, text = `Work ${n}`) => ({ id: `00000000000000a${n}`, botId: thisBot, submissionId: `w${n}`, text, state: 'queued' });
const runRoute = 'api/bot-assignment-run';

// A bot Notes on Two whose list the test controls; anything else goes to `other`.
function openBot(t, { list, other = () => assert.fail('unexpected request'), machines = machinesForBots, target = { machine: two, bot: thisBot },
  bots = (machine) => answer({ machine, bots: [{ id: thisBot, name: 'Notes' }] }) }) {
  fakeDom();
  const calls = [];
  t.mock.method(globalThis, 'fetch', (path, request) => {
    calls.push([path, request?.method ?? 'GET', request?.body ? JSON.parse(request.body) : undefined]);
    const url = new URL(path, 'https://phone.invalid/');
    const { machine, botId } = Object.fromEntries(url.searchParams);
    if (url.pathname === '/api/bots') return bots(machine);
    if (url.pathname === '/api/bot-assignments' && !request?.method) return list({ machine, botId });
    return other(path, request);
  });
  t.after(() => { delete globalThis.document; delete globalThis.Node; });
  function mount() {
    const root = new FakeElement('div');
    const view = app.botsScreen(root, botCatalog, target);
    view.machines(machines);
    return { root, view, calls, reopen() { view.leave(); return mount(); } };
  }
  return mount();
}
const reads = (calls) => calls.filter(([path, method]) => path.startsWith('api/bot-assignments?') && method === 'GET').length;
const posts = (calls) => calls.filter(([, method]) => method === 'POST').map(([path, , body]) => [path, body]);

test('the bot screen groups its assignments as Inbox cards by state, newest first, and a card with a session opens it', async (t) => {
  const runs = {
    [work(1).id]: { state: 'delivered', sessionId: session(1), sessionAvailable: true, activity: 'idle' },
    [work(2).id]: { state: 'notDelivered', sessionId: null, sessionAvailable: false, reason: 'the bot workspace is unavailable' },
    [work(3).id]: { state: 'queued', sessionId: null, sessionAvailable: false },
    [work(4).id]: { state: 'delivered', sessionId: session(4), sessionAvailable: true, activity: 'working' },
    // The machine's live sessions say this one now waits for the owner.
    [work(5).id]: { state: 'delivered', sessionId: session(5), sessionAvailable: true, activity: 'working' },
    [work(6).id]: { state: 'unconfirmed', sessionId: session(6), sessionAvailable: false },
    [work(7).id]: { state: 'delivered', sessionId: session(7), sessionAvailable: false, unavailableReason: 'Saved conversation could not be resumed' },
    [work(8).id]: { state: 'notDelivered', sessionId: session(8), sessionAvailable: false, reason: 'the session ended' },
  };
  const machines = machinesForBots.map((m) => m.id === two
    ? { ...m, os: 'linux', sessions: [{ id: session(5), state: 'waiting', since: Date.now() - 120000, cwd: '/work/notes' }] }
    : m);
  const { root, calls } = openBot(t, {
    machines,
    list: ({ machine, botId }) => answer({ machine, botId, runs, assignments: [0, 1, 2, 3, 4, 5, 6, 7, 8].map((n) => work(n)) }),
  });
  await settle();
  assert.equal(byTag(root, 'H1')[0].textContent, 'Notes');
  assert.deepEqual(ofClass(byTag(root, 'HEADER')[0], 'chip').map((chip) => chip.textContent), ['Two']);
  assert.deepEqual(heads(root), [['Needs you', '1'], ['Working', '1'], ['Queued', '3'], ['Done', '4']]);
  const cards = cardsOf(root);
  assert.deepEqual(cards.map(titleOf), ['Work 5', 'Work 4', 'Work 8', 'Work 3', 'Work 2', 'Work 7', 'Work 6', 'Work 1', 'Work 0']);
  assert.deepEqual(cards.map((card) => card.tagName === 'A' ? card.getAttribute('href') : null), [
    `#/s/ssh%3A%2F%2Ftwo/${session(5)}`, `#/s/ssh%3A%2F%2Ftwo/${session(4)}`, null, null, null, null, null, `#/s/ssh%3A%2F%2Ftwo/${session(1)}`, null,
  ]);
  assert.deepEqual(routeParts(cards[0].getAttribute('href')), ['s', two, session(5)]);
  assert.deepEqual(cards.map((card) => ofClass(card, 'ca')[0]?.textContent ?? ''), [
    'Needs you', 'Working', 'Not delivered · the session ended', '', 'Not delivered · the bot workspace is unavailable',
    'Session unavailable · Saved conversation could not be resumed', 'Unconfirmed', 'Idle', 'Recorded',
  ]);
  // Queued work is one info tag, clock and word, instead of a line saying it.
  const queuedTag = ofClass(cards[3], 'st')[0];
  assert.equal(queuedTag.className, 'st info');
  assert.equal(queuedTag.textContent, 'Queued');
  assert.equal(ofClass(queuedTag, 'i').length, 1, 'with its clock');
  // Every section carries its mark, as the Inbox's do.
  const markOf = (h2) => ofClass(ofClass(h2, 'shead')[0], 'i')[0].childNodes[0].getAttribute('href');
  assert.deepEqual(byTag(root, 'H2').filter((h2) => ofClass(h2, 'shead').length).map(markOf),
    ['#i-error', '#i-mark', '#i-clock', '#i-check']);
  // A needs-you card keeps its state at the left and marks where the press goes.
  const reply = ofClass(cards[0], 'reply')[0];
  assert.ok(reply, 'the card that needs you shows Reply');
  assert.equal(reply.tagName, 'SPAN', 'a mark inside the link, not a second control');
  assert.equal(reply.textContent, 'Reply');
  assert.equal(ofClass(cards[0], 'st')[0].className.includes('need'), true);
  // Done work is one folded row, as the Inbox folds Open, and its cards show when asked.
  const doneCards = () => ofClass(root, 'cards').at(-1);
  const doneRow = () => ofClass(root, 'shead').find((el) => hasClass(el, 'rest'));
  assert.equal(doneRow().getAttribute('aria-expanded'), 'false');
  assert.equal(doneCards().hidden, true);
  await doneRow().click();
  assert.equal(doneCards().hidden, false);
  assert.equal(doneRow().getAttribute('aria-expanded'), 'true');
  assert.ok(cards[0].className.includes('need'), 'a card that needs the owner is amber');
  assert.equal(all(cards[0]).filter((n) => n.className === 'dot need').length, 1, 'with the amber dot');
  assert.equal(ofClass(cards[1], 'spin').length, 1, 'working spins');
  assert.equal(byTag(cards[0], 'TIME')[0]?.textContent, '2m', 'the live session gives the time');
  // Only queued work, or work that failed before a session was reserved, offers Start.
  assert.deepEqual(cards.map((card) => byTag(card, 'BUTTON').filter((b) => b.textContent === 'Start').length), [0, 0, 0, 1, 1, 0, 0, 0, 0]);
  // The title is clamped to two lines; a card without a session expands it in place.
  assert.ok(cards.every((card) => ofClass(card, 'clamp').length === 1));
  const toggle = ofClass(cards[3], 'ct')[0];
  assert.equal(toggle.tagName, 'BUTTON');
  await toggle.click();
  assert.equal(toggle.getAttribute('aria-expanded'), 'true');
  assert.equal(ofClass(cards[3], 'clamp').length, 0);
  assert.match(rule('.card .ct.clamp'), /-webkit-line-clamp: 2/);
  // No selectors, status checks or extra controls: the card is the reply.
  assert.equal(byTag(root, 'SELECT').length, 0);
  assert.equal(byTag(root, 'BUTTON').filter((b) => /Run status|Reply|Refresh|Open session|Queue assignment/
    .test(`${b.textContent}|${b.getAttribute('aria-label') ?? ''}`)).length, 0);
  assert.deepEqual(calls.map(([path, method]) => [path, method]), [
    ['api/bots?machine=ssh%3A%2F%2Ftwo', 'GET'], [`api/bot-daily?machine=${encodeURIComponent(two)}&botId=${thisBot}`, 'GET'],
    [`api/bot-assignments?machine=ssh%3A%2F%2Ftwo&botId=${thisBot}`, 'GET'],
  ], 'showing the bot only reads, and reads its schedule once for the row');
});

test('Start on a not-delivered card posts once, then the list reloads', async (t) => {
  const failed = { state: 'notDelivered', sessionId: null, sessionAvailable: false, reason: 'busy' };
  let run = failed;
  let finish;
  const { root, calls, reopen } = openBot(t, {
    list: ({ machine, botId }) => answer({ machine, botId, assignments: [work(2)], runs: { [work(2).id]: run } }),
    other: (path, request) => {
      assert.equal(path, runRoute);
      assert.deepEqual(JSON.parse(request.body), { machine: two, botId: thisBot, assignmentId: work(2).id });
      return new Promise((resolve) => { finish = resolve; });
    },
  });
  await settle();
  const start = buttonNamed(root, 'Start');
  const first = start.click();
  await start.click();
  assert.equal(posts(calls).length, 1, 'a second tap does not start again');
  assert.equal(buttonNamed(root, 'Starting…').disabled, true);
  const again = reopen();
  await settle();
  assert.equal(buttonNamed(again.root, 'Starting…').disabled, true, 'reopening keeps the start in flight');
  await buttonNamed(again.root, 'Starting…').click();
  assert.equal(posts(calls).length, 1);
  const before = reads(calls);
  run = { state: 'delivered', sessionId: session(1), sessionAvailable: true, activity: 'working' };
  finish(answer({ machine: two, botId: thisBot, assignmentId: work(2).id, ...run }));
  await first;
  await settle();
  assert.equal(reads(calls), before + 1, 'one list read after the start');
  const [card] = cardsOf(again.root);
  assert.equal(card.getAttribute('href'), `#/s/ssh%3A%2F%2Ftwo/${session(1)}`);
  assert.equal(buttonNamed(again.root, 'Start'), undefined);
  assert.equal(posts(calls).length, 1);
});

test('a start the server does not confirm says so on its card and never retries by itself', async (t) => {
  const { root, calls } = openBot(t, {
    list: ({ machine, botId }) => answer({ machine, botId, assignments: [work(3)], runs: { [work(3).id]: { state: 'queued', sessionId: null, sessionAvailable: false } } }),
    other: () => Promise.reject(new Error('lost')),
  });
  await settle();
  await buttonNamed(root, 'Start').click();
  await settle();
  assert.match(cardsOf(root)[0].textContent, /Couldn’t confirm the start\./);
  assert.equal(posts(calls).length, 1);
  assert.equal(reads(calls), 2, 'the list was read again');
});

test('the composer queues the work and starts it, keeping the text and the submission when it is not confirmed', async (t) => {
  // A non-loopback HTTP origin has getRandomValues, but not randomUUID.
  const httpCrypto = { getRandomValues: crypto.getRandomValues.bind(crypto) };
  t.mock.getter(globalThis, 'crypto', () => httpCrypto);
  const saved = [];
  const runs = {};
  let submits = 0;
  const { root, calls } = openBot(t, {
    list: ({ machine, botId }) => answer({ machine, botId, assignments: saved, runs }),
    other: async (path, request) => {
      const body = JSON.parse(request.body);
      if (path === runRoute) {
        runs[body.assignmentId] = { state: 'delivered', sessionId: session(1), sessionAvailable: true, activity: 'working' };
        return answer({ ...body, ...runs[body.assignmentId] });
      }
      assert.equal(path, 'api/bot-assignments');
      submits++;
      if (submits === 1) return answer({ error: 'could not save private bot assignment' });
      if (submits === 2) throw new Error('dropped connection');
      const assignment = { id: work(1).id, botId: thisBot, submissionId: body.submissionId, text: body.text, state: 'queued' };
      saved.push(assignment);
      return answer({ machine: two, assignment });
    },
  });
  await settle();
  assert.match(root.textContent, /Nothing yet\./, 'an empty bot says so quietly');
  const [form] = byTag(root, 'FORM');
  const [input] = byTag(root, 'TEXTAREA');
  const send = buttonNamed(root, 'Send');
  assert.equal(input.getAttribute('placeholder'), 'Give Notes work…');
  assert.equal(send.getAttribute('type'), 'submit');
  assert.equal(send.disabled, true, 'nothing to send yet');
  input.value = 'Review notes.';
  await input.fire('input');
  assert.equal(send.disabled, false);
  await form.fire('submit');
  assert.match(root.textContent, /The server refused the assignment\./);
  assert.equal(input.value, 'Review notes.');
  await form.fire('submit');
  assert.match(root.textContent, /The server didn’t confirm the assignment/);
  assert.equal(input.value, 'Review notes.');
  await form.fire('submit');
  await settle();
  const sent = posts(calls);
  assert.deepEqual(sent.map(([path]) => path), ['api/bot-assignments', 'api/bot-assignments', 'api/bot-assignments', runRoute]);
  assert.notEqual(sent[0][1].submissionId, sent[1][1].submissionId, 'a refused submission is not reused');
  assert.equal(sent[1][1].submissionId, sent[2][1].submissionId, 'the unconfirmed one is retried with the same id');
  assert.deepEqual(sent[2][1], { machine: two, botId: thisBot, submissionId: sent[2][1].submissionId, text: 'Review notes.' });
  assert.deepEqual(sent[3][1], { machine: two, botId: thisBot, assignmentId: work(1).id });
  assert.equal(input.value, '');
  assert.doesNotMatch(root.textContent, /refused|didn’t confirm/);
  const [card] = cardsOf(root);
  assert.equal(titleOf(card), 'Review notes.');
  assert.equal(card.getAttribute('href'), `#/s/ssh%3A%2F%2Ftwo/${session(1)}`);
  assert.deepEqual(heads(root), [['Working', '1']]);
});

test('the bot list reloads once per change of its machine’s sessions or a return to the app, never twice at once', async (t) => {
  let pending = [];
  const { view, calls } = openBot(t, {
    list: ({ machine, botId }) => new Promise((resolve) => pending.push(() => resolve(answer({ machine, botId, assignments: [] })))),
  });
  await settle();
  const flush = async () => {
    const now = pending;
    pending = [];
    for (const resolve of now) resolve();
    await settle();
  };
  await flush();
  assert.equal(reads(calls), 1);
  const withSessions = (on, sessions) => machinesForBots.map((m) => m.id === on ? { ...m, sessions } : m);
  view.machines(machinesForBots);
  view.machines(withSessions('one', [{ id: session(1), state: 'working' }]));
  await settle();
  assert.equal(reads(calls), 1, 'the same machines, or another machine’s sessions, read nothing');
  view.machines(withSessions(two, [{ id: session(1), state: 'working' }]));
  view.machines(withSessions(two, [{ id: session(1), state: 'waiting' }]));
  view.machines(withSessions(two, [{ id: session(1), state: 'idle' }]));
  await settle();
  assert.equal(reads(calls), 2, 'changes while a read is in flight wait for it');
  await flush();
  assert.equal(reads(calls), 3, 'then one more read covers all of them');
  await flush();
  assert.equal(reads(calls), 3);
  view.revive();
  view.revive();
  await flush();
  await flush();
  assert.equal(reads(calls), 5, 'coming back reads once, and once more for a return during that read');
  await flush();
  assert.equal(reads(calls), 5);
});

test('the bot screen says clearly when its machine is out of reach, without private bots, or without the bot', async (t) => {
  const { root, view, calls } = openBot(t, {
    list: ({ machine, botId }) => answer({ machine, botId, assignments: [work(1)] }),
    machines: machinesForBots.map((m) => m.id === two ? { ...m, status: 'unreachable' } : m),
  });
  await settle();
  assert.match(root.textContent, /This machine is not reachable\./);
  assert.equal(byTag(root, 'TEXTAREA')[0].disabled, true);
  assert.equal(calls.length, 0);
  view.machines(machinesForBots);
  await settle();
  assert.doesNotMatch(root.textContent, /not reachable/);
  assert.equal(titleOf(cardsOf(root)[0]), 'Work 1');
  assert.equal(byTag(root, 'TEXTAREA')[0].disabled, false);

  const unsupported = openBot(t, {
    target: { machine: 'legacy', bot: thisBot },
    bots: () => answer({ error: 'private bots are not available on this connection' }, 501),
    list: () => assert.fail('no list without bots'),
  });
  await settle();
  assert.match(unsupported.root.textContent, /Private bots are not available on this connection\./);
  assert.equal(byTag(unsupported.root, 'TEXTAREA')[0].disabled, true);

  const gone = openBot(t, { target: { machine: two, bot: thatBot }, list: () => assert.fail('no list for a missing bot') });
  await settle();
  assert.match(gone.root.textContent, /This bot isn’t on this machine anymore\./);
  assert.equal(byTag(gone.root, 'TEXTAREA')[0].disabled, true);
});

test('leaving the bot screen ignores late answers and reads nothing more', async (t) => {
  let lateList, lateSubmit;
  const { root, view, calls } = openBot(t, {
    list: ({ machine, botId }) => new Promise((resolve) => { lateList = () => resolve(answer({ machine, botId, assignments: [work(1, 'Late list')] })); }),
    other: (path, request) => {
      if (path === runRoute) return answer({ ...JSON.parse(request.body), state: 'delivered', sessionId: session(1), sessionAvailable: true });
      return new Promise((resolve) => { lateSubmit = () => resolve(answer({ machine: two, assignment: {
        id: work(2).id, botId: thisBot, submissionId: JSON.parse(request.body).submissionId, text: 'Do it.', state: 'queued',
      } })); });
    },
  });
  await settle();
  const [form] = byTag(root, 'FORM');
  const [input] = byTag(root, 'TEXTAREA');
  input.value = 'Do it.';
  await input.fire('input');
  const sending = form.fire('submit');
  const shown = root.textContent;
  view.leave();
  lateList();
  lateSubmit();
  await sending;
  await settle();
  assert.equal(root.textContent, shown, 'nothing late reaches the left screen');
  assert.equal(input.value, 'Do it.');
  assert.equal(reads(calls), 1, 'no list is read after leaving');
  assert.deepEqual(posts(calls).map(([path]) => path), ['api/bot-assignments', runRoute], 'work already sent still starts once');
});

// The Bots tab: every connected machine's bots with their latest assignment.
const assignment = (botId, n) => ({ id: `00000000000000c${n}`, botId, submissionId: `w${n}`, text: `Work ${n}`, state: 'queued' });
function openOverview(t, fetch) {
  fakeDom();
  const calls = [];
  t.mock.method(globalThis, 'fetch', (path, request) => {
    calls.push([path, request?.method]);
    return fetch(path, request);
  });
  t.after(() => { delete globalThis.document; delete globalThis.Node; });
  const root = new FakeElement('div');
  return { root, calls, view: app.botsOverview(root, botCatalog) };
}
const overviewRows = (root) => byTag(root, 'A').filter((a) => a.className.split(' ').includes('card')).map((a) => [a.getAttribute('href'), [
  ofClass(a, 'ct')[0].textContent, ofClass(a, 'ca')[0].textContent, ofClass(a, 'chip')[0].textContent,
]]);

test('a Bots tab right after Inbox lists every connected machine’s bots as Inbox cards with their latest state, only reading', async (t) => {
  fakeDom();
  t.after(() => { delete globalThis.document; delete globalThis.Node; });
  const tabs = app.sectionLinks(botCatalog);
  assert.deepEqual(tabs.map((a) => a.getAttribute('href')), ['#/all-bots', '#/machines', '#/stats', '#/settings']);
  assert.equal(tabs[0].textContent, 'Bots', 'a text tab, not an icon');
  assert.equal(tabs[0].className, 'tab');

  const { root, view, calls } = openOverview(t, async (path) => {
    const url = new URL(path, 'https://phone.invalid/');
    const { machine, botId } = Object.fromEntries(url.searchParams);
    if (url.pathname === '/api/bots') {
      if (machine === 'legacy') return answer({ error: 'private bots are not available on this connection' }, 501);
      return answer({ machine, bots: machine === 'one' ? [{ id: thisBot, name: 'Notes' }] : [{ id: thatBot, name: 'Daily' }] });
    }
    assert.equal(url.pathname, '/api/bot-assignments');
    if (botId === thisBot) return answer({ machine, botId, assignments: [assignment(botId, 1), assignment(botId, 2)], runs: {
      '00000000000000c1': { state: 'queued', sessionId: null, sessionAvailable: false },
      '00000000000000c2': { state: 'delivered', sessionId: '0000000000000010', sessionAvailable: true, activity: 'working' },
    } });
    return answer({ machine, botId, assignments: [] });
  });
  view.machines(null);
  assert.match(root.textContent, /Loading bots…/);
  view.machines(machinesForBots);
  await settle();
  assert.deepEqual(overviewRows(root), [
    [`#/bots/one/${thisBot}`, ['Notes', 'Working', 'One']],
    [`#/bots/ssh%3A%2F%2Ftwo/${thatBot}`, ['Daily', 'No assignments yet.', 'Two']],
  ]);
  const [working] = cardsOf(root);
  assert.equal(ofClass(working, 'spin').length, 1, 'the row shows its state like a session card');
  assert.deepEqual(heads(root), [['One', '1'], ['Two', '1']]);
  assert.ok(calls.every(([path, method]) => method === undefined && !/run|daily/.test(path)), 'the tab only reads lists');
  const before = calls.length;
  view.machines(machinesForBots);
  await settle();
  assert.equal(calls.length, before, 'the same machines are not read again on every machines event');
});

test('a Bots tab row opens that bot’s screen', async (t) => {
  const href = `#/bots/ssh%3A%2F%2Ftwo/${thatBot}`;
  assert.deepEqual(routeParts(href), ['bots', two, thatBot]);
  const { root } = openBot(t, {
    target: { machine: two, bot: thisBot },
    list: ({ machine, botId }) => answer({ machine, botId, assignments: [{ ...work(3), text: `History of ${machine}` }] }),
  });
  await settle();
  assert.match(root.textContent, /History of ssh:\/\/two/);
  assert.equal(byTag(root, 'FORM')[0].hidden, false, 'the composer is shown');
  assert.equal(byTag(root, 'A')[0].getAttribute('href'), '#/all-bots', 'back goes to the Bots tab');
});

test('the Bots tab skips machines without private bots or out of reach, and says so when none has bots', async (t) => {
  const { root, view, calls } = openOverview(t, async (path) => {
    const url = new URL(path, 'https://phone.invalid/');
    const machine = url.searchParams.get('machine');
    if (machine === 'legacy') return answer({ error: 'private bots are not available on this connection' }, 501);
    return answer({ machine, bots: [] });
  });
  view.machines(machinesForBots);
  await settle();
  assert.deepEqual(calls.map(([path]) => new URL(path, 'https://phone.invalid/').searchParams.get('machine')), ['one', 'ssh://two', 'legacy']);
  assert.deepEqual(overviewRows(root), []);
  assert.doesNotMatch(root.textContent, /Legacy|Off|not available|Couldn’t/);
  assert.match(root.textContent, /No private bots yet/);
  assert.match(root.textContent, /New bot/);
});

test('leaving the Bots tab ignores late replies and asks nothing more', async (t) => {
  let late;
  const { root, view, calls } = openOverview(t, (path) => {
    assert.match(path, /^api\/bots\?/);
    return new Promise((resolve) => { late = resolve; });
  });
  view.machines([machinesForBots[0]]);
  assert.match(root.textContent, /Loading bots…/);
  view.leave();
  late(answer({ machine: 'one', bots: [{ id: thisBot, name: 'Notes' }] }));
  await settle();
  assert.equal(calls.length, 1, 'no history is read after leaving');
  assert.doesNotMatch(root.textContent, /Notes/);
  assert.match(root.textContent, /Loading bots…/);
});

const dailyPath = 'api/bot-daily';
// Whether the time and weekdays are hidden, as for a server that has none.
const hiddenSchedule = (root) => {
  const time = byTag(root, 'INPUT').find((input) => input.getAttribute('type') === 'time');
  return all(root).some((node) => node.hidden && all(node).includes(time));
};

test('the bot’s settings show, set and turn off its scheduled work, ignoring answers after they close', async (t) => {
  const sent = [];
  let rule = { workKey: 'nightly-key', text: 'Review the notes.' };
  let lateSave;
  const view = openBot(t, {
    list: ({ machine, botId }) => answer({ machine, botId, assignments: [] }),
    other: async (path, request) => {
      if (request?.method === 'POST') {
        assert.equal(path, dailyPath);
        const body = JSON.parse(request.body);
        sent.push(body);
        const reply = answer({ machine: body.machine, botId: body.botId, daily: body.daily });
        if (sent.length === 2) return new Promise((resolve) => { lateSave = () => resolve(reply); });
        rule = body.daily;
        return reply;
      }
      assert.equal(path, `${dailyPath}?${new URLSearchParams({ machine: two, botId: thisBot })}`);
      return answer({ machine: two, botId: thisBot, daily: rule });
    },
  });
  await settle();
  const gear = () => buttonNamed(view.root, 'Bot settings');
  const dailyInput = () => byTag(view.root, 'TEXTAREA')[0];
  assert.equal(gear().className, 'iconbtn');
  assert.doesNotMatch(view.root.textContent, /Review the notes\./, 'the row says when, not what');
  assert.equal(view.calls.filter(([path]) => path.startsWith(dailyPath)).length, 1, 'read once, for its summary row');
  await settle();
  const row = ofClass(view.root, 'daily')[0];
  assert.equal(row.textContent.startsWith('Scheduled work'), true, 'the row names the scheduled work');
  assert.match(row.textContent, /every day/, 'and says when it runs');
  await gear().click();
  await settle();
  assert.equal(byTag(view.root, 'H1')[0].textContent, 'Settings');
  assert.match(view.root.textContent, /once a day at 00:00 UTC and starts by itself/);
  assert.ok(hiddenSchedule(view.root), 'a server without chosen times keeps the fixed-time panel');
  assert.match(view.root.textContent, /Scheduled work is on\./);
  assert.equal(dailyInput().value, 'Review the notes.');
  assert.doesNotMatch(view.root.textContent, /nightly-key/, 'the work key is not shown');
  dailyInput().value = 'Summarize yesterday.';
  await dailyInput().fire('input');
  await buttonNamed(view.root, 'Save scheduled work').click();
  assert.deepEqual(sent, [{ machine: two, botId: thisBot, daily: { workKey: 'nightly-key', text: 'Summarize yesterday.' } }]);
  assert.match(view.root.textContent, /Scheduled work is on\./);

  const offing = buttonNamed(view.root, 'Turn off').click();
  await buttonNamed(view.root, 'Notes').click();
  assert.equal(byTag(view.root, 'H1')[0].textContent, 'Notes', 'back returns to the bot');
  assert.equal(buttonNamed(view.root, 'Turn off'), undefined);
  lateSave();
  await offing;
  assert.doesNotMatch(view.root.textContent, /Scheduled work is off/);

  await gear().click();
  await settle();
  assert.match(view.root.textContent, /Scheduled work is on\./, 'the unconfirmed turn-off was not shown as done');
  await buttonNamed(view.root, 'Turn off').click();
  assert.match(view.root.textContent, /Scheduled work is off\./);
  assert.equal(dailyInput().value, '');
});

test('the bot screen keeps its header to its name and machine, and Settings reads its folder and instructions; older servers show nothing', async (t) => {
  const full = { id: thisBot, name: 'Notes', cwd: '/Users/me/work/notes', instructions: 'Summarize notes.\nKeep the links.' };
  const make = (entry) => openBot(t, {
    list: ({ machine, botId }) => answer({ machine, botId, assignments: [] }),
    other: async () => answer({ machine: two, botId: thisBot, daily: null }),
    bots: (machine) => answer({ machine, bots: [entry] }),
  });
  let view = make(full);
  await settle();
  // One line, as every header: the name and its machine. The folder is a
  // detail, and it lives in the bot's own settings.
  assert.equal(ofClass(view.root, 'chips')[0].childNodes.length, 1);
  assert.equal(ofClass(view.root, 'chip').length, 1);
  assert.doesNotMatch(ofClass(view.root, 'chips')[0].textContent, /work\/notes/);
  await buttonNamed(view.root, 'Bot settings').click();
  await settle();
  const text = view.root.textContent;
  assert.ok(text.indexOf('Folder') < text.indexOf('Scheduled work'));
  assert.ok(text.indexOf('Instructions') < text.indexOf('Scheduled work'));
  assert.match(text, /\/Users\/me\/work\/notes/);
  assert.match(text, /Summarize notes\.\nKeep the links\./);
  assert.equal(byTag(view.root, 'TEXTAREA').length, 1, 'only the scheduled work is editable');

  delete globalThis.document; delete globalThis.Node;
  view = make({ id: thisBot, name: 'Notes' });
  await settle();
  assert.equal(ofClass(view.root, 'chips')[0].childNodes.length, 1);
  await buttonNamed(view.root, 'Bot settings').click();
  await settle();
  assert.doesNotMatch(view.root.textContent, /Folder|Instructions/);
});

test('the bot’s settings pick a time and weekdays on the machine clock, keeping older rules as they are', async (t) => {
  const posts = [];
  const clock = { time: '14:05', utcOffsetMinutes: -300 };
  const rules = new Map([
    [`${two} ${thisBot}`, { workKey: 'notes', text: 'Review the notes.', time: '09:00', days: [1, 2, 3, 4, 5] }],
    [`${two} ${thatBot}`, { workKey: 'old', text: 'Old rule.' }],
  ]);
  let view;
  const open = async (bot) => {
    view = openBot(t, {
      target: { machine: two, bot },
      list: ({ machine, botId }) => answer({ machine, botId, assignments: [] }),
      bots: (machine) => answer({ machine, bots: [{ id: thisBot, name: 'Notes' }, { id: thatBot, name: 'Old' }] }),
      other: async (path, request) => {
        if (request?.method === 'POST') {
          const body = JSON.parse(request.body);
          posts.push(body);
          rules.set(`${body.machine} ${body.botId}`, body.daily);
          return answer({ machine: body.machine, botId: body.botId, daily: body.daily });
        }
        const { machine, botId } = Object.fromEntries(new URL(path, 'https://phone.invalid/').searchParams);
        return answer({ machine, botId, daily: rules.get(`${machine} ${botId}`) ?? null, clock });
      },
    });
    await settle();
    await buttonNamed(view.root, 'Bot settings').click();
    await settle();
  };
  const save = () => buttonNamed(view.root, 'Save scheduled work');
  const time = () => byTag(view.root, 'INPUT').find((input) => input.getAttribute('type') === 'time');
  const names = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const day = (name) => buttonNamed(view.root, name);
  const pressed = () => names.filter((name) => day(name).getAttribute('aria-pressed') === 'true');
  const setTime = (value) => { time().value = value; return time().fire('input'); };

  await open(thisBot);
  assert.match(view.root.textContent, /Runs Mon–Fri at 09:00, machine time, and starts by itself\./);
  assert.match(view.root.textContent, /Machine time now: 14:05 \(UTC-05:00\)/);
  assert.equal(hiddenSchedule(view.root), false);
  assert.equal(time().value, '09:00');
  assert.deepEqual(pressed(), ['Mon', 'Tue', 'Wed', 'Thu', 'Fri']);
  await setTime('07:30');
  await day('Sat').click();
  await day('Wed').click();
  await save().click();
  assert.deepEqual(posts, [{ machine: two, botId: thisBot,
    daily: { workKey: 'notes', text: 'Review the notes.', time: '07:30', days: [1, 2, 4, 5, 6] } }]);
  assert.match(view.root.textContent, /Runs Mon, Tue, Thu–Sat at 07:30, machine time/);
  // No day, or no valid time, can't be saved; all seven is every day.
  for (const name of ['Mon', 'Tue', 'Thu', 'Fri', 'Sat']) await day(name).click();
  assert.equal(save().disabled, true);
  for (const name of names) await day(name).click();
  await setTime('');
  assert.equal(save().disabled, true);
  await setTime('18:00');
  await save().click();
  assert.deepEqual(posts.at(-1).daily, { workKey: 'notes', text: 'Review the notes.', time: '18:00', days: [0, 1, 2, 3, 4, 5, 6] });
  assert.match(view.root.textContent, /Runs every day at 18:00, machine time/);

  // A rule from before chosen times stays at 00:00 UTC until its time or days change.
  await open(thatBot);
  assert.match(view.root.textContent, /Runs once a day at 00:00 UTC and starts by itself\./);
  assert.equal(time().value, '00:00');
  assert.deepEqual(pressed(), names);
  byTag(view.root, 'TEXTAREA')[0].value = 'Old rule, edited.';
  await byTag(view.root, 'TEXTAREA')[0].fire('input');
  await save().click();
  assert.deepEqual(posts.at(-1).daily, { workKey: 'old', text: 'Old rule, edited.' });
  assert.match(view.root.textContent, /00:00 UTC/);
  await day('Sun').click();
  await save().click();
  assert.deepEqual(posts.at(-1).daily, { workKey: 'old', text: 'Old rule, edited.', time: '00:00', days: [1, 2, 3, 4, 5, 6] });
  assert.match(view.root.textContent, /Runs Mon–Sat at 00:00, machine time/);
});

test('the bot’s settings delete the bot only after a confirmation, leave for the Bots tab, and say why a refusal happened', async (t) => {
  globalThis.location = { hash: '#/bots/x/y' };
  t.after(() => { delete globalThis.location; });
  const posts = [];
  const make = (reply) => {
    const view = openBot(t, {
      list: ({ machine, botId }) => answer({ machine, botId, assignments: [] }),
      other: async (path, request) => {
        if (request?.method === 'POST') {
          assert.equal(path, 'api/bot-delete');
          const body = JSON.parse(request.body);
          posts.push(body);
          return reply(body);
        }
        return answer({ machine: two, botId: thisBot, daily: null });
      },
    });
    return view;
  };
  const settings = async (view) => {
    await settle();
    assert.equal(buttonNamed(view.root, 'Delete bot…'), undefined, 'not in the bot’s own view');
    await buttonNamed(view.root, 'Bot settings').click();
    await settle();
  };
  let view = make((body) => answer({ machine: body.machine, botId: body.botId, deleted: true }));
  await settings(view);
  const text = view.root.textContent;
  assert.ok(text.indexOf('Scheduled work') < text.indexOf('Delete bot…'), 'below the scheduled work');
  assert.equal(buttonNamed(view.root, 'Delete bot…').className, 'btn sec small warn');
  await buttonNamed(view.root, 'Delete bot…').click();
  assert.match(view.root.textContent, /Its conversations are kept/);
  assert.equal(posts.length, 0, 'asking sends nothing');
  await buttonNamed(view.root, 'Cancel').click();
  assert.equal(buttonNamed(view.root, 'Delete'), undefined);
  assert.equal(posts.length, 0, 'cancelling sends nothing');
  await buttonNamed(view.root, 'Delete bot…').click();
  await buttonNamed(view.root, 'Delete').click();
  assert.deepEqual(posts, [{ machine: two, botId: thisBot }]);
  assert.equal(location.hash, '#/all-bots');
  delete globalThis.document; delete globalThis.Node;

  location.hash = '#/bots/x/y';
  view = make(() => answer({ error: 'a private bot assignment is being launched; try again once it has started' }));
  await settings(view);
  await buttonNamed(view.root, 'Delete bot…').click();
  await buttonNamed(view.root, 'Delete').click();
  assert.match(view.root.textContent, /being launched/, 'the server’s reason shows');
  assert.equal(location.hash, '#/bots/x/y', 'a refused delete stays');
  assert.ok(buttonNamed(view.root, 'Delete bot…'));
  delete globalThis.document; delete globalThis.Node;

  view = make(() => answer({ error: 'private bot deletion is not available on this connection' }, 501));
  await settings(view);
  await buttonNamed(view.root, 'Delete bot…').click();
  await buttonNamed(view.root, 'Delete').click();
  assert.match(view.root.textContent, /Deleting is not available on this connection/);
});

test('a reload failing after a confirmed delete still shows the bot as deleted and offers no second delete', async (t) => {
  fakeDom();
  t.after(() => { delete globalThis.document; delete globalThis.Node; });
  t.mock.method(globalThis, 'fetch', async () => answer({ machine: two, botId: thisBot, deleted: true }));
  let left = 0;
  const control = app.botDeleteControl((name) => botCatalog[`phone.bots.${name}`],
    () => ({ machine: two, botId: thisBot }), async () => { left += 1; throw new Error('reload failed'); });
  control.sync();
  await buttonNamed(control.el, 'Delete bot…').click();
  await buttonNamed(control.el, 'Delete').click();
  await settle();
  assert.equal(left, 1, 'it goes back to the Bots tab');
  assert.match(control.el.textContent, /Deleted\./);
  assert.doesNotMatch(control.el.textContent, /Couldn’t confirm/);
  assert.equal(buttonNamed(control.el, 'Delete bot…'), undefined, 'no Delete button comes back');
  assert.equal(buttonNamed(control.el, 'Delete'), undefined);
});

const PNG = 'iVBORw0KGgo=';
const pic = (mimeType = 'image/png', data = PNG) => ({ type: 'image', mimeType, data });

test('images in user messages and tool results are kept, live and from a snapshot', () => {
  const { c, loadSnapshot, applyRecord } = transcriptModel();
  loadSnapshot({
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'look' }, pic(), pic('image/svg+xml'), pic('image/jpeg', '')] },
      { role: 'assistant', content: [{ type: 'toolCall', id: 'r1', name: 'read', arguments: { path: 'shot.png' } }] },
      { role: 'toolResult', toolCallId: 'r1', content: [{ type: 'text', text: 'Read image file [image/png]' }, pic('image/webp')] },
    ],
    state: { isStreaming: true },
  });
  // A user message keeps its image blocks as they came: one the phone can't
  // draw shows as a placeholder (conversation.test.mjs). A tool result keeps
  // only the PNG, JPEG, WebP and GIF ones with data.
  assert.deepEqual(c.items[0], { kind: 'user', text: 'look', images: [pic(), pic('image/svg+xml'), pic('image/jpeg', '')] });
  assert.deepEqual(c.tools.get('r1').images, [{ mimeType: 'image/webp', data: PNG }]);
  assert.equal(c.tools.get('r1').output, 'Read image file [image/png]');

  applyRecord({ type: 'message_start', message: { role: 'user', content: [pic('image/gif')] } });
  assert.deepEqual(c.items.at(-1), { kind: 'user', text: '', images: [pic('image/gif')] });
  applyRecord({ type: 'tool_execution_start', toolCallId: 'r2', toolName: 'read', args: { path: 'b.jpg' } });
  assert.deepEqual(c.tools.get('r2').images, []);
  applyRecord({ type: 'tool_execution_end', toolCallId: 'r2', isError: false, result: { content: [pic('image/jpeg')] } });
  assert.deepEqual(c.tools.get('r2').images, [{ mimeType: 'image/jpeg', data: PNG }]);
});

// ---------------------------------------------------------------------------
// The polished client: bugs the audit found, and the motion that must be able to turn off.

// A DOM with what the screens use beyond FakeElement: a tree with parents, classes, data attributes, queries.
class Dom extends FakeElement {
  constructor(tag) { super(tag); this.dataset = {}; this.parent = null; this.value = ''; }
  get isConnected() { let n = this; while (n) { if (n.isRoot) return true; n = n.parent; } return false; }
  get children() { return this.childNodes.filter((n) => n instanceof FakeElement); }
  get classList() {
    const el = this;
    const names = () => String(el.className || '').split(' ').filter(Boolean);
    return {
      contains: (name) => names().includes(name),
      toggle(name, force) { const on = force ?? !names().includes(name); el.className = (on ? [...new Set([...names(), name])] : names().filter((x) => x !== name)).join(' '); return on; },
    };
  }
  append(...nodes) { super.append(...nodes); for (const n of nodes) if (n instanceof Dom) n.parent = this; }
  replaceChildren(...nodes) { for (const n of this.childNodes) if (n instanceof Dom) n.parent = null; super.replaceChildren(...nodes); for (const n of nodes) if (n instanceof Dom) n.parent = this; }
  remove() { if (this.parent) this.parent.childNodes = this.parent.childNodes.filter((n) => n !== this); this.parent = null; }
  before(...nodes) { const at = this.parent.childNodes.indexOf(this); this.parent.childNodes.splice(at, 0, ...nodes); for (const n of nodes) n.parent = this.parent; }
  replaceWith(node) { const at = this.parent.childNodes.indexOf(this); this.parent.childNodes[at] = node; node.parent = this.parent; this.parent = null; }
  closest() { return null; }
  querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null; }
  querySelectorAll(sel) {
    if (sel.startsWith('button')) { // the sheet's focusable elements
      return all(this).filter((n) => n !== this && (['BUTTON', 'INPUT', 'TEXTAREA', 'SELECT'].includes(n.tagName) || n.hasAttribute?.('href') || (n.hasAttribute?.('tabindex') && n.getAttribute('tabindex') !== '-1')));
    }
    const classes = sel.replace(':scope > ', '').split('.').filter(Boolean);
    const pool = sel.startsWith(':scope > ') ? this.children : all(this).filter((n) => n !== this);
    return pool.filter((n) => classes.every((c) => String(n.className || '').split(' ').includes(c)));
  }
}
const hasClass = (n, cls) => String(n.className || n.getAttribute?.('class') || '').split(' ').includes(cls);
const textOf = (el) => el.textContent.replace(/\s+/g, ' ').trim();

// Mounts a screen in a page of its own; `t` undoes the globals.
function page(t, machines = []) {
  const root = new Dom('div');
  root.isRoot = true;
  const appEl = new Dom('div');
  appEl.className = 'app';
  appEl.isRoot = true;
  const sources = [];
  const leaves = []; // the screens to leave before the page goes
  globalThis.Node = FakeNode;
  globalThis.document = {
    createElement: (tag) => new Dom(tag),
    createElementNS: (_, tag) => new Dom(tag),
    querySelector: () => appEl,
    addEventListener() {},
    removeEventListener() {},
    activeElement: null,
    visibilityState: 'visible',
  };
  globalThis.location = { hash: '' };
  globalThis.ResizeObserver = class { observe() {} disconnect() {} };
  globalThis.requestAnimationFrame = (fn) => setImmediate(fn);
  globalThis.cancelAnimationFrame = () => {};
  globalThis.EventSource = class {
    constructor(url) { this.url = url; this.readyState = 1; this.l = {}; sources.push(this); }
    addEventListener(name, fn) { (this.l[name] ||= []).push(fn); }
    close() { this.readyState = 2; }
    fire(name, data) { for (const fn of this.l[name] || []) fn({ data: JSON.stringify(data) }); }
  };
  globalThis.EventSource.CLOSED = 2;
  const bar = new Dom('p');
  app.useShell(root, bar);
  app.useTexts(botCatalog);
  Object.assign(app.state, { machines, linked: true, tried: true, filter: null, latest: new Map(), openShown: false });
  t.mock.method(globalThis, 'fetch', async (path, request) => answer({ ok: true, success: true, data: {}, session: 's9', _path: path, _body: request?.body }));
  t.after(() => {
    for (const leave of leaves) leave();
    for (const name of ['document', 'Node', 'location', 'ResizeObserver', 'requestAnimationFrame', 'cancelAnimationFrame', 'EventSource']) delete globalThis[name];
    app.useTexts(null);
    Object.assign(app.state, { machines: null, linked: false, tried: false });
  });
  return { root, appEl, bar, sources, leaves };
}
const studio = (sessions, extra = {}) => ({ id: 'm', name: 'studio', os: 'macos', host: true, status: 'connected', lastSeen: Date.now(), sessions, ...extra });

test('task-list boxes render as a tick inside their box, not as the composer’s box', () => {
  fakeDom();
  const rich = globalThis.document;
  const root = new FakeElement('div');
  root.append(...markdown('- [x] shipped\n- [ ] later'));
  delete globalThis.document; delete globalThis.Node;
  void rich;
  const boxes = all(root).filter((n) => String(n.className).split(' ').includes('cb'));
  assert.deepEqual(boxes.map((b) => b.className), ['cb on', 'cb']);
  assert.equal(byTag(boxes[0], 'SVG').length, 1, 'the done box holds its tick');
  assert.equal(boxes[1].childNodes.length, 0, 'the open box is empty');
  assert.equal(all(root).filter((n) => String(n.className).split(' ').includes('box')).length, 0, 'no class the composer’s .box rule would catch');
  assert.match(rule('.cb'), /display: grid/);
  assert.match(rule('.cb'), /place-items: center/);
});

test('a changed file’s diff never prints «null» and says when it was cut short', () => {
  fakeDom();
  const holder = new FakeElement('div');
  holder.replaceChildren(...app.diffNodes({ diff: '@@ -1 +1 @@\n-a\n+b' }));
  assert.ok(!holder.textContent.includes('null'));
  assert.equal(holder.childNodes.length, 1);
  holder.replaceChildren(...app.diffNodes({ diff: '@@ -1 +1 @@\n-a\n+b', truncated: true }));
  assert.match(holder.textContent, /cut short/);
  assert.ok(!holder.textContent.includes('null'));
  delete globalThis.document; delete globalThis.Node;
});

test('a card’s one line of text is plain words, not markdown', () => {
  assert.equal(app.plainLine('- Shipped phone access\n- more'), 'Shipped phone access');
  assert.equal(app.plainLine('## What **changed** in `app.css`'), 'What changed in app.css');
  assert.equal(app.plainLine('1. [the docs](https://x.y) are ready'), 'the docs are ready');
  assert.equal(app.plainLine('snake_case_name stays'), 'snake_case_name stays');
  assert.equal(app.plainLine(''), '');
});

test('an unreachable machine says Offline once, in its filter chip, with no notice row above the sections', (t) => {
  const { root, leaves } = page(t, [studio([]), { id: 'v', name: 'vps', status: 'unreachable', sessions: [] }, { id: 'w', name: 'wasp', status: 'unreachable', lastSeen: Date.now() - 60000, sessions: [] }]);
  leaves.push(app.inbox().leave);
  assert.equal(all(root).filter((n) => n.className === 'notice').length, 0, 'no notice row: the chip and the group say where it is');
  const chips = all(root).filter((n) => n.className === 'fb').map(textOf);
  assert.deepEqual(chips, ['All', 'studio', 'vps · Offline', 'wasp · Offline']);
  for (const line of chips.filter((chip) => /offline/i.test(chip))) assert.equal(line.match(/offline/gi).length, 1, line);
  assert.equal(all(root).filter((n) => /not reachable/i.test(textOf(n))).length, 0, 'the Inbox never says it twice');
});

test('the Inbox puts an unreachable machine’s sessions in Offline, dimmed and without a spinner', (t) => {
  const { root, leaves } = page(t, [studio([{ id: 'a', state: 'working', title: 'Alive', since: Date.now() }]),
    { id: 'v', name: 'vps', status: 'unreachable', sessions: [{ id: 'b', state: 'working', title: 'Gone', since: Date.now() }] }]);
  leaves.push(app.inbox().leave);
  const cards = all(root).filter((n) => String(n.className).split(' ').includes('card'));
  const gone = cards.find((c) => textOf(c).includes('Gone'));
  assert.ok(gone.className.includes('offline') && gone.className.includes('off'));
  assert.equal(all(gone).filter((n) => hasClass(n, 'spin')).length, 0, 'no spinner on stale work');
  assert.match(textOf(gone), /Offline/);
  const alive = cards.find((c) => textOf(c).includes('Alive'));
  assert.equal(all(alive).filter((n) => hasClass(n, 'spin')).length, 1, 'live work keeps its spinner');
});

test('when the host itself is gone every card stops spinning and says Offline', (t) => {
  const { root, leaves } = page(t, [studio([{ id: 'a', state: 'working', title: 'Alive', since: Date.now() }, { id: 'c', state: 'waiting', title: 'Asks', since: Date.now() }])]);
  const view = app.inbox();
  leaves.push(view.leave);
  assert.equal(all(root).filter((n) => hasClass(n, 'spin')).length, 1);
  app.state.linked = false;
  view.machines();
  assert.equal(all(root).filter((n) => hasClass(n, 'spin')).length, 0, 'the spinner is gone');
  const alive = all(root).find((n) => String(n.className).includes('card') && textOf(n).includes('Alive'));
  assert.match(textOf(alive), /Offline/);
  const asks = all(root).find((n) => String(n.className).includes('card') && textOf(n).includes('Asks'));
  assert.match(textOf(asks), /Needs you/, 'what waits for you still says so');
});

// The conversation of session `id` on machine `m`: its stream (fire its events) and its page.
function conversationOf(t, session, machine = studio([session])) {
  const env = page(t, [machine]);
  const view = app.conversation('m', session.id);
  env.leaves.push(() => view.leave());
  return { ...env, view, stream: env.sources.find((s) => s.url.startsWith('api/session')) };
}
const classed = (root, cls) => all(root).filter((n) => hasClass(n, cls));

test('an ended or failed session that sent no conversation stops loading and offers a new session in its folder', async (t) => {
  const { root, stream } = conversationOf(t, { id: 's4', state: 'error', title: 'Fix relay', cwd: '/work/api-server' });
  assert.match(root.textContent, /Loading the conversation…/);
  stream.fire('ended', { reason: 'that session’s agent stopped: the agent exited with code 3' });
  await settle();
  assert.doesNotMatch(root.textContent, /Loading the conversation…/);
  const card = classed(root, 'ended')[0];
  assert.equal(card.hidden, false);
  assert.ok(card.className.includes('error'), 'a failed session is marked as an error');
  assert.equal(textOf(card.childNodes[0]), 'This session stopped with an error');
  assert.match(textOf(card), /That session’s agent stopped: the agent exited with code 3/);
  assert.ok(buttonNamed(card, 'New session in api-server'), 'the way on');
  assert.equal(classed(root, 'composer')[0].hidden, true, 'no composer for a session that is over');
  assert.doesNotMatch(root.textContent, /No messages yet/);
});

test('an ended session that did send its conversation keeps it above the card', async (t) => {
  const { root, stream } = conversationOf(t, { id: 's5', state: 'idle', title: 'Done', cwd: '/work/dotfiles' });
  stream.fire('snapshot', { messages: [{ role: 'user', content: 'ship it' }], state: { isStreaming: false }, questions: [] });
  await settle();
  stream.fire('ended', { reason: 'the machine stopped' });
  await settle();
  assert.match(textOf(classed(root, 'tx')[0]), /ship it/);
  assert.equal(classed(root, 'ended')[0].hidden, false);
  assert.ok(!classed(root, 'ended')[0].className.includes('error'));
});

test('the working strip’s live region holds only its words; the ticking clock sits outside it', async (t) => {
  const { root, stream } = conversationOf(t, { id: 's1', state: 'working', title: 'Busy', since: Date.now() - 5000, cwd: '/work/x' });
  stream.fire('snapshot', { messages: [], state: { isStreaming: true }, questions: [] });
  await settle();
  const strip = classed(root, 'strip')[0];
  assert.equal(strip.hidden, false);
  const live = all(strip).filter((n) => n.getAttribute?.('role') === 'status');
  assert.equal(live.length, 1);
  assert.equal(textOf(live[0]), 'Working');
  assert.equal(classed(live[0], 'el').length, 0, 'no clock inside the live region');
  assert.equal(classed(strip, 'el').length, 1);
  assert.match(classed(strip, 'el')[0].textContent, /^\d+s$/);
});

test('a question waiting says so under the header, and the strip stays away once the session is over', async (t) => {
  const { root, stream } = conversationOf(t, { id: 's6', state: 'waiting', title: 'Asks', since: Date.now() - 5000, cwd: '/work/x' });
  stream.fire('snapshot', { messages: [], state: { isStreaming: false }, questions: [{ id: 'q1', method: 'confirm', title: 'Publish?' }] });
  await settle();
  const strip = classed(root, 'strip')[0];
  assert.equal(strip.hidden, false, 'a question is shown like work in progress');
  assert.ok(strip.className.includes('waits'), 'in the tone that asks');
  const live = all(strip).filter((n) => n.getAttribute?.('role') === 'status').map(textOf);
  assert.deepEqual(live, ['Needs you']);
  assert.equal(textOf(strip).includes('waiting for an answer'), true);
  // It sits under the header: the screen's own children, before the transcript.
  const screenOf = (el) => all(root).find((n) => n.childNodes?.includes(el));
  const header = classed(root, 'convhead')[0];
  const siblings = screenOf(header).childNodes;
  assert.equal(siblings.indexOf(strip), siblings.indexOf(header) + 1);
  stream.fire('ended', { reason: 'the machine stopped' });
  await settle();
  assert.equal(strip.hidden, true, 'over: the card above the composer explains');
});

test('a run of tool calls is one card: the count heads it and folds the rows, which keep their 44 px', async (t) => {
  const { root, stream } = conversationOf(t, { id: 's8', state: 'working', title: 'Busy', cwd: '/work/x' });
  stream.fire('snapshot', {
    messages: [{ role: 'assistant', content: [
      { type: 'toolCall', id: 't1', name: 'read', arguments: { path: 'a.css' } },
      { type: 'toolCall', id: 't2', name: 'bash', arguments: { command: 'cargo test' } },
    ] }, { role: 'toolResult', toolCallId: 't1', content: 'x' }],
    state: { isStreaming: true }, questions: [],
  });
  await settle();
  const header = () => ofClass(root, 'steps')[0];
  const rows = () => ofClass(root, 'tool');
  assert.equal(header().tagName, 'BUTTON', 'the count is the card header, and it folds');
  assert.equal(textOf(header()), '2 steps · 1 done · 1 running');
  assert.equal(header().getAttribute('aria-expanded'), 'true');
  assert.deepEqual(rows().map((row) => hasClass(row, 'collapsed')), [false, false]);
  await header().click();
  assert.equal(header().getAttribute('aria-expanded'), 'false');
  assert.deepEqual(rows().map((row) => hasClass(row, 'collapsed')), [true, true], 'one card, folded');
  assert.equal(textOf(header()), '2 steps · 1 done · 1 running', 'the count stays while folded');
  await header().click();
  assert.deepEqual(rows().map((row) => hasClass(row, 'collapsed')), [false, false]);
  // The card's own chevron turns with the fold, and the rows stay thumb-sized.
  assert.equal(ofClass(header(), 'tw').length, 1);
  assert.equal(rule('.tool-line').includes('min-height: 44px'), true);
  assert.match(rule('.steps'), /border-radius: var\(--row-radius\) var\(--row-radius\) 0 0/);
  assert.match(rule('.steps + .tool[data-pos=first]'), /border-radius: 0/);
});

test('one action in the composer: Stop while the agent works and nothing is typed, Send otherwise', async (t) => {
  const { root, stream } = conversationOf(t, { id: 's1', state: 'working', title: 'Busy', cwd: '/work/x' });
  stream.fire('snapshot', { messages: [], state: { isStreaming: true }, questions: [] });
  await settle();
  const act = classed(root, 'act')[0];
  assert.equal(act.getAttribute('aria-label'), 'Stop the agent');
  const box = classed(root, 'composer')[0];
  const field = all(box).find((n) => n.tagName === 'TEXTAREA');
  field.value = 'steer left';
  await field.fire('input');
  assert.equal(act.getAttribute('aria-label'), 'Send to the running agent');
  assert.equal(all(root).filter((n) => String(n.className).split(' ').includes('stop')).length, 0, 'no separate Stop button');
});

test('answering an approval leaves «Approved · time» where it was asked; denying leaves «Denied»', async (t) => {
  const { root, stream } = conversationOf(t, { id: 's3', state: 'waiting', title: 'Prune', cwd: '/work/engram' });
  const ask = { id: 'q1', method: 'confirm', title: 'Run this command?', message: 'engram prune --older-than 90d' };
  stream.fire('snapshot', { messages: [{ role: 'user', content: 'prune' }], state: { isStreaming: true }, questions: [ask] });
  await settle();
  assert.equal(classed(root, 'trail').length, 0);
  await buttonNamed(root, 'Approve').click();
  await settle();
  const [trail] = classed(root, 'trail');
  assert.ok(trail, 'the decision stays in the transcript');
  assert.match(textOf(trail), /^Approved · .+ engram prune --older-than 90d$/);
  assert.equal(byTag(trail, 'TIME').length, 1, 'with its time');
  assert.equal(trail.getAttribute('role'), 'status');
  assert.ok(classed(classed(root, 'tx')[0], 'trail').length === 1, 'inside the conversation');
  stream.fire('resolved', { id: 'q1' });
  await settle();
  assert.equal(classed(root, 'ask').length, 0, 'the question card is gone');
  assert.equal(classed(root, 'trail').length, 1, 'the trail is not');
});

test('denying an approval leaves «Denied · time», marked as a refusal', async (t) => {
  const { root, stream } = conversationOf(t, { id: 's2', state: 'waiting', title: 'Other', cwd: '/work/b' });
  stream.fire('snapshot', { messages: [], state: { isStreaming: true }, questions: [{ id: 'q2', method: 'confirm', title: 'Run?', message: 'rm -rf build' }] });
  await settle();
  await buttonNamed(root, 'Deny').click();
  await settle();
  const [denied] = classed(root, 'trail');
  assert.match(textOf(denied), /^Denied · /);
  assert.ok(denied.className.includes('bad'));
});

test('the approval trail renders for every way of answering', () => {
  fakeDom();
  const { answered } = transcriptModel();
  app.useTexts(botCatalog);
  const at = new Date(2026, 11, 10, 11, 6).getTime();
  const q = (method, message) => ({ req: { id: 'x', method, message } });
  const said = (item) => textOf(renderItem(item));
  assert.match(said(answered(q('confirm', 'npm publish'), { confirmed: true }, at)), /^Approved · .*11.*06.* npm publish$/);
  assert.match(said(answered(q('confirm', 'npm publish'), { confirmed: false }, at)), /^Denied · /);
  assert.match(said(answered(q('select', 'pick'), { value: 'All projects' }, at)), /^Answered · .* All projects$/);
  assert.match(said(answered(q('select', 'pick'), { cancelled: true }, at)), /^Dismissed · /);
  app.useTexts(null);
  delete globalThis.document; delete globalThis.Node;
});

test('a sheet has a grabber, makes the page inert, keeps Tab inside and gives focus back on Escape', (t) => {
  const { appEl } = page(t);
  const behind = new Dom('div');
  behind.className = 'screen';
  appEl.append(behind);
  const opener = new Dom('button');
  document.activeElement = opener;
  const events = [];
  document.addEventListener = (name, fn) => events.push([name, fn]);
  document.removeEventListener = (name, fn) => events.splice(events.findIndex(([n, f]) => n === name && f === fn), 1);
  const sheet = app.openSheet('Model', [new Dom('button'), new Dom('button')]);
  const back = appEl.children.find((n) => n.className.includes('sheet-back'));
  assert.equal(classed(back, 'grab').length, 1, 'a grabber');
  assert.equal(behind.inert, true, 'the page behind is inert');
  const key = (name, extra = {}) => { const e = { key: name, preventDefault() { this.prevented = true; }, ...extra }; events.forEach(([, fn]) => fn(e)); return e; };
  const stops = back.querySelectorAll('button, [href]');
  stops.at(-1).focus();
  assert.equal(key('Tab').prevented, true, 'Tab past the last control wraps');
  assert.equal(document.activeElement, stops[0]);
  assert.equal(key('Tab', { shiftKey: true }).prevented, true, 'Shift+Tab before the first wraps back');
  assert.equal(document.activeElement, stops.at(-1));
  key('Escape');
  assert.equal(behind.inert, false, 'the page is live again');
  assert.equal(document.activeElement, opener, 'focus goes back to what opened it');
  assert.equal(appEl.children.includes(back), false);
  void sheet;
});

// The stylesheet.
const sheetCss = readFileSync(new URL('../app.css', import.meta.url), 'utf8');
test('icons are boxes, not text: a wrapper can never lift one off its centre', () => {
  // The pill and the strip wrap their icon in a span; an inline SVG there sits
  // on the text baseline and rides high in the row. A block box centres in
  // both, so no wrapper has to know.
  assert.match(rule('svg.i'), /display: block/);
  assert.doesNotMatch(rule('svg.i'), /vertical-align/);
});

// The points of one `a rx ry rot large sweep dx dy` arc, sampled in user space.
function arcPoints(x0, y0, rx, ry, rot, large, sweep, dx, dy, steps = 180) {
  assert.equal(rot, 0, 'the sprite draws arcs with no rotation');
  assert.equal(rx, ry, 'the sprite draws circular arcs');
  const x1 = x0 + dx;
  const y1 = y0 + dy;
  const chord = Math.hypot(x1 - x0, y1 - y0);
  assert.ok(chord > 0 && chord <= 2 * rx, `an arc reaches its ends: ${chord} of ${2 * rx}`);
  // The centre sits on the chord's bisector; `large` and `sweep` pick the side.
  const reach = Math.sqrt(rx * rx - (chord / 2) ** 2);
  const side = large === sweep ? -1 : 1;
  const cx = (x0 + x1) / 2 + (side * reach * -(y1 - y0)) / chord;
  const cy = (y0 + y1) / 2 + (side * reach * (x1 - x0)) / chord;
  const start = Math.atan2(y0 - cy, x0 - cx);
  const end = Math.atan2(y1 - cy, x1 - cx);
  let turn = end - start;
  if (sweep) while (turn <= 0) turn += 2 * Math.PI;
  else while (turn >= 0) turn -= 2 * Math.PI;
  if (large && Math.abs(turn) < Math.PI) turn += sweep ? 2 * Math.PI : -2 * Math.PI;
  if (!large && Math.abs(turn) > Math.PI) turn += turn > 0 ? -2 * Math.PI : 2 * Math.PI;
  return Array.from({ length: steps + 1 }, (_, i) => {
    const at = start + (turn * i) / steps;
    return [cx + rx * Math.cos(at), cy + ry * Math.sin(at)];
  });
}

// Every point a spinner's paths draw, stroke included, in its own viewBox.
function spinnerInk(inner, stroke) {
  const half = stroke / 2;
  const points = [];
  for (const [, d] of inner.matchAll(/<path d="([^"]+)"/g)) {
    let at = null;
    for (const [, cmd, rest] of d.matchAll(/([MmLlAaHhVvZz])([^MmLlAaHhVvZz]*)/g)) {
      const n = (rest.trim().match(/-?[\d.]+/g) || []).map(Number);
      if (cmd === 'M' || cmd === 'm') {
        at = cmd === 'M' ? [n[0], n[1]] : [at[0] + n[0], at[1] + n[1]];
        points.push(at);
      } else if (cmd === 'a' || cmd === 'A') {
        const [rx, ry, rot, large, sweep, dx, dy] = n;
        const end = cmd === 'a' ? [at[0] + dx, at[1] + dy] : [dx, dy];
        points.push(...arcPoints(at[0], at[1], rx, ry, rot, large, sweep, end[0] - at[0], end[1] - at[1]));
        at = end;
      } else {
        assert.fail(`the spinners only use M and a: ${cmd}`);
      }
    }
  }
  assert.ok(points.length > 2, 'a spinner draws something');
  const xs = points.map((p) => p[0]);
  const ys = points.map((p) => p[1]);
  return { left: Math.min(...xs) - half, right: Math.max(...xs) + half, top: Math.min(...ys) - half, bottom: Math.max(...ys) + half };
}

test('spinners turn on their own centre: the arc is drawn centred in its viewBox', () => {
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const symbols = [...html.matchAll(/<symbol id="i-(spin|ring)" viewBox="([^"]+)">([\s\S]*?)<\/symbol>/g)];
  assert.deepEqual(symbols.map(([, name]) => name), ['spin'], 'the spinner lives in the sprite');
  for (const [, name, viewBox, inner] of symbols) {
    const [x, y, w, h] = viewBox.split(/[ ,]+/).map(Number);
    const stroke = Number(/stroke-width="([\d.]+)"/.exec(inner)?.[1] ?? 1.7);
    const ink = spinnerInk(inner, stroke);
    // Within a quarter of a viewBox unit: 0.13 px on the 12.8 px pill icon.
    const slack = 0.25;
    assert.ok(Math.abs((ink.left + ink.right) / 2 - (x + w / 2)) <= slack, `${name} is centred across: ${ink.left}…${ink.right} of ${x}…${x + w}`);
    assert.ok(Math.abs((ink.top + ink.bottom) / 2 - (y + h / 2)) <= slack, `${name} is centred down: ${ink.top}…${ink.bottom} of ${y}…${y + h}`);
  }
});

test('motion: everything animated is switched off for reduced motion, and no decoration runs on its own', () => {
  const block = /@media \(prefers-reduced-motion: reduce\) \{([\s\S]*?)\n\}/.exec(sheetCss);
  assert.ok(block, 'a reduced-motion block');
  assert.match(block[1], /\*, \*::before, \*::after \{ animation: none !important; transition: none !important \}/);
  // Every keyframe in use is one of the quiet ones: no sweep, shimmer or aurora.
  assert.deepEqual([...sheetCss.matchAll(/@keyframes (\w+)/g)].map((m) => m[1]).sort(), ['appear', 'breathe', 'fade', 'glow', 'pop', 'rise', 'spin']);
  // The sheet comes in with a short entrance; the glow is on working and waiting cards only.
  assert.match(rule('.sheet'), /animation: rise \.26s/);
  assert.match(rule('.card.working::after'), /animation: glow/);
  assert.match(rule('.card.need::after'), /animation: glow/);
  assert.doesNotMatch(css, /background-position|shimmer|sweep|aurora/);
});

test('fields: 16 px so iOS does not zoom, and a border that keeps 3:1', () => {
  assert.match(rule('.box textarea'), /font-size: var\(--title-size\)/);
  assert.match(rule('.gform input'), /font-size: var\(--title-size\)/);
  assert.match(rule('.gform input'), /border: 1px solid var\(--line\)/);
  assert.match(rule('.ask input'), /font-size: var\(--title-size\)/);
  assert.match(sheetCss, /--line: color-mix\(in srgb, var\(--fg\) 40%, var\(--surface\)\)/);
});

test('touch targets: every control a thumb presses is at least 44 px', () => {
  for (const [selector, property] of [['.iconbtn', 'height: 44px'], ['.back', 'min-height: 44px'], ['.btn', 'min-height: 44px'], ['.tool-line', 'min-height: 44px'],
    ['.chip-btn', 'min-height: 44px'], ['.act', 'height: 44px'], ['.attach', 'height: 44px'], ['.todo-pill', 'min-height: 44px'], ['.ghost', 'min-height: 44px'],
    ['.fb', 'min-height: 44px'], ['.ck-row', 'min-height: 44px'], ['.surface figcaption .expand', 'height: 44px'], ['.seg a', 'min-height: 44px']]) {
    assert.ok(rule(selector).includes(property), `${selector} ${property}`);
  }
});

test('each status colour is defined once, with no stray duplicate of a rule', () => {
  for (const selector of ['.st.on', '.st.off', '.st.wait']) {
    const count = [...css.matchAll(/([^{}]+)\{/g)].filter(([, sel]) => sel.split(',').map((s) => s.trim()).includes(selector)).length;
    assert.equal(count, 1, selector);
  }
});
