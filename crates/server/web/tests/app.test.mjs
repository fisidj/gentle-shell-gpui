// Unit tests for the phone client's pure helpers: `node --test crates/server/web/tests`.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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
  constructor(tag) { super(); Object.assign(this, { tagName: tag.toUpperCase(), attrs: new Map(), childNodes: [], listeners: {}, className: '' }); }
  setAttribute(name, value) { this.attrs.set(name, String(value)); }
  getAttribute(name) { return this.attrs.has(name) ? this.attrs.get(name) : null; }
  removeAttribute(name) { this.attrs.delete(name); }
  hasAttribute(name) { return this.attrs.has(name); }
  get hidden() { return this.attrs.has('hidden'); }
  set hidden(on) { if (on) this.attrs.set('hidden', ''); else this.attrs.delete('hidden'); }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  click() { for (const fn of this.listeners.click || []) fn({ type: 'click', currentTarget: this }); }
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
