// The conversation screen's header and chips, run against a fake page and a
// fake host (harness.mjs): `node --test crates/server/web/tests/*.mjs`.
import test from 'node:test';
import assert from 'node:assert/strict';
import { page, FakeElement, MODELS, Refusal, ServerRefusal } from './harness.mjs';
import { THINKING_CAP } from '../app.js';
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
  // The composer card: the text, then attach, / and @, the chips (model,
  // effort and context as one group) and Send in one row.
  const card = find(p.screen, (e) => e.tag === 'form' && e.className === 'composer');
  assert.ok(find(card, (e) => e.tag === 'textarea'));
  const row = find(card, (e) => e.className === 'ctrls');
  assert.equal(row.children[0].attrs['aria-label'], 'Attach images');
  assert.equal(row.children.at(-1).attrs['aria-label'], 'Send to the running agent');
  const chips = labelled(row, 'Session').children.flatMap((e) => (e.className === 'cprim' ? e.children : [e])).filter((e) => e.tag === 'button').map((e) => e.attrs['aria-label'].split(':')[0]);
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

test('the context chip warns by the ring’s rule: nothing below 70 %, warning from 70, danger from 90', async () => {
  const tones = [];
  for (const percent of [50, 69.9, 70, 79, 80, 89, 90, 97]) {
    const p = page({ model: MODELS.mythos, binding: INHERITED, stats: { contextUsage: { percent } } });
    p.snapshot({ state: { model: MODELS.opus }, messages: [] });
    await p.settle();
    const chip = p.screen.find((e) => e.className.startsWith('chip-btn') && String(e.attrs['aria-label']).startsWith('Context used'));
    const ring = chip.find((e) => e.className.startsWith('ring'));
    tones.push([percent, chip.className.replace('chip-btn', '').trim(), ring.className.replace('ring', '').trim()]);
  }
  assert.deepEqual(tones, [
    [50, '', 'ok'], [69.9, '', 'ok'], [70, 'warn', 'warn'], [79, 'warn', 'warn'],
    [80, 'warn', 'warn'], [89, 'warn', 'warn'], [90, 'bad', 'bad'], [97, 'bad', 'bad'],
  ]);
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

test('before its first snapshot a conversation shows its header and a composer to type in, with the loading line in the transcript', async () => {
  const p = page({ model: MODELS.mythos, binding: INHERITED });
  p.clock.now = 1_000_000;
  await p.settle();
  const title = p.screen.find((e) => e.tag === 'h1').textContent;
  const loading = p.screen.find((e) => e.className === 'tx').children.map((e) => e.className);
  p.type('Fix the bug');
  assert.deepEqual([title, p.where(), loading, p.field().disabled, p.field().value], ['T', 'pc · /w', ['loading'], false, 'Fix the bug']);
  // Once it comes, the screen is as it always was.
  p.snapshot({ state: { model: MODELS.opus }, messages: HISTORY });
  await p.settle();
  assert.deepEqual(p.seen(), { ...IDLE, field: 'Fix the bug' });
});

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

// P19: a steer shows in the transcript at once, marked as reaching the agent
// when its current step ends, with Send now; the queued list keeps what was
// queued elsewhere (the desktop) and never shows this phone's steer twice.
const STEERED = 'you (Reaches the agent when its current step ends): Use rg instead [Send now]';

test('a message sent while the agent works shows in the transcript at once, marked as reaching the agent when its current step ends, and turns into a normal message once Pi delivers it, never twice', async () => {
  const p = await conversationWith({ streaming: true });
  const working = { ...IDLE, working: '0s Thinking…', stop: 'open' };
  p.type('Use rg instead');
  await p.send();
  assert.deepEqual(p.seen(), { ...working, transcript: [...SAID, STEERED], send: 'blocked' });
  // Queued with a follow-up the desktop queued: only that one in the list.
  p.record({ type: 'queue_update', steering: ['Use rg instead'], followUp: ['Then sum up'] });
  await p.settle();
  assert.deepEqual(p.seen(), { ...working, transcript: [...SAID, STEERED], queued: ['Queued · Then sum up'], send: 'blocked' });
  p.commands[0].accept();
  await p.settle();
  assert.deepEqual(p.seen(), { ...working, transcript: [...SAID, STEERED], queued: ['Queued · Then sum up'] });
  // Delivered between tool calls: out of the queue, then its user message.
  p.record({ type: 'queue_update', steering: [], followUp: ['Then sum up'] });
  p.record(userRecord('Use rg instead'));
  await p.settle();
  assert.deepEqual(p.seen(), { ...working, transcript: [...SAID, 'you: Use rg instead'], queued: ['Queued · Then sum up'] });
  assert.deepEqual(p.commands.map((x) => x.command), [{ type: 'steer', message: 'Use rg instead' }]);

  // The user message before the queue says it left: still once.
  const q = await conversationWith({ streaming: true });
  q.type('Use rg instead');
  await q.send();
  q.commands[0].accept();
  q.record({ type: 'queue_update', steering: ['Use rg instead'], followUp: [] });
  await q.settle();
  q.record(userRecord('Use rg instead'));
  await q.settle();
  assert.deepEqual(q.seen().transcript, [...SAID, 'you: Use rg instead']);
  q.record({ type: 'queue_update', steering: [], followUp: [] });
  await q.settle();
  assert.deepEqual(q.seen(), { ...working, transcript: [...SAID, 'you: Use rg instead'] });
  // A slow step keeps it marked for as long as it takes.
  q.type('And skip the docs');
  await q.send();
  q.commands[1].accept();
  q.record({ type: 'queue_update', steering: ['And skip the docs'], followUp: [] });
  await q.settle();
  await q.wait(8000);
  assert.deepEqual(q.seen().transcript, [...SAID, 'you: Use rg instead', 'you (Reaches the agent when its current step ends): And skip the docs [Send now]']);
});

test('a message sent while the agent works that the host refuses goes back in the field with the error, as before', async () => {
  const p = await conversationWith({ streaming: true });
  const working = { ...IDLE, working: '0s Thinking…', stop: 'open' };
  p.type('Stop editing');
  await p.send();
  p.commands[0].fail('pc is not reachable');
  await p.settle();
  assert.deepEqual(p.seen(), { ...working, field: 'Stop editing' });
  assert.deepEqual(p.errors(), ['pc is not reachable']);
});

test('Send now takes the steer out of the queue, stops the turn, and once the agent settles sends the same text and images as one prompt', async () => {
  const host = { model: MODELS.mythos, binding: INHERITED, queue: { steering: ['Use rg instead'], followUp: [] } };
  const p = page(host);
  p.clock.now = 1_000_000;
  p.snapshot({ state: { model: MODELS.opus, isStreaming: true }, messages: HISTORY });
  await p.settle();
  await p.pick('a.png');
  p.type('Use rg instead');
  await p.send();
  p.commands[0].accept();
  p.record({ type: 'queue_update', steering: ['Use rg instead'], followUp: [] });
  await p.settle();
  await p.tap(p.button(p.screen, 'Send now'));
  const order = () => p.ran.filter((type) => ['steer', 'clear_queue', 'abort', 'prompt'].includes(type));
  // Stopped, and nothing sent while the turn may still run.
  assert.deepEqual(order(), ['steer', 'clear_queue', 'abort']);
  assert.deepEqual(p.seen().transcript, [...SAID, 'you (sending): Use rg instead [1 image]']);
  p.record({ type: 'queue_update', steering: [], followUp: [] });
  p.record({ type: 'agent_settled', aborted: true });
  await p.settle();
  assert.deepEqual(order(), ['steer', 'clear_queue', 'abort', 'prompt']);
  assert.deepEqual(p.commands[1].command, { type: 'prompt', message: 'Use rg instead', images: [image('a.png')] });
  assert.deepEqual(p.seen().transcript, [...SAID, 'worked', 'you (sending): Use rg instead [1 image]']);
  p.commands[1].accept();
  p.record({ type: 'agent_start' });
  p.record(userRecord('Use rg instead'));
  p.record({ type: 'agent_settled' });
  await p.settle();
  assert.deepEqual(p.seen().transcript, [...SAID, 'worked', 'you: Use rg instead', 'worked']);
  assert.deepEqual(order(), ['steer', 'clear_queue', 'abort', 'prompt']);
});

test('Send now whose stop fails puts the text and images back in the field, unsent, with the error; with nothing left queued it stops nothing', async () => {
  const host = { model: MODELS.mythos, binding: INHERITED, queue: { steering: ['Use rg instead'], followUp: [] }, abort: new Error('pc is not reachable') };
  const p = page(host);
  p.snapshot({ state: { model: MODELS.opus, isStreaming: true }, messages: HISTORY });
  await p.settle();
  await p.pick('a.png');
  p.type('Use rg instead');
  await p.send();
  p.commands[0].accept();
  p.record({ type: 'queue_update', steering: ['Use rg instead'], followUp: [] });
  await p.settle();
  await p.tap(p.button(p.screen, 'Send now'));
  p.record({ type: 'agent_settled' });
  await p.settle();
  assert.deepEqual(p.ran.filter((type) => ['clear_queue', 'abort', 'prompt'].includes(type)), ['clear_queue', 'abort']);
  assert.deepEqual([p.field().value, p.seen().images, p.seen().transcript], ['Use rg instead', 1, [...SAID, 'worked']]);
  assert.deepEqual(p.errors(), ["Couldn't stop it: pc is not reachable"]);

  // Delivered before the tap reached the queue: nothing to interrupt for.
  const q = page({ model: MODELS.mythos, binding: INHERITED, queue: { steering: [], followUp: [] } });
  q.snapshot({ state: { model: MODELS.opus, isStreaming: true }, messages: HISTORY });
  await q.settle();
  q.type('Use rg instead');
  await q.send();
  q.commands[0].accept();
  q.record({ type: 'queue_update', steering: ['Use rg instead'], followUp: [] });
  await q.settle();
  await q.tap(q.button(q.screen, 'Send now'));
  assert.deepEqual(q.ran.filter((type) => ['clear_queue', 'abort', 'prompt'].includes(type)), ['clear_queue']);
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

const WAKE = '[System-generated Gentle Agents notification, not written by the user] [gentle-agents wake: 44edcc0e]';
const assistantRecords = (text) => [
  { type: 'message_start', message: { role: 'assistant', content: [] } },
  { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text }] } },
];

test('a prompt that fails before the transcript loads gives its text back with the error, and the transcript then shows no copy of it', async () => {
  const p = page({ model: MODELS.mythos, binding: INHERITED });
  p.clock.now = 1_000_000;
  await p.settle();
  p.type('Fix the bug');
  await p.send();
  p.commands[0].fail('pc is not reachable');
  await p.settle();
  const failed = { field: p.field().value, errors: p.errors() };
  p.snapshot({ state: { model: MODELS.opus }, messages: HISTORY });
  await p.settle();
  assert.deepEqual([failed, p.seen()], [{ field: 'Fix the bug', errors: ['pc is not reachable'] }, { ...IDLE, field: 'Fix the bug' }]);

  // Sent before the transcript loads, and failing after it did: shown as not sent.
  const q = page({ model: MODELS.mythos, binding: INHERITED });
  q.clock.now = 1_000_000;
  await q.settle();
  q.type('Fix the bug');
  await q.send();
  q.snapshot({ state: { model: MODELS.opus }, messages: HISTORY });
  await q.settle();
  const onItsWay = q.seen().transcript;
  q.commands[0].fail('pc is not reachable');
  await q.settle();
  assert.deepEqual([onItsWay, q.seen().transcript], [
    [...SAID, 'you (sending): Fix the bug'],
    [...SAID, 'you (Not sent: pc is not reachable): Fix the bug [Retry, Edit]'],
  ]);
});

test('a prompt whose request failed but whose turn and message came shows once, as the real message, and Retry sends nothing', async () => {
  // The turn started, then the request failed, then the message came.
  const p = await conversationWith();
  p.type('Fix the bug');
  await p.send();
  p.record({ type: 'agent_start' });
  p.commands[0].fail('the session did not answer the request');
  await p.settle();
  p.record(userRecord('Fix the bug'));
  await p.settle();
  const late = p.seen().transcript;

  // The request failed first, then the turn started: Retry sends nothing, and
  // the message takes the place of the one not sent.
  const q = await conversationWith();
  q.type('Fix the bug');
  await q.send();
  q.commands[0].fail('the session did not answer the request');
  await q.settle();
  q.record({ type: 'agent_start' });
  await q.settle();
  const retry = q.button(q.screen, 'Retry');
  if (retry) await q.tap(retry);
  q.record(userRecord('Fix the bug'));
  await q.settle();
  const early = q.seen().transcript;

  // A snapshot that holds it, after the request failed.
  const r = await conversationWith();
  r.type('Fix the bug');
  await r.send();
  r.commands[0].fail('the session did not answer the request');
  await r.settle();
  r.snapshot({ state: { model: MODELS.opus, isStreaming: true }, messages: [...HISTORY, { role: 'user', content: 'Fix the bug' }] });
  await r.settle();

  assert.deepEqual([late, early, q.commands.length, r.seen().transcript], [[...SAID, 'you: Fix the bug'], [...SAID, 'you: Fix the bug'], 1, [...SAID, 'you: Fix the bug']]);
});

test('a turn that is not the failed prompt\u2019s leaves it not sent, with Retry', async () => {
  const p = await conversationWith();
  p.type('Fix the bug');
  await p.send();
  p.commands[0].fail('pc is not reachable');
  await p.settle();
  for (const r of [{ type: 'agent_start' }, userRecord('From the computer'), ...assistantRecords('On it.'), { type: 'agent_settled' }]) p.record(r);
  await p.settle();
  assert.deepEqual(p.seen().transcript, [...SAID, 'you: From the computer', 'agent: On it.', 'worked', 'you (Not sent: pc is not reachable): Fix the bug [Retry, Edit]']);
});

test('while a turn that may be the not-sent prompt’s runs, its Retry shows unavailable, and works again once the turn ends without it', async () => {
  const p = await conversationWith();
  p.type('Fix the bug');
  await p.send();
  p.commands[0].fail('pc is not reachable');
  await p.settle();
  const retryOpen = () => !('disabled' in p.button(p.screen, 'Retry').attrs);
  const open = [retryOpen()];
  p.record({ type: 'agent_start' });
  await p.settle();
  open.push(retryOpen());
  await p.tap(p.button(p.screen, 'Retry'));
  const sentWhileRunning = p.commands.length;
  p.record({ type: 'agent_settled' });
  await p.settle();
  open.push(retryOpen());
  await p.tap(p.button(p.screen, 'Retry'));
  assert.deepEqual([open, sentWhileRunning, p.commands.length], [[true, false, true], 1, 2]);
  assert.deepEqual(p.seen().transcript, [...SAID, 'worked', 'you (sending): Fix the bug']);
});

test('a not-sent prompt whose turn end was lost (the stream dropped) gets a working Retry once a snapshot shows the session idle', async () => {
  const p = await conversationWith();
  p.type('Fix the bug');
  await p.send();
  p.commands[0].fail('pc is not reachable');
  await p.settle();
  p.record({ type: 'agent_start' });
  await p.settle();
  // Reconnected after that turn ended: its agent_settled never came.
  p.snapshot({ state: { model: MODELS.opus }, messages: [...HISTORY, { role: 'user', content: 'From the computer' }, { role: 'assistant', content: [{ type: 'text', text: 'On it.' }] }] });
  await p.settle();
  const shown = p.seen();
  const open = !('disabled' in p.button(p.screen, 'Retry').attrs);
  await p.tap(p.button(p.screen, 'Retry'));
  assert.deepEqual([shown.transcript, open], [[...SAID, 'you: From the computer', 'agent: On it.', 'you (Not sent: pc is not reachable): Fix the bug [Retry, Edit]'], true]);
  assert.deepEqual(p.commands.map((x) => x.command), [{ type: 'prompt', message: 'Fix the bug' }, { type: 'prompt', message: 'Fix the bug' }]);
  assert.deepEqual(p.seen().transcript, [...SAID, 'you: From the computer', 'agent: On it.', 'you (sending): Fix the bug']);
});

test('a prompt sent before the transcript loads is not taken as shown by an older message with the same text', async () => {
  const OLD = [...HISTORY, { role: 'user', content: 'continue' }, { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] }];
  const SAID_OLD = [...SAID, 'you: continue', 'agent: Done.'];
  const sentEarly = async () => {
    const p = page({ model: MODELS.mythos, binding: INHERITED });
    p.clock.now = 1_000_000;
    await p.settle();
    p.type('continue');
    await p.send();
    p.snapshot({ state: { model: MODELS.opus }, messages: OLD });
    await p.settle();
    return p;
  };
  // Taken: the message on its way stays until the real one comes.
  const p = await sentEarly();
  const loaded = p.seen().transcript;
  p.commands[0].accept();
  p.record({ type: 'agent_start' });
  p.record(userRecord('continue'));
  await p.settle();
  // Taken, and a later snapshot holds it: shown once.
  const r = await sentEarly();
  r.commands[0].accept();
  r.snapshot({ state: { model: MODELS.opus, isStreaming: true }, messages: [...OLD, { role: 'user', content: 'continue' }] });
  await r.settle();
  // Not taken: not sent, with Retry and Edit.
  const q = await sentEarly();
  q.commands[0].fail('pc is not reachable');
  await q.settle();
  assert.deepEqual([loaded, p.seen().transcript, r.seen().transcript, q.seen().transcript], [
    [...SAID_OLD, 'you (sending): continue'],
    [...SAID_OLD, 'you: continue'],
    [...SAID_OLD, 'you: continue'],
    [...SAID_OLD, 'you (Not sent: pc is not reachable): continue [Retry, Edit]'],
  ]);
});

test('a turn the agent starts on its own (a subagent\u2019s wake-up) leaves the prompt on its way as it was', async () => {
  const p = await conversationWith();
  p.type('Fix the bug');
  await p.send();
  p.commands[0].accept();
  await p.settle();
  for (const r of [{ type: 'agent_start' }, userRecord(WAKE), ...assistantRecords('The helper is done.'), { type: 'agent_end' }, { type: 'agent_settled' }]) p.record(r);
  await p.settle();
  const afterWake = p.seen();
  p.record({ type: 'agent_start' });
  p.record(userRecord('Fix the bug'));
  await p.settle();
  assert.deepEqual(afterWake.transcript.filter((x) => x.startsWith('you')), ['you: Hello', 'you (sending): Fix the bug']);
  assert.equal(afterWake.working, '0s Thinking…');
  assert.deepEqual(p.seen().transcript.filter((x) => x.startsWith('you')), ['you: Hello', 'you: Fix the bug']);
});

test('in Spanish each subagent\u2019s state reads in Spanish with its colour, an unknown state as it came, and a running one\u2019s Cancel and Thread sit side by side', async () => {
  const agents = [
    AGENTS[0],
    { ...AGENTS[1], id: 'a2', agent: 'gentle-ai-explore', status: 'completed' },
    { ...AGENTS[1], id: 'a3', agent: 'gentle-ai-verify', status: 'cancelled' },
    { ...AGENTS[1], id: 'a4', agent: 'gentle-ai-design', status: 'failed' },
    { ...AGENTS[1], id: 'a5', agent: 'gentle-ai-review', status: 'parked' },
  ];
  const p = page({ language: 'es', model: MODELS.mythos, binding: INHERITED, agents, threads: { a1: THREAD } });
  p.snapshot({ state: { model: MODELS.opus }, messages: [] });
  await p.settle();
  await p.open('Subagentes');
  const states = agents.map((a) => {
    const st = p.run(a.agent).find((e) => e.className.startsWith('st '));
    return [st.textContent, st.className];
  });
  assert.deepEqual(states, [['en curso', 'st wait'], ['completado', 'st on'], ['cancelado', 'st on'], ['falló', 'st off'], ['parked', 'st on']]);
  // The running row's two buttons in one row, the thread under it.
  const row = p.run('gentle-ai-worker');
  const cancel = p.button(row, 'Cancelar');
  const thread = p.button(row, 'Hilo');
  assert.equal(cancel.parent, thread.parent);
  assert.equal(cancel.parent.className, 'acts');
  assert.deepEqual(cancel.parent.children, [cancel, thread]);
  assert.equal(row.children.at(-1).className, 'tool-detail');
  // A finished one has only Thread, in the same place.
  assert.deepEqual(p.button(p.run('gentle-ai-explore'), 'Hilo').parent.children.map((b) => b.textContent), ['Hilo']);
  // In English the states read as before.
  const en = page({ model: MODELS.mythos, binding: INHERITED, agents, threads: { a1: THREAD } });
  en.snapshot({ state: { model: MODELS.opus }, messages: [] });
  await en.settle();
  await en.open('Subagents');
  assert.deepEqual(agents.map((a) => en.run(a.agent).find((e) => e.className.startsWith('st ')).textContent), ['running', 'completed', 'cancelled', 'failed', 'parked']);
});

// S10 (T11): the images a user message carries show as the desktop shows
// them: thumbnails in the bubble, a tap opens one large.
const PNG = 'iVBORw0KGgo=';
const JPEG = '/9j/4AAQSkZJRg==';
const shot = (mimeType, data) => ({ type: 'image', mimeType, data });
const VISTO = { role: 'user', content: [{ type: 'text', text: 'Visto' }, shot('image/png', PNG), shot('image/jpeg', JPEG)] };
// The reader's messages on the page, in order.
function bubbles(p) {
  const found = [];
  p.screen.find((e) => { if (e.className.startsWith('prompt')) found.push(e); return false; });
  return found;
}
// Each thumbnail of `bubble`: its name and, when it shows the image, the
// image's source and how it loads.
const tiles = (bubble) => (bubble.find((e) => e.className === 'shots')?.children || []).map((tile) => {
  const img = tile.find((e) => e.tag === 'img');
  return img
    ? { tag: tile.tag, name: tile.attrs['aria-label'], src: img.attrs.src, loading: img.attrs.loading, decoding: img.attrs.decoding, width: img.attrs.width, height: img.attrs.height }
    : { tag: tile.tag, name: tile.attrs['aria-label'], placeholder: tile.textContent };
});
const thumb = (n, count, mime, data) => ({ tag: 'button', name: `Image ${n} of ${count}`, src: `data:${mime};base64,${data}`, loading: 'lazy', decoding: 'async', width: '160', height: '120' });
const VISTO_TILES = [thumb(1, 2, 'image/png', PNG), thumb(2, 2, 'image/jpeg', JPEG)];

test('a user message with images shows them as thumbnails above its text, from the snapshot and live', async () => {
  const p = await conversationWith();
  p.snapshot({ state: { model: MODELS.opus }, messages: [...HISTORY, VISTO] });
  await p.settle();
  assert.deepEqual(p.seen().transcript, [...SAID, 'you: Visto [2 images]']);
  assert.deepEqual(tiles(bubbles(p).at(-1)), VISTO_TILES);
  // The thumbnails come before the text, as on the desktop, and no count;
  // then the message's actions button.
  assert.deepEqual(bubbles(p).at(-1).children.map((e) => e.className || e.tag), ['shots', 'span', 'msgact']);

  const q = await conversationWith();
  q.record({ type: 'message_start', message: VISTO });
  q.record({ type: 'message_end', message: VISTO });
  await q.settle();
  assert.deepEqual(q.seen().transcript, [...SAID, 'you: Visto [2 images]']);
  assert.deepEqual(tiles(bubbles(q).at(-1)), VISTO_TILES);
  // A message of images only shows them.
  q.record({ type: 'message_start', message: { role: 'user', content: [shot('image/png', PNG)] } });
  await q.settle();
  assert.deepEqual(tiles(bubbles(q).at(-1)), [thumb(1, 1, 'image/png', PNG)]);
});

test('a tap on a thumbnail opens the image large in a dialog that Close or Escape shuts, giving focus back to the thumbnail', async () => {
  const p = await conversationWith();
  p.snapshot({ state: { model: MODELS.opus }, messages: [...HISTORY, VISTO] });
  await p.settle();
  const [, second] = bubbles(p).at(-1).find((e) => e.className === 'shots').children;
  await p.tap(second);
  const dialog = p.sheet('Image 2 of 2');
  assert.ok(dialog, 'the large view is open');
  assert.equal(dialog.attrs['aria-modal'], 'true');
  const big = dialog.find((e) => e.tag === 'img');
  assert.equal(big.attrs.src, `data:image/jpeg;base64,${JPEG}`);
  assert.equal(big.attrs.alt, 'Image 2 of 2');
  await p.key('Escape');
  assert.equal(p.sheet('Image 2 of 2'), null);
  assert.equal(p.document.activeElement, second);
  // Close does the same; the conversation is still there.
  await p.tap(second);
  await p.tap(p.sheet('Image 2 of 2').find((e) => e.tag === 'button' && e.attrs['aria-label'] === 'Close'));
  assert.equal(p.sheet('Image 2 of 2'), null);
  assert.equal(p.document.activeElement, second);
  assert.deepEqual(p.seen().transcript, [...SAID, 'you: Visto [2 images]']);
});

test('an image of a type the phone does not show, or whose data is not plain base64, is a placeholder and never reaches the page as an image', async () => {
  const p = await conversationWith();
  const hostile = [
    shot('image/svg+xml', PNG),
    shot('text/html', PNG),
    shot('image/png;charset=utf-8', PNG),
    shot('image/png', 'AAAA" onerror="alert(1)'),
    shot('image/png', `${PNG}<script>alert(1)</script>`),
    shot('image/png', `${PNG}\n`),
    shot('image/png', ''),
    { type: 'image', data: PNG },
    shot('image/gif', 'R0lGODlh'),
  ];
  p.snapshot({ state: { model: MODELS.opus }, messages: [...HISTORY, { role: 'user', content: [{ type: 'text', text: 'Look' }, ...hostile] }] });
  await p.settle();
  const bubble = bubbles(p).at(-1);
  const placeholder = (n) => ({ tag: 'div', name: `Image ${n} of 9`, placeholder: `Image ${n}` });
  assert.deepEqual(tiles(bubble), [1, 2, 3, 4, 5, 6, 7, 8].map(placeholder).concat([thumb(9, 9, 'image/gif', 'R0lGODlh')]));
  const imgs = [];
  bubble.find((e) => { if (e.tag === 'img') imgs.push(e.attrs.src); return false; });
  assert.deepEqual(imgs, ['data:image/gif;base64,R0lGODlh']);
  // No payload reaches the page as text or as an attribute either.
  const everything = [];
  bubble.find((e) => { everything.push(e.textContent, ...Object.values(e.attrs)); return false; });
  assert.ok(!everything.some((x) => /onerror|script|svg|text\/html/.test(x)), everything.join(' | '));
  // The placeholders are not buttons: there is nothing to open.
  assert.equal(bubble.find((e) => e.tag === 'button' && e.attrs['aria-label'] === 'Image 1 of 9'), null);
});

test('the message on its way shows the picked images as the same thumbnails, and the real message keeps them in the same place', async () => {
  const p = await conversationWith();
  await p.pick(PNG);
  p.type('Visto');
  await p.send();
  assert.deepEqual(p.seen().transcript, [...SAID, 'you (sending): Visto [1 image]']);
  const pending = bubbles(p).at(-1);
  assert.equal(pending.className, 'prompt pending');
  assert.deepEqual(tiles(pending), [thumb(1, 1, 'image/png', PNG)]);
  assert.equal(pending.find((e) => e.className === 'imgs'), null, 'no count where the thumbnails show');
  p.commands[0].accept();
  p.record({ type: 'agent_start' });
  p.record({ type: 'message_start', message: { role: 'user', content: [{ type: 'text', text: 'Visto' }, shot('image/png', PNG)] } });
  await p.settle();
  assert.deepEqual(p.seen().transcript, [...SAID, 'you: Visto [1 image]']);
  const real = bubbles(p).at(-1);
  assert.equal(real.className, 'prompt');
  assert.deepEqual(tiles(real), tiles(pending));
  assert.deepEqual(real.children.slice(0, 2).map((e) => e.className || e.tag), pending.children.slice(0, 2).map((e) => e.className || e.tag));
});

test('in Spanish each thumbnail is named “Imagen n de N”', async () => {
  const p = page({ language: 'es', model: MODELS.mythos, binding: INHERITED });
  p.snapshot({ state: { model: MODELS.opus }, messages: [...HISTORY, VISTO, { role: 'user', content: [shot('image/bmp', PNG)] }] });
  await p.settle();
  const [, visto, bmp] = bubbles(p);
  assert.deepEqual(tiles(visto).map((x) => x.name), ['Imagen 1 de 2', 'Imagen 2 de 2']);
  assert.deepEqual(tiles(bmp), [{ tag: 'div', name: 'Imagen 1 de 1', placeholder: 'Imagen 1' }]);
});

// The session sheet's controls for what the phone may change (S13).
const modesHost = (more) => ({
  model: MODELS.mythos,
  binding: { kind: 'inherited', profile: null, origin: null },
  permission: { mode: 'normal', default_mode: 'normal' },
  review: { effective: 'enabled', source: 'default', scopes: { global: 'unset', clone: 'unset' } },
  ...more,
});
const openModes = async (host) => {
  const p = page(host);
  p.snapshot({ state: { model: MODELS.opus }, messages: [] });
  await p.settle();
  await p.open('Context used');
  return p;
};
// The permission choice named `name`, a text the page shows, and the requests
// sent by `method`.
const choice = (p, name) => p.app.find((e) => e.tag === 'button' && e.className.startsWith('opt') && e.children[0]?.children[0]?.textContent === name);
const shows = (p, text) => Boolean(p.app.find((e) => e.textContent === text));
const sentBy = (p, method) => p.sent.filter((m) => m.method === method).map((m) => m.params);

test('the session sheet switches this session’s permission mode, never persisting it; YOLO asks first and sends nothing when cancelled', async () => {
  const host = modesHost({
    setPermission: (params) => {
      host.permission = { mode: params.mode, default_mode: 'normal' };
      return { mode: params.mode };
    },
  });
  const p = await openModes(host);
  const sheet = p.sheet('Session');
  await p.tap(choice(p, 'Auto'));
  assert.deepEqual(sentBy(p, 'set_permission_mode'), [{ mode: 'auto' }]);
  assert.equal(p.row('Permission mode'), 'Auto');
  await p.tap(choice(p, 'YOLO'));
  assert.ok(shows(p, 'With YOLO, the agent acts without asking first. Switch this session to YOLO?'));
  assert.deepEqual(sentBy(p, 'set_permission_mode'), [{ mode: 'auto' }], 'nothing is sent before the confirmation');
  await p.tap(p.button(sheet, 'Cancel'));
  assert.deepEqual(sentBy(p, 'set_permission_mode'), [{ mode: 'auto' }]);
  assert.equal(p.row('Permission mode'), 'Auto');
  await p.tap(choice(p, 'Super YOLO'));
  await p.tap(p.button(sheet, 'Switch'));
  assert.deepEqual(sentBy(p, 'set_permission_mode'), [{ mode: 'auto' }, { mode: 'super-yolo' }]);
  assert.equal(p.row('Permission mode'), 'Super YOLO');
  assert.deepEqual(p.errors(), []);
});

test('turning this repository’s reviews off shows the extension’s confirmation and resends with its token once confirmed', async () => {
  const host = modesHost({
    setReview: (params) => {
      if (!params.confirmationToken) return { status: 'confirmation_required', confirmation: { title: 'Turn off review mode?', message: 'Reviews stop in this repository.', token: 'c1' } };
      host.review = { effective: 'disabled', source: 'clone', scopes: { global: 'unset', clone: 'disabled' } };
      return { status: 'applied', changed: true };
    },
  });
  const p = await openModes(host);
  const sheet = p.sheet('Session');
  assert.ok(shows(p, 'On: nothing turned it off.'));
  await p.tap(p.button(sheet, 'Turn off'));
  assert.deepEqual(sentBy(p, 'set_review_mode'), [{ enabled: false, scope: 'clone' }]);
  assert.ok(shows(p, 'Turn off review mode?'));
  assert.equal(p.row('Review mode'), 'On', 'nothing changes before the confirmation');
  await p.tap(p.button(sheet, 'Confirm'));
  assert.deepEqual(sentBy(p, 'set_review_mode'), [{ enabled: false, scope: 'clone' }, { enabled: false, scope: 'clone', confirmationToken: 'c1' }]);
  assert.equal(p.row('Review mode'), 'Off');
  assert.ok(shows(p, 'Off for this repository.'));
  assert.deepEqual(p.errors(), []);
});

test('a review mode Gentle Shell could not read can’t be switched', async () => {
  const p = await openModes(modesHost({ review: { effective: 'unknown', source: 'unknown', scopes: { global: 'unknown', clone: 'unknown' } } }));
  assert.ok(shows(p, 'Gentle Shell could not read the review mode; nothing is assumed.'));
  assert.equal(p.button(p.sheet('Session'), 'Turn on').disabled, true);
});

test('a refused mode change says why and keeps the mode shown', async () => {
  const host = modesHost({ setPermission: new Refusal('denied', 'Gentle Shell refused the change') });
  const p = await openModes(host);
  await p.tap(choice(p, 'Auto'));
  assert.deepEqual(sentBy(p, 'set_permission_mode'), [{ mode: 'auto' }]);
  assert.deepEqual(p.errors(), ['Gentle Shell refused the change']);
  assert.equal(p.row('Permission mode'), 'Normal');
  assert.equal(choice(p, 'Normal').attrs['aria-pressed'], 'true');
});

test('the background-subagents policy is switched after its confirmation, and a profile chosen for the session alone can be cleared', async () => {
  const host = modesHost({
    binding: { kind: 'explicit', profile: 'Clau-Experto', origin: 'session' },
    background: { effective: 'off', source: 'default', malformed: false, projectFile: 'absent', globalFile: 'absent', capability: 'ready' },
    setBackground: (params) => {
      if (!params.confirmationToken) return { status: 'confirmation_required', confirmation: { title: 'Send helpers to the background?', message: '', token: 'b1' } };
      host.background = { ...host.background, effective: params.policy, source: 'global', globalFile: 'present' };
      return { status: 'applied', changed: true };
    },
    cleared: () => {
      host.binding = { kind: 'inherited', profile: 'Clau-Normal', origin: 'global' };
      return { status: 'cleared' };
    },
  });
  const p = await openModes(host);
  const sheet = p.sheet('Session');
  assert.ok(shows(p, 'off · default'));
  await p.tap(p.button(sheet, 'Turn on'));
  assert.ok(shows(p, 'Send helpers to the background?'));
  await p.tap(p.button(sheet, 'Confirm'));
  assert.deepEqual(sentBy(p, 'set_background_subagents'), [{ policy: 'on' }, { policy: 'on', confirmationToken: 'b1' }]);
  assert.ok(shows(p, 'on · global file'));
  assert.ok(shows(p, 'Profile chosen for this session: “Clau-Experto”'));
  await p.tap(p.button(sheet, 'Use the default profile again'));
  assert.deepEqual(sentBy(p, 'clear_profile_binding'), [{}]);
  assert.ok(!p.button(sheet, 'Use the default profile again'), 'nothing left to clear');
  assert.equal(p.chip('Profiles'), 'Clau-Normal');
  assert.deepEqual(p.errors(), []);
});

test('a Gentle Shell too old for the background policy leaves its control out and shows no error', async () => {
  const p = await openModes(modesHost());
  assert.ok(p.asked.includes('get_background_subagents'));
  assert.equal(shows(p, 'Background subagents'), false);
  assert.deepEqual(p.errors(), []);
});

// A long conversation's first snapshot holds only its latest turns, with no
// image data and long outputs cut; `earlier` says what was left out.
const EARLIER = (messages, users, cut = 0) => ({ messages, users, cut });
const earlierButton = (p) => p.screen.find((e) => e.className === 'tx').children.find((e) => e.className === 'earlier btn sec small');

test('a trimmed snapshot shows its latest messages under Show earlier messages, which opens the stream anew for the whole conversation', async () => {
  const p = page({ model: MODELS.mythos, binding: INHERITED });
  await p.settle();
  p.snapshot({ state: { model: MODELS.opus }, messages: HISTORY, earlier: EARLIER(120, 30) });
  await p.settle();
  assert.deepEqual(p.seen().transcript, ['earlier btn sec small', ...SAID]);
  const button = earlierButton(p);
  assert.equal(button.tag, 'button');
  assert.equal(button.textContent, 'Show earlier messages');
  await p.tap(button);
  assert.deepEqual(p.reopens, ['api/session?machine=m&session=s&full=1']);
  // The whole conversation comes with no `earlier`: the button goes.
  p.snapshot({ state: { model: MODELS.opus }, messages: [...HISTORY, ...HISTORY] });
  await p.settle();
  assert.deepEqual(p.seen().transcript, [...SAID, ...SAID]);
  // Only payloads cut: the button offers the full messages.
  const q = page({ model: MODELS.mythos, binding: INHERITED });
  await q.settle();
  q.snapshot({ state: { model: MODELS.opus }, messages: HISTORY, earlier: EARLIER(0, 0, 2) });
  await q.settle();
  assert.equal(earlierButton(q).textContent, 'Show full messages');
  // Nothing left out: no button.
  const r = page({ model: MODELS.mythos, binding: INHERITED });
  await r.settle();
  r.snapshot({ state: { model: MODELS.opus }, messages: HISTORY, earlier: EARLIER(0, 0) });
  await r.settle();
  assert.deepEqual(r.seen().transcript, SAID);
});

test('in Spanish the earlier-messages and full-messages buttons read in Spanish', async () => {
  const p = page({ language: 'es', model: MODELS.mythos, binding: INHERITED });
  await p.settle();
  p.snapshot({ state: { model: MODELS.opus }, messages: HISTORY, earlier: EARLIER(4, 1) });
  await p.settle();
  assert.equal(earlierButton(p).textContent, 'Mostrar mensajes anteriores');
  p.snapshot({ state: { model: MODELS.opus }, messages: HISTORY, earlier: EARLIER(0, 0, 1) });
  await p.settle();
  assert.equal(earlierButton(p).textContent, 'Mostrar mensajes completos');
});

// The plan a trimmed snapshot carries from the messages it left out, a
// `todo` call's plan in the messages, what the task pill says (null while
// hidden), and the tools the drawer offers (a greyed-out one left out).
const CARRIED = { tasks: [{ title: 'Ship it', status: 'in_progress' }, { title: 'Test it', status: 'pending' }] };
const planned = (title) => [
  { role: 'assistant', content: [{ type: 'toolCall', id: 'p1', name: 'todo', arguments: { action: 'write' } }] },
  { role: 'toolResult', toolCallId: 'p1', toolName: 'todo', content: [], isError: false, details: { gentleTodo: { tasks: [{ title, status: 'in_progress' }] } } },
];
const pillSays = (p) => {
  const pill = p.screen.find((e) => e.className === 'todo-pill');
  return pill.hidden ? null : pill.textContent;
};
async function toolsListed(p) {
  await p.tap(p.screen.find((e) => e.tag === 'button' && e.attrs['aria-controls'] === 'drawer-right'));
  const tools = p.screen.find((e) => e.attrs.id === 'drawer-right').find((e) => e.tag === 'nav').children.filter((e) => !('disabled' in e.attrs)).map((e) => e.textContent);
  await p.key('Escape');
  return tools;
}

test('the plan a trimmed snapshot carries shows in the task pill and the tools at load, and the whole conversation then shows its own', async () => {
  const p = page({ model: MODELS.mythos, binding: INHERITED });
  await p.settle();
  p.snapshot({ state: { model: MODELS.opus }, messages: HISTORY, earlier: EARLIER(120, 30), gentleTodo: CARRIED });
  await p.settle();
  assert.equal(pillSays(p), '0/2Ship it');
  assert.ok((await toolsListed(p)).includes('Plan'));
  await p.tap(p.screen.find((e) => e.className === 'todo-pill'));
  assert.match(p.screen.find((e) => e.attrs.id === 'drawer-right').textContent, /Ship it.*Test it/);
  await p.key('Escape');
  // Show earlier messages: the whole conversation, its plan in its messages.
  await p.tap(earlierButton(p));
  assert.deepEqual(p.reopens, ['api/session?machine=m&session=s&full=1']);
  p.snapshot({ state: { model: MODELS.opus }, messages: [...HISTORY, ...planned('Ship it all'), ...HISTORY] });
  await p.settle();
  assert.equal(pillSays(p), '0/1Ship it all');
  assert.deepEqual(p.seen().transcript.filter((row) => row.startsWith('you:')), ['you: Hello', 'you: Hello']);
  assert.deepEqual(p.errors(), []);
});

test('a plan in the messages loaded goes before the one carried; with none carried and none loaded there is no pill and no Plan tool, as before', async () => {
  const p = page({ model: MODELS.mythos, binding: INHERITED });
  await p.settle();
  p.snapshot({ state: { model: MODELS.opus }, messages: [...HISTORY, ...planned('Newer')], earlier: EARLIER(120, 30), gentleTodo: CARRIED });
  await p.settle();
  assert.equal(pillSays(p), '0/1Newer');
  const q = page({ model: MODELS.mythos, binding: INHERITED });
  await q.settle();
  q.snapshot({ state: { model: MODELS.opus }, messages: HISTORY, earlier: EARLIER(120, 30) });
  await q.settle();
  assert.equal(pillSays(q), null);
  assert.ok(!(await toolsListed(q)).includes('Plan'));
});

test('a prompt repeating the last message is shown once when the next trimmed snapshot starts later in the conversation', async () => {
  const p = page({ model: MODELS.mythos, binding: INHERITED });
  p.clock.now = 1_000_000;
  await p.settle();
  const LAST = [{ role: 'user', content: 'continue' }, { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] }];
  p.snapshot({ state: { model: MODELS.opus }, messages: [...HISTORY, ...LAST], earlier: EARLIER(40, 10) });
  await p.settle();
  p.type('continue');
  await p.send();
  p.commands[0].accept();
  await p.settle();
  // Reconnected: the new snapshot's window starts at the prompt itself.
  p.snapshot({ state: { model: MODELS.opus, isStreaming: true }, messages: [{ role: 'user', content: 'continue' }], earlier: EARLIER(44, 12) });
  await p.settle();
  assert.deepEqual(p.seen().transcript, ['earlier btn sec small', 'you: continue']);
});

// The line a snapshot taken while the agent starts shows, and the requests
// the screen made (commands and Desktop requests).
const startingLine = (p) => p.screen.find((e) => e.className === 'tx').children.find((e) => e.className === 'line starting')?.textContent;
const asksMade = (p) => [...p.ran, ...p.asked];

test('a session whose agent is still starting shows at once with the starting line and a composer to send with, asking the agent nothing yet', async () => {
  const p = page({ model: MODELS.mythos, binding: INHERITED });
  p.clock.now = 1_000_000;
  await p.settle();
  p.snapshot({ starting: true, state: {}, messages: [], questions: [] });
  await p.settle();
  assert.deepEqual([p.seen(), startingLine(p), asksMade(p)], [
    { ...IDLE, transcript: ['line starting'] }, 'The agent is starting…', [],
  ]);
  // Restored after a restart: its saved conversation under the line.
  const q = page({ language: 'es', model: MODELS.mythos, binding: INHERITED });
  await q.settle();
  q.snapshot({ starting: true, state: {}, messages: HISTORY, questions: [] });
  await q.settle();
  assert.deepEqual([q.seen().transcript, startingLine(q)], [[...SAID, 'line starting'], 'El agente se está iniciando…']);
  // The agent's own snapshot replaces it and the screen reads the rest.
  p.snapshot({ state: { model: MODELS.opus }, messages: HISTORY });
  await p.settle();
  assert.deepEqual([p.seen(), startingLine(p)], [IDLE, undefined]);
  assert.ok(asksMade(p).length > 0);
});

test('a prompt sent while the agent starts stays on its way, and the agent’s snapshot replaces the starting one without dropping or doubling it', async () => {
  const sentWhileStarting = async (saved) => {
    const p = page({ model: MODELS.mythos, binding: INHERITED });
    p.clock.now = 1_000_000;
    await p.settle();
    p.snapshot({ starting: true, state: {}, messages: saved, questions: [] });
    await p.settle();
    p.type('Fix the bug');
    await p.send();
    return p;
  };
  // Its saved conversation could not be read: the agent's has more of the
  // reader's messages, none of them this prompt.
  const p = await sentWhileStarting([]);
  const onItsWay = p.seen().transcript;
  p.snapshot({ state: { model: MODELS.opus }, messages: HISTORY });
  await p.settle();
  const replaced = p.seen().transcript;
  p.commands[0].accept();
  p.record({ type: 'agent_start' });
  p.record(userRecord('Fix the bug'));
  await p.settle();
  // Read from its file: the same conversation, the prompt repeating its
  // last message.
  const q = await sentWhileStarting([{ role: 'user', content: 'Fix the bug' }]);
  q.snapshot({ state: { model: MODELS.opus }, messages: [{ role: 'user', content: 'Fix the bug' }] });
  await q.settle();
  const repeated = q.seen().transcript;
  q.commands[0].accept();
  q.record({ type: 'agent_start' });
  q.record(userRecord('Fix the bug'));
  await q.settle();
  assert.deepEqual([onItsWay, replaced, p.seen().transcript, repeated, q.seen().transcript], [
    ['line starting', 'you (Waiting for the agent to start…): Fix the bug'],
    [...SAID, 'you (sending): Fix the bug'],
    [...SAID, 'you: Fix the bug'],
    ['you: Fix the bug', 'you (sending): Fix the bug'],
    ['you: Fix the bug', 'you: Fix the bug'],
  ]);
  assert.deepEqual(p.commands.map((x) => x.command), [{ type: 'prompt', message: 'Fix the bug' }]);
});

// A conversation whose agent is still starting, its saved conversation
// `saved`, with `text` sent from the phone; its texts in `language`.
async function sentWhileStarting({ language = 'en', saved = [], text = 'Fix the bug' } = {}) {
  const p = page({ language, model: MODELS.mythos, binding: INHERITED });
  p.clock.now = 1_000_000;
  await p.settle();
  p.snapshot({ starting: true, state: {}, messages: saved, questions: [] });
  await p.settle();
  p.type(text);
  await p.send();
  return p;
}
const endedNotice = (p) => { const el = p.screen.find((e) => e.className === 'ended'); return el.hidden ? '' : el.textContent; };

test('a prompt sent while the agent starts says it waits for the agent to start, in English and Spanish, and reads as sending once the agent is up', async () => {
  const p = await sentWhileStarting();
  const waiting = p.seen();
  p.snapshot({ state: { model: MODELS.opus }, messages: HISTORY });
  await p.settle();
  const up = p.seen();
  p.commands[0].accept();
  p.record({ type: 'agent_start' });
  p.record(userRecord('Fix the bug'));
  await p.settle();
  const es = await sentWhileStarting({ language: 'es' });
  assert.deepEqual([waiting, up, p.seen().transcript, es.seen().transcript], [
    { ...IDLE, transcript: ['line starting', 'you (Waiting for the agent to start…): Fix the bug'], working: '0s Thinking…', send: 'blocked', stop: 'blocked' },
    { ...IDLE, transcript: [...SAID, 'you (sending): Fix the bug'], working: '0s Thinking…', send: 'blocked', stop: 'blocked' },
    [...SAID, 'you: Fix the bug'],
    ['line starting', 'you (Esperando a que el agente arranque…): Fix the bug'],
  ]);
});

test('a prompt sent while the agent starts whose answer outlasts the host’s wait stays on its way, and the agent’s turn shows it once', async () => {
  const p = await sentWhileStarting();
  // The host's ~30 s wait for the booting agent ran out (502).
  p.commands[0].fail('the machine did not answer');
  await p.settle();
  const late = p.seen();
  p.snapshot({ state: { model: MODELS.opus }, messages: HISTORY });
  await p.settle();
  const up = p.seen().transcript;
  p.record({ type: 'agent_start' });
  p.record(userRecord('Fix the bug'));
  await p.settle();
  const shown = p.seen().transcript;
  // The agent's turn lands after the grace too: still shown once.
  await p.wait(8000);
  assert.deepEqual([late, up, shown, p.seen().transcript], [
    { ...IDLE, transcript: ['line starting', 'you (Waiting for the agent to start…): Fix the bug'], working: '0s Thinking…', send: 'blocked', stop: 'blocked' },
    [...SAID, 'you (sending): Fix the bug'],
    [...SAID, 'you: Fix the bug'],
    [...SAID, 'you: Fix the bug'],
  ]);
  assert.deepEqual(p.commands.map((x) => x.command), [{ type: 'prompt', message: 'Fix the bug' }]);
});

test('a prompt whose wait ran out while the agent started, and that the agent never takes, is not sent once the agent is up and the grace passes; its late turn still shows it once', async () => {
  const p = await sentWhileStarting();
  p.commands[0].fail('the machine did not answer');
  await p.settle();
  // No grace while the agent starts: it has read nothing yet.
  const whileStarting = [...p.timers.values()].map((x) => x.ms);
  p.snapshot({ state: { model: MODELS.opus }, messages: HISTORY });
  await p.settle();
  const graces = [...p.timers.values()].map((x) => x.ms);
  await p.wait(8000);
  const notSent = p.seen();
  // It came after all: the real message takes its place (T10's path).
  p.record({ type: 'agent_start' });
  p.record(userRecord('Fix the bug'));
  await p.settle();
  assert.deepEqual([whileStarting, graces, notSent, p.seen().transcript], [
    [],
    [8000],
    { ...IDLE, transcript: [...SAID, 'you (Not sent: the machine did not answer): Fix the bug [Retry, Edit]'] },
    [...SAID, 'you: Fix the bug'],
  ]);
  // The wait ran out after the agent was up: the grace starts at once.
  const q = await sentWhileStarting();
  q.snapshot({ state: { model: MODELS.opus }, messages: HISTORY });
  await q.settle();
  q.commands[0].fail('the machine did not answer');
  await q.settle();
  const held = q.seen().transcript;
  await q.wait(8000);
  assert.deepEqual([held, q.seen().transcript], [
    [...SAID, 'you (sending): Fix the bug'],
    [...SAID, 'you (Not sent: the machine did not answer): Fix the bug [Retry, Edit]'],
  ]);
});

test('a prompt sent while the agent starts that the session refuses outright, or that fails before or after the start, is not sent at once, as before', async () => {
  const p = await sentWhileStarting();
  p.commands[0].refuse('busy');
  await p.settle();
  const q = await conversationWith();
  q.type('Fix the bug');
  await q.send();
  q.commands[0].fail('pc is not reachable');
  await q.settle();
  assert.deepEqual([p.seen().transcript, q.seen().transcript], [
    ['line starting', 'you (Not sent: busy): Fix the bug [Retry, Edit]'],
    [...SAID, 'you (Not sent: pc is not reachable): Fix the bug [Retry, Edit]'],
  ]);
});

test('the starting line goes when the stream ends or the session is gone, leaving the ended notice alone', async () => {
  const p = await sentWhileStarting({ text: '' });
  p.ended({ reason: 'the agent exited' });
  await p.settle();
  const q = await sentWhileStarting({ text: '' });
  q.state.linked = true;
  q.state.machines = [{ id: 'm', name: 'pc', status: 'connected', sessions: [] }];
  q.link(false, 3);
  await q.settle();
  assert.deepEqual([startingLine(p), endedNotice(p), p.seen().transcript, startingLine(q), endedNotice(q)], [
    undefined, 'This session ended: the agent exited.', [], undefined, 'This session ended.',
  ]);
});

test('an image whose data the snapshot left out is a placeholder, and a cut output says it was cut', async () => {
  const p = await conversationWith();
  p.snapshot({
    state: { model: MODELS.opus },
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'Look' }, { type: 'image', mimeType: 'image/png' }], cut: true },
      { role: 'assistant', content: [{ type: 'toolCall', id: 't1', name: 'bash', arguments: { command: 'ls' } }] },
      { role: 'toolResult', toolCallId: 't1', content: [{ type: 'text', text: 'a\nb' }], isError: false, cut: true },
      { role: 'bashExecution', command: 'pwd', output: '/w', exitCode: 0, cut: true },
    ],
    earlier: EARLIER(0, 0, 3),
  });
  await p.settle();
  assert.deepEqual(tiles(bubbles(p).at(-1)), [{ tag: 'div', name: 'Image 1 of 1', placeholder: 'Image 1' }]);
  const notes = [];
  for (const row of p.screen.find((e) => e.className === 'tx').children.filter((e) => e.className.startsWith('tool'))) {
    row.find((e) => e.className === 'tool-line').click();
    await p.settle();
  }
  p.screen.find((e) => { if (e.className === 'line cut') notes.push(e.textContent); return false; });
  assert.deepEqual(notes, ['Output cut to load faster.', 'Output cut to load faster.']);
});

// P18: the working line names the phase the desktop shows (in English, as the
// desktop does): the feed's label first, else the one the tool calls imply.
// The working line as `seen()` reads it, with a question waiting too.
function workingLine(p) {
  const line = p.screen.find((e) => /^thinking\b/.test(e.className));
  return line.hidden ? '' : [line.children[0].textContent, line.find((e) => e.className === 'phase').children[1].textContent].filter(Boolean).join(' ');
}

// P19: a question asked right after the agent wrote shows that text too:
// the transcript scrolls to where the agent's latest text starts.
test('a question that comes right after the agent’s text shows that text in the transcript from its start, also when the conversation opens on it', async () => {
  // Where things sit on the page: the transcript's top, and the agent's text
  // further down.
  const at = (top) => (el) => (el.className === 'tx' ? { top: 100 } : el.className === 'say' && el.textContent === 'The file is in src/a.rs.' ? { top } : null);
  const host = { model: MODELS.mythos, binding: INHERITED };
  const p = page(host);
  p.snapshot({ state: { model: MODELS.opus, isStreaming: true }, messages: HISTORY });
  await p.settle();
  const said = [{ type: 'text', text: 'The file is in src/a.rs.' }];
  const call = { type: 'toolCall', id: 'q', name: 'ask_user_choice', arguments: { question: 'Which one?' } };
  p.record({ type: 'message_start', message: { role: 'assistant', content: [] } });
  p.record({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'The file is in src/a.rs.' } });
  p.record({ type: 'message_end', message: { role: 'assistant', content: [...said, call] } });
  p.record({ type: 'tool_execution_start', toolCallId: 'q', toolName: 'ask_user_choice', args: call.arguments });
  await p.settle();
  const tx = p.screen.find((e) => e.className === 'tx');
  host.layout = at(500);
  p.record({ type: 'extension_ui_request', id: 'q1', method: 'select', title: 'Which one?', options: ['a.rs', 'b.rs'] });
  await p.settle();
  assert.deepEqual(p.seen().transcript, [...SAID, 'agent: The file is in src/a.rs.', 'tool running']);
  assert.ok(p.screen.find((e) => e.className === 'ask'), 'the question shows');
  assert.equal(tx.scrollTop, 400);
  // Records that come while it waits keep the text in view.
  host.layout = at(100);
  p.record({ type: 'queue_update', steering: [], followUp: [] });
  await p.settle();
  assert.equal(tx.scrollTop, 400);

  // Opened with the question already asked.
  const qhost = { model: MODELS.mythos, binding: INHERITED, layout: at(350) };
  const q = page(qhost);
  q.snapshot({ state: { model: MODELS.opus, isStreaming: true }, messages: [...HISTORY, { role: 'assistant', content: [...said, call] }], questions: [{ id: 'q1', method: 'select', title: 'Which one?', options: ['a.rs'] }] });
  await q.settle();
  assert.equal(q.screen.find((e) => e.className === 'tx').scrollTop, 250);
});

test('a running tool shows its phase in the working line until the turn ends, and a new turn starts without it', async () => {
  const p = await conversationWith();
  const trace = [];
  const step = async (r, note) => {
    if (r.type === 'snapshot') p.snapshot(r.snap);
    else p.record(r);
    await p.settle();
    trace.push([note, workingLine(p)]);
  };
  await step({ type: 'agent_start' }, 'turn');
  await step({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'read', args: { path: 'a.rs' } }, 'read');
  await step({ type: 'tool_execution_end', toolCallId: 't1', result: { content: [] } }, 'read done');
  await step({ type: 'tool_execution_start', toolCallId: 't2', toolName: 'mystery', args: {} }, 'no phase');
  await step({ type: 'tool_execution_start', toolCallId: 't3', toolName: 'bash', args: { command: 'cargo test' } }, 'bash');
  await step({ type: 'extension_ui_request', id: 'q1', method: 'confirm', title: 'Go on?', message: '' }, 'question');
  await step({ type: 'snapshot', snap: { state: { model: MODELS.opus, isStreaming: true }, messages: HISTORY } }, 'reload');
  await step({ type: 'tool_execution_start', toolCallId: 't4', toolName: 'edit', args: { path: 'src/a.rs' } }, 'edit');
  await step({ type: 'agent_end' }, 'end');
  await step({ type: 'agent_start' }, 'next turn');
  await step({ type: 'tool_execution_start', toolCallId: 't5', toolName: 'grep', args: {} }, 'grep');
  await step({ type: 'agent_settled' }, 'settled');
  await step({ type: 'agent_start' }, 'new turn');
  assert.deepEqual(trace, [
    ['turn', '0s Thinking…'],
    ['read', '0s exploring…'],
    ['read done', '0s exploring…'],
    ['no phase', '0s exploring…'],
    ['bash', '0s checking…'],
    ['question', '0s Waiting for you'],
    ['reload', '0s Thinking…'],
    ['edit', '0s implementing…'],
    ['end', ''],
    ['next turn', '0s Thinking…'],
    ['grep', '0s exploring…'],
    ['settled', ''],
    ['new turn', '0s Thinking…'],
  ]);
});

test('the phase label of Gentle Shell’s session feed goes before the inferred phase, as on the desktop', async () => {
  const p = await conversationWith();
  const feed = (sections) => ({
    type: 'extension_ui_request', id: 'w1', method: 'setWidget', widgetKey: 'gentle-desktop-rpc',
    widgetLines: [JSON.stringify({ schema: 'gentle-shell.desktop-rpc/v1', kind: 'event', seq: 4, event: 'session_snapshot', data: { sections } })],
  });
  const activity = (phaseLabel) => ({ activity: { state: 'working', streaming: true, phase: null, phaseLabel, blockedLabel: null, agents: 0, jobs: 0, label: 'Working' } });
  const trace = [];
  const step = async (r, note) => {
    p.record(r);
    await p.settle();
    trace.push([note, workingLine(p)]);
  };
  await step({ type: 'agent_start' }, 'turn');
  await step({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'read', args: {} }, 'read');
  await step(feed(activity('implementing…')), 'feed');
  await step({ type: 'tool_execution_start', toolCallId: 't2', toolName: 'bash', args: { command: 'cargo test' } }, 'bash');
  await step(feed({ context: { percent: 20 } }), 'other section');
  await step(feed(activity(null)), 'feed without label');
  await step(feed(activity('verifying…')), 'feed again');
  await step({ type: 'agent_settled' }, 'settled');
  await step({ type: 'agent_start' }, 'new turn');
  assert.deepEqual(trace, [
    ['turn', '0s Thinking…'],
    ['read', '0s exploring…'],
    ['feed', '0s implementing…'],
    ['bash', '0s implementing…'],
    ['other section', '0s implementing…'],
    ['feed without label', '0s checking…'],
    ['feed again', '0s verifying…'],
    ['settled', ''],
    ['new turn', '0s Thinking…'],
  ]);
  assert.deepEqual(p.seen().transcript, [...SAID, 'tool failed', 'tool failed', 'worked'], 'the feed draws nothing in the transcript');
});

// P24: the feed's label is read as the desktop reads it, `get_snapshot` of
// the activity section, once each time the conversation is loaded with its
// agent at work: the snapshot holds no label, and the feed pushes one only
// when it changes.
const feedAnswer = (phaseLabel) => ({
  schema: 'gentle-shell.desktop-rpc/v1', sequence: 3,
  state: { config: { stores: [] }, session: { activity: { state: 'working', streaming: true, phase: null, phaseLabel, blockedLabel: null, agents: 0, jobs: 0, label: 'Working' } } },
});
const feedPush = (phaseLabel) => ({
  type: 'extension_ui_request', id: 'w1', method: 'setWidget', widgetKey: 'gentle-desktop-rpc',
  widgetLines: [JSON.stringify({ schema: 'gentle-shell.desktop-rpc/v1', kind: 'event', seq: 4, event: 'session_snapshot', data: { sections: { activity: { phaseLabel } } } })],
});
const feedReads = (p) => p.sent.filter((r) => r.method === 'get_snapshot');
const WORKING = { state: { model: MODELS.opus, isStreaming: true }, messages: HISTORY };

test('the working line shows the session feed’s phase label from the moment the conversation loads: read once per snapshot, then followed as the feed pushes it', async () => {
  let label = 'checking…';
  const host = { model: MODELS.mythos, binding: INHERITED, feed: () => feedAnswer(label) };
  const p = page(host);
  p.clock.now = 1_000_000;
  p.snapshot(WORKING);
  await p.settle();
  const trace = [];
  const note = (what) => trace.push([what, workingLine(p), feedReads(p).length]);
  note('open');
  // The feed's label goes before the phase a tool call implies.
  p.record({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'read', args: { path: 'a.rs' } });
  await p.settle();
  note('read');
  p.record(feedPush('implementing…'));
  await p.settle();
  note('pushed');
  // The feed with no label leaves the inferred phase.
  p.record(feedPush(null));
  await p.settle();
  note('no label');
  p.record({ type: 'agent_settled' });
  await p.settle();
  note('idle');
  // A new turn is not read: the feed pushes its label.
  p.record({ type: 'agent_start' });
  p.record(feedPush('verifying…'));
  await p.settle();
  note('new turn');
  // The stream came back (the phone returned to the app): read again.
  label = 'reviewing…';
  p.snapshot(WORKING);
  await p.settle();
  note('loaded again');
  assert.deepEqual(trace, [
    ['open', '0s checking…', 1],
    ['read', '0s checking…', 1],
    ['pushed', '0s implementing…', 1],
    ['no label', '0s exploring…', 1],
    ['idle', '', 1],
    ['new turn', '0s verifying…', 1],
    ['loaded again', '0s reviewing…', 2],
  ]);
  // Only the activity section, every time.
  assert.deepEqual(new Set(feedReads(p).map((r) => JSON.stringify(r.params))), new Set(['{"sections":["activity"]}']));
});

test('the feed’s answer never replaces a label the feed pushed meanwhile, nor names a turn that ended; an idle session’s is not read, nor an agent’s that is still starting', async () => {
  let answer;
  const host = { model: MODELS.mythos, binding: INHERITED, feed: () => new Promise((resolve) => { answer = resolve; }) };
  const p = page(host);
  p.clock.now = 1_000_000;
  p.snapshot(WORKING);
  await p.settle();
  p.record(feedPush('implementing…'));
  await p.settle();
  answer(feedAnswer('checking…'));
  await p.settle();
  const pushed = workingLine(p);
  // Asked while the turn ran, answered once it ended and another began.
  p.snapshot(WORKING);
  await p.settle();
  p.record({ type: 'agent_settled' });
  p.record({ type: 'agent_start' });
  await p.settle();
  answer(feedAnswer('checking…'));
  await p.settle();
  assert.deepEqual([pushed, workingLine(p), feedReads(p).length], ['0s implementing…', '0s Thinking…', 2]);

  const idle = page({ model: MODELS.mythos, binding: INHERITED, feed: () => feedAnswer('checking…') });
  idle.snapshot({ starting: true, state: {}, messages: [], questions: [] });
  await idle.settle();
  const starting = feedReads(idle).length;
  idle.snapshot({ state: { model: MODELS.opus }, messages: HISTORY });
  await idle.settle();
  assert.deepEqual([starting, feedReads(idle).length, idle.seen()], [0, 0, IDLE]);
  // The agent that was starting comes up at work: read then.
  idle.snapshot(WORKING);
  await idle.settle();
  assert.equal(feedReads(idle).length, 1);
});

test('a host or a Gentle Shell that does not offer the feed read is not asked again while the screen is open, and the inferred phase stays; a read that fails is asked again when the conversation loads again', async () => {
  for (const refusal of [new ServerRefusal(403, 'get_snapshot is not offered to the phone'), undefined]) {
    const host = { model: MODELS.mythos, binding: INHERITED, feed: refusal };
    const p = page(host);
    p.clock.now = 1_000_000;
    p.snapshot(WORKING);
    await p.settle();
    p.snapshot(WORKING);
    await p.settle();
    p.record({ type: 'tool_execution_start', toolCallId: 't2', toolName: 'bash', args: { command: 'cargo test' } });
    await p.settle();
    assert.deepEqual([feedReads(p).length, workingLine(p), p.errors()], [1, '0s checking…', []], String(refusal?.status ?? 'unsupported_method'));
  }
  // The session doesn't answer: the inferred phase shows, and the next load asks again.
  const host = { model: MODELS.mythos, binding: INHERITED, feed: new Error('the session did not answer the request') };
  const p = page(host);
  p.clock.now = 1_000_000;
  p.snapshot(WORKING);
  await p.settle();
  const failed = workingLine(p);
  host.feed = feedAnswer('implementing…');
  p.snapshot(WORKING);
  await p.settle();
  assert.deepEqual([failed, workingLine(p), feedReads(p).length, p.errors()], ['0s Thinking…', '0s implementing…', 2, []]);
});

// P25: the agent's thoughts open to show their text, as on the desktop.
const thoughtRows = (p) => {
  const found = [];
  p.screen.find((e) => { if (/^think\b/.test(e.className)) found.push(e); return false; });
  return found;
};
// What a thought row shows: its line, whether it opens, and the text and
// notes it shows open.
const thoughtSeen = (p) => thoughtRows(p).map((row) => {
  const detail = row.tag === 'button' ? row.parent.find((e) => e.className === 'tool-detail thought') : null;
  return {
    line: row.textContent,
    opens: row.tag === 'button' ? row.attrs['aria-expanded'] : 'no',
    shown: detail && !detail.hidden ? detail.children.map((e) => e.textContent) : [],
  };
});

test('a thought shows its text when tapped, from the snapshot and as it streams, and says when it was cut; one without text opens nothing', async () => {
  const p = page({ model: MODELS.mythos, binding: INHERITED });
  p.clock.now = 1_000_000;
  p.snapshot({ state: { model: MODELS.opus, isStreaming: true }, messages: [
    ...HISTORY,
    { role: 'user', content: 'Why?' },
    { role: 'assistant', content: [
      { type: 'thinking', thinking: 'Plan: read a.rs', thinkingSignature: 'sig' },
      { type: 'thinking', thinking: 'x'.repeat(100), cut: true },
      { type: 'thinking', thinking: '', redacted: true },
      { type: 'text', text: 'Because.' },
    ], cut: true },
  ] });
  await p.settle();
  assert.deepEqual(thoughtSeen(p), [
    { line: 'Thought', opens: 'false', shown: [] },
    { line: 'Thought', opens: 'false', shown: [] },
    { line: 'Thought', opens: 'no', shown: [] },
  ]);
  thoughtRows(p)[0].click();
  thoughtRows(p)[1].click();
  await p.settle();
  assert.deepEqual(thoughtSeen(p).slice(0, 2), [
    { line: 'Thought', opens: 'true', shown: ['Plan: read a.rs'] },
    { line: 'Thought', opens: 'true', shown: ['x'.repeat(100), 'Thinking cut short.'] },
  ]);
  // Live: open while it streams, its text grows in place, and it stays open
  // once the message ends with its final content.
  p.record({ type: 'message_start', message: { role: 'assistant', content: [] } });
  p.record({ type: 'message_update', assistantMessageEvent: { type: 'thinking_start', contentIndex: 0 } });
  p.record({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: 'Look' } });
  await p.settle();
  thoughtRows(p).at(-1).click();
  await p.settle();
  const live = [thoughtSeen(p).at(-1)];
  p.record({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: ' here' } });
  await p.settle();
  live.push(thoughtSeen(p).at(-1));
  p.clock.now += 2500;
  p.record({ type: 'message_update', assistantMessageEvent: { type: 'thinking_end', contentIndex: 0, content: 'Look here first' } });
  p.record({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'Look here first' }, { type: 'text', text: 'Found it.' }] } });
  await p.settle();
  live.push(thoughtSeen(p).at(-1));
  assert.deepEqual(live, [
    { line: 'Thinking…', opens: 'true', shown: ['Look'] },
    { line: 'Thinking…', opens: 'true', shown: ['Look here'] },
    { line: 'Thought2.5s', opens: 'true', shown: ['Look here first'] },
  ]);
  // Tapped again, it closes.
  thoughtRows(p).at(-1).click();
  await p.settle();
  assert.deepEqual(thoughtSeen(p).at(-1), { line: 'Thought2.5s', opens: 'false', shown: [] });
});

test('a thought followed live keeps at most THINKING_CAP of its text, marked cut', async () => {
  const p = await conversationWith({ streaming: true });
  p.record({ type: 'message_start', message: { role: 'assistant', content: [] } });
  p.record({ type: 'message_update', assistantMessageEvent: { type: 'thinking_start', contentIndex: 0 } });
  for (let i = 0; i < 5; i++) p.record({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: 'y'.repeat(THINKING_CAP / 2) } });
  await p.settle();
  thoughtRows(p).at(-1).click();
  await p.settle();
  const [text, note] = thoughtSeen(p).at(-1).shown;
  assert.deepEqual([text.length, note], [THINKING_CAP, 'Thinking cut short.']);
});

test('a thought’s text with markup shows as text', async () => {
  const evil = '<img src=x onerror=alert(1)><script>alert(2)</script> **b** [l](javascript:x)';
  const p = page({ model: MODELS.mythos, binding: INHERITED });
  p.snapshot({ state: { model: MODELS.opus }, messages: [...HISTORY, { role: 'user', content: 'q' }, { role: 'assistant', content: [{ type: 'thinking', thinking: evil }, { type: 'text', text: 'ok' }] }] });
  await p.settle();
  const row = thoughtRows(p)[0];
  row.click();
  await p.settle();
  const para = row.parent.find((e) => e.className === 'tool-detail thought').children[0];
  assert.deepEqual([para.children.some((c) => c instanceof FakeElement), para.textContent], [false, evil]);
});

test('a new snapshot folds the thoughts opened, though their places now hold other messages', async () => {
  const said = (n) => [{ role: 'user', content: n }, { role: 'assistant', content: [{ type: 'thinking', thinking: `${n}0` }, { type: 'thinking', thinking: `${n}1` }, { type: 'text', text: n }] }];
  const p = page({ model: MODELS.mythos, binding: INHERITED });
  p.snapshot({ state: { model: MODELS.opus }, messages: said('a') });
  await p.settle();
  thoughtRows(p)[1].click();
  await p.settle();
  assert.deepEqual(thoughtRows(p).map((r) => r.attrs['aria-expanded']), ['false', 'true']);
  p.snapshot({ state: { model: MODELS.opus }, messages: [...said('z'), ...said('a')] });
  await p.settle();
  assert.deepEqual(thoughtRows(p).map((r) => r.attrs['aria-expanded']), ['false', 'false', 'false', 'false']);
});

test('feed reads answered in reverse order end on the later load’s label', async () => {
  const pending = [];
  const p = page({ model: MODELS.mythos, binding: INHERITED, feed: () => new Promise((r) => pending.push(r)) });
  p.clock.now = 1_000_000;
  p.snapshot(WORKING);
  await p.settle();
  p.snapshot(WORKING);
  await p.settle();
  pending[1](feedAnswer('second…'));
  await p.settle();
  pending[0](feedAnswer('first…'));
  await p.settle();
  assert.deepEqual([workingLine(p), feedReads(p).length], ['0s second…', 2]);
});

// S17 (P7a, P7c): the desktop's keyboard actions, by touch.

// The transcript, and a long press on `el` in it: the finger down, held for
// half a second, then lifted.
const transcript = (p) => p.screen.find((e) => e.className === 'tx');
const fire = (el, type, event = {}) => {
  for (const fn of [...(el.listeners?.[type] || [])]) fn({ type, currentTarget: el, clientX: 100, clientY: 300, button: 0, pointerType: 'touch', preventDefault() { this.prevented = true; }, stopPropagation() {}, ...event });
};
async function longPress(p, el) {
  const tx = transcript(p);
  fire(tx, 'pointerdown', { target: el });
  await p.wait(500);
  fire(tx, 'pointerup', { target: el });
  await p.settle();
}
// A message's actions button.
const actionsOf = (el) => el.find((e) => e.tag === 'button' && e.attrs['aria-label'] === 'Message actions');
// The open sheet's buttons, by their text.
const sheetButtons = (sheet) => { const found = []; sheet.find((e) => { if (e.tag === 'button' && e.className !== 'iconbtn') found.push(e.textContent); return false; }); return found; };
const toast = (p) => p.screen.find((e) => e.className === 'toast');
const agentSaid = (p, text) => p.screen.find((e) => e.className === 'say' && e.textContent === text);
const youSaid = (p, text) => p.screen.find((e) => e.className === 'prompt' && e.children.find((c) => c.tag === 'span')?.textContent === text);

test('the actions button on the agent’s message opens Copy, which puts its text on the clipboard and says Copied for a moment; a long press or the context menu is left to the phone’s own text selection', async () => {
  const p = await conversationWith();
  const say = agentSaid(p, 'Hi');
  // A long press, and the menu it brings, are the phone's: selecting a
  // part of the text and copying it. The page opens nothing over them.
  await longPress(p, say.children[0]);
  const menu = {};
  fire(transcript(p), 'contextmenu', Object.assign(menu, { target: say.children[0], preventDefault() { menu.prevented = true; } }));
  await p.settle();
  assert.equal(p.sheet('Message'), null, 'a long press opens no sheet');
  assert.equal(menu.prevented, undefined, 'the browser’s own menu is not kept shut');
  await p.tap(actionsOf(say));
  const sheet = p.sheet('Message');
  assert.ok(sheet, 'the message sheet is open');
  // Not the reader's own: nothing to edit.
  assert.deepEqual(sheetButtons(sheet), ['Copy']);
  await p.tap(p.button(sheet, 'Copy'));
  assert.deepEqual(p.copied, ['Hi']);
  assert.equal(p.sheet('Message'), null, 'the sheet closes');
  assert.deepEqual([toast(p).hidden, toast(p).textContent], [false, 'Copied']);
  await p.wait(2000);
  assert.equal(toast(p).hidden, true);
  // Nothing else changed.
  assert.deepEqual(p.seen(), IDLE);
});

test('the actions button on the reader’s own message opens Copy and Edit and resend, and a clipboard that refuses says it couldn’t copy; a message on its way has no actions yet', async () => {
  const p = page({ model: MODELS.mythos, binding: INHERITED, copyFails: true });
  p.snapshot({ state: { model: MODELS.opus }, messages: HISTORY });
  await p.settle();
  p.type('Next');
  await p.send();
  const pending = p.screen.find((e) => e.className === 'prompt pending');
  assert.ok(pending, 'the message on its way shows');
  assert.equal(actionsOf(pending), null);
  await p.tap(actionsOf(youSaid(p, 'Hello')));
  assert.deepEqual(sheetButtons(p.sheet('Message')), ['Copy', 'Edit and resend']);
  await p.tap(p.button(p.sheet('Message'), 'Copy'));
  assert.deepEqual(p.copied, ['Hello']);
  assert.equal(toast(p).textContent, 'Couldn’t copy');
});

test('Edit and resend on the reader’s own message puts its text and images back in the field, before what is typed, and takes nothing off the transcript', async () => {
  const p = page({ model: MODELS.mythos, binding: INHERITED });
  const shot = { type: 'image', mimeType: 'image/png', data: 'AAAA' };
  p.snapshot({ state: { model: MODELS.opus }, messages: [{ role: 'user', content: [{ type: 'text', text: 'Fix the bug' }, shot] }, { role: 'assistant', content: [{ type: 'text', text: 'Done' }] }] });
  await p.settle();
  p.type('and the test');
  await p.tap(actionsOf(youSaid(p, 'Fix the bug')));
  await p.tap(p.button(p.sheet('Message'), 'Edit and resend'));
  assert.equal(p.sheet('Message'), null, 'the sheet closes');
  assert.deepEqual(p.seen(), { ...IDLE, field: 'Fix the bug\nand the test', images: 1, transcript: ['you: Fix the bug [1 image]', 'agent: Done'] });
  assert.equal(p.document.activeElement, p.field());
  await p.send();
  assert.deepEqual(p.commands[0].command, { type: 'prompt', message: 'Fix the bug\nand the test', images: [shot] });
});

test('the composer steps through the reader’s earlier prompts here, newest first, by a swipe or the arrow keys, with no buttons of its own; typing leaves the history', async () => {
  // No earlier prompt: a swipe brings nothing.
  const empty = page({ model: MODELS.mythos, binding: INHERITED });
  empty.snapshot({ state: { model: MODELS.opus }, messages: [] });
  await empty.settle();
  const emptyForm = empty.screen.find((e) => e.tag === 'form' && e.className === 'composer');
  fire(emptyForm, 'touchstart', { target: empty.field(), touches: [{ clientX: 100, clientY: 600 }] });
  fire(emptyForm, 'touchend', { target: empty.field(), changedTouches: [{ clientX: 104, clientY: 520 }] });
  await empty.settle();
  assert.equal(empty.field().value, '');

  const p = page({ model: MODELS.mythos, binding: INHERITED });
  p.snapshot({ state: { model: MODELS.opus }, messages: [
    { role: 'user', content: 'first' }, { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
    { role: 'user', content: 'second' }, { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
  ] });
  await p.settle();
  // The composer's row: attach, / and @, the chips and Send; no chevrons.
  assert.deepEqual(p.screen.find((e) => e.className === 'ctrls').children.map((e) => e.className), ['round attach', 'round slash', 'round mention', 'cbar', 'round send']);
  const typing = async (text) => { p.type(text); fire(p.field(), 'input', { target: p.field() }); await p.settle(); };
  const key = async (name, at) => { p.field().selectionStart = p.field().selectionEnd = at ?? p.field().value.length; fire(p.field(), 'keydown', { key: name }); await p.settle(); };
  const form = p.screen.find((e) => e.tag === 'form' && e.className === 'composer');
  const swipe = async (dy) => {
    fire(form, 'touchstart', { target: p.field(), touches: [{ clientX: 100, clientY: 600 }] });
    fire(form, 'touchend', { target: p.field(), changedTouches: [{ clientX: 104, clientY: 600 + dy }] });
    await p.settle();
  };
  const trace = [['empty', p.field().value]];
  await swipe(-80);
  trace.push(['up', p.field().value]);
  await swipe(-80);
  trace.push(['up', p.field().value]);
  await swipe(-80);
  trace.push(['up, none older', p.field().value]);
  await swipe(80);
  trace.push(['down', p.field().value]);
  await swipe(80);
  trace.push(['down', p.field().value]);
  await swipe(80);
  trace.push(['down, none newer', p.field().value]);
  assert.deepEqual(trace, [['empty', ''], ['up', 'second'], ['up', 'first'], ['up, none older', 'first'], ['down', 'second'], ['down', ''], ['down, none newer', '']]);
  // A short or sideways move is no swipe.
  await swipe(-20);
  assert.equal(p.field().value, '');
  // Typing over a recalled prompt leaves the history with what was typed;
  // the arrow keys and a swipe then leave it alone.
  await swipe(-80);
  await typing('second, again');
  await key('ArrowUp', 0);
  assert.equal(p.field().value, 'second, again');
  await swipe(-80);
  assert.equal(p.field().value, 'second, again');
  // An empty field steps again; the arrow keys on the first and last line
  // step too, but not with Shift (selecting).
  await typing('');
  await key('ArrowUp', 0);
  await key('ArrowUp', 0);
  assert.equal(p.field().value, 'first');
  await key('ArrowDown');
  assert.equal(p.field().value, 'second');
  p.field().selectionStart = 0;
  fire(p.field(), 'keydown', { key: 'ArrowUp', shiftKey: true });
  assert.equal(p.field().value, 'second');
  await key('ArrowDown');
  assert.equal(p.field().value, '');
  // A recalled prompt sends as typed, and the field is empty again.
  await swipe(-80);
  await p.send();
  assert.deepEqual(p.commands[0].command, { type: 'prompt', message: 'second' });
  assert.equal(p.field().value, '');
});

test('scrolled away from the end, a round button brings back the latest message and the transcript follows the end again', async () => {
  const p = await conversationWith();
  const tx = transcript(p);
  const jump = () => p.screen.find((e) => e.attrs['aria-label'] === 'Go to the latest message');
  assert.equal(jump().hidden, true, 'at the end: no button');
  Object.defineProperty(tx, 'scrollHeight', { value: 2000, configurable: true });
  tx.clientHeight = 500;
  tx.scrollTop = 900;
  fire(tx, 'scroll', { target: tx });
  await p.settle();
  assert.equal(jump().hidden, false);
  // New lines while away keep the place read.
  p.record({ type: 'agent_start' });
  await p.settle();
  assert.equal(tx.scrollTop, 900);
  await p.tap(jump());
  assert.deepEqual([tx.scrollTop, jump().hidden], [2000, true]);
  Object.defineProperty(tx, 'scrollHeight', { value: 2600, configurable: true });
  p.record({ type: 'agent_settled' });
  await p.settle();
  assert.equal(tx.scrollTop, 2600, 'following the end again');
});

test('the conversation header has a + that opens the new-session screen, between the task pill and Close', async () => {
  const p = await conversationWith();
  const head = p.screen.find((e) => e.className === 'convhead');
  const plus = head.find((e) => e.attrs['aria-label'] === 'New session');
  assert.deepEqual([plus.tag, plus.attrs.href, plus.find((e) => e.tag === 'svg').attrs['data-icon']], ['a', '#/machines', 'plus']);
  assert.deepEqual(head.children.map((e) => e.attrs['aria-label'] ?? e.className), ['Workspaces', 'Back to Inbox', 'todo-pill', 'New session', 'Close this session', 'Tools']);
});

test('as before, typing grows the field to its text and Ctrl or ⌘ with Enter sends', async () => {
  const p = await conversationWith();
  Object.defineProperty(p.field(), 'scrollHeight', { value: 72, configurable: true });
  p.type('Fix the bug');
  fire(p.field(), 'input', { target: p.field() });
  assert.equal(p.field().style.height, '72px');
  fire(p.field(), 'keydown', { key: 'Enter' });
  await p.settle();
  assert.deepEqual(p.commands, [], 'Enter alone is a new line');
  fire(p.field(), 'keydown', { key: 'Enter', ctrlKey: true });
  await p.settle();
  fire(p.field(), 'keydown', { key: 'Enter', metaKey: true });
  assert.deepEqual(p.commands.map((x) => x.command), [{ type: 'prompt', message: 'Fix the bug' }]);
});

// P27: what runs on its own, the session's subagents and background
// processes, shows in the conversation while any runs, as on the desktop:
// counted by the session feed's activity section as it pushes it, else by
// the lists the phone reads.
const feedWork = (agents, jobs, phaseLabel = null) => ({
  type: 'extension_ui_request', id: 'w1', method: 'setWidget', widgetKey: 'gentle-desktop-rpc',
  widgetLines: [JSON.stringify({ schema: 'gentle-shell.desktop-rpc/v1', kind: 'event', seq: 5, event: 'session_snapshot', data: { sections: { activity: { state: 'working', streaming: true, phase: null, phaseLabel, blockedLabel: null, agents, jobs, label: 'Working' } } } })],
});
// A list the feed pushes (`agents_update`, `jobs_update`), as the desktop gets it.
const feedList = (event, data) => ({
  type: 'extension_ui_request', id: 'w2', method: 'setWidget', widgetKey: 'gentle-desktop-rpc',
  widgetLines: [JSON.stringify({ schema: 'gentle-shell.desktop-rpc/v1', kind: 'event', seq: 6, event, data })],
});
// A background process, as `list_jobs` answers it.
const job = (id, status) => ({ id, kind: 'background', label: 'npm run dev', status, startedAt: 1_000_000, endedAt: status === 'running' ? null : 1_000_500, exitCode: status === 'running' ? null : 0 });
const RUNNING = { ...AGENTS[0], id: 'a3' };
// What the reader sees of the work running: where it shows (`working`,
// beside the phase; `idle`, on a line of its own), what it says, and what
// it draws (an icon as `[name]`); '' while nothing shows.
function work(p) {
  const button = p.screen.find((e) => e.tag === 'button' && /^work\b/.test(e.className));
  if (!button) return '';
  for (let n = button; n; n = n.parent) if (n.hidden) return '';
  const look = (el) => (el instanceof FakeElement ? (el.tag === 'svg' ? `[${el.attrs['data-icon']}]` : el.children.map(look).join('')) : el.textContent);
  return `${button.closest('.thinking') ? 'working' : 'idle'}: ${button.attrs['aria-label']} = ${look(button)}`;
}
const workButton = (p) => p.screen.find((e) => e.tag === 'button' && /^work\b/.test(e.className));

test('while subagents or background processes run, the working line counts them beside the phase as the feed pushes them, and shows nothing once none runs', async () => {
  const p = page({ model: MODELS.mythos, binding: INHERITED });
  p.clock.now = 1_000_000;
  p.snapshot(WORKING);
  await p.settle();
  const trace = [];
  const step = async (r, note) => {
    if (r) p.record(r);
    await p.settle();
    trace.push([note, workingLine(p), work(p)]);
  };
  await step(null, 'open');
  await step(feedWork(2, 1, 'exploring…'), 'pushed');
  await step(feedWork(1, 0, 'exploring…'), 'one left');
  await step(feedWork(1, 0), 'no label');
  await step(feedWork(0, 0, 'checking…'), 'none');
  assert.deepEqual(trace, [
    ['open', '0s Thinking…', ''],
    ['pushed', '0s exploring…', 'working: 2 subagents · 1 process = [agents]2[jobs]1'],
    ['one left', '0s exploring…', 'working: 1 subagent = [agents]1'],
    ['no label', '0s Thinking…', 'working: 1 subagent = [agents]1'],
    ['none', '0s checking…', ''],
  ]);
  // The counts draw nothing in the transcript, and the composer stays as it was.
  assert.deepEqual(p.seen().transcript, SAID);
  assert.equal(p.seen().stop, 'open');
});

test('with the agent idle, what still runs shows on a line of its own above the composer, counted from the lists when no feed pushes; a tap opens the sheet of the kind with more running', async () => {
  const p = page({ model: MODELS.mythos, binding: INHERITED, agents: AGENTS, jobs: [job('j1', 'running'), job('j2', 'running'), job('j3', 'exited')] });
  p.snapshot({ state: { model: MODELS.opus }, messages: HISTORY });
  await p.settle();
  assert.equal(work(p), 'idle: 1 subagent · 2 processes = [agents]1 subagent · [jobs]2 processes');
  assert.deepEqual(p.seen(), IDLE, 'no working line, the composer as it was');
  // Its line sits in the panel above the composer.
  const panel = p.screen.find((e) => e.tag === 'main' && e.className === 'panel');
  const at = (el) => panel.children.findIndex((child) => child.contains(el));
  assert.ok(at(workButton(p)) >= 0 && at(workButton(p)) < at(panel.find((e) => e.tag === 'form')), 'above the composer');
  await p.tap(workButton(p));
  assert.ok(p.sheet('Background processes'), 'more processes run: their sheet');

  // In Spanish, more subagents running: theirs; and while the agent works,
  // beside the phase, still from the lists.
  const es = page({ language: 'es', model: MODELS.mythos, binding: INHERITED, agents: [...AGENTS, RUNNING], jobs: [job('j1', 'running')] });
  es.clock.now = 1_000_000;
  es.snapshot({ state: { model: MODELS.opus }, messages: HISTORY });
  await es.settle();
  assert.equal(work(es), 'idle: 2 subagentes · 1 proceso = [agents]2 subagentes · [jobs]1 proceso');
  await es.tap(workButton(es));
  assert.ok(es.sheet('Subagentes'));
  const working = page({ model: MODELS.mythos, binding: INHERITED, agents: AGENTS });
  working.clock.now = 1_000_000;
  working.snapshot(WORKING);
  await working.settle();
  assert.equal(work(working), 'working: 1 subagent = [agents]1');
  // A session that ended runs nothing more: no count is left behind.
  working.ended({ reason: 'closed' });
  await working.settle();
  assert.equal(work(working), '');
});

test('the lists the feed pushes (agents_update, jobs_update) replace those the chips and the count show, with no read; one that is no list changes nothing', async () => {
  const p = page({ model: MODELS.mythos, binding: INHERITED });
  p.clock.now = 1_000_000;
  p.snapshot(WORKING);
  await p.settle();
  const reads = p.asked.length;
  const trace = [];
  const step = async (r, note) => {
    p.record(r);
    await p.settle();
    trace.push([note, p.chip('Subagents'), p.chip('Background processes'), work(p)]);
  };
  await step(feedList('agents_update', { agents: AGENTS }), 'agents');
  await step(feedList('jobs_update', { jobs: [job('j1', 'running')] }), 'jobs');
  await step(feedList('jobs_update', { jobs: [job('j1', 'exited')] }), 'job ended');
  await step(feedList('agents_update', { agents: 'none' }), 'no list');
  await step(feedList('agents_update', { agents: [AGENTS[1]] }), 'agent done');
  assert.deepEqual(trace, [
    ['agents', '1', '0', 'working: 1 subagent = [agents]1'],
    ['jobs', '1', '1', 'working: 1 subagent · 1 process = [agents]1[jobs]1'],
    ['job ended', '1', '1', 'working: 1 subagent = [agents]1'],
    ['no list', '1', '1', 'working: 1 subagent = [agents]1'],
    ['agent done', '1', '1', ''],
  ]);
  assert.equal(p.asked.length, reads, 'nothing read');
  assert.deepEqual(p.seen().transcript, SAID);
});

test('the lists are read again when a subagent or background process starts or ends, and when the session says one finished; as before, when a shell command ends', async () => {
  const p = page({ model: MODELS.mythos, binding: INHERITED });
  p.clock.now = 1_000_000;
  p.snapshot(WORKING);
  await p.settle();
  const reads = () => [p.asked.filter((m) => m === 'list_subagents').length, p.asked.filter((m) => m === 'list_jobs').length];
  const custom = (customType) => ({ type: 'message_end', message: { role: 'custom', customType, content: 'done', display: true, details: null } });
  const trace = [];
  const step = async (r, note) => {
    const [agents, jobs] = reads();
    p.record(r);
    await p.settle();
    const [agentsNow, jobsNow] = reads();
    trace.push([note, agentsNow - agents, jobsNow - jobs]);
  };
  await step({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'subagent_run', args: { agent: 'explore', task: 'Map it' } }, 'subagent starts');
  await step({ type: 'tool_execution_end', toolCallId: 't1', toolName: 'subagent_run', result: { content: [] } }, 'subagent ends');
  await step({ type: 'tool_execution_start', toolCallId: 't2', toolName: 'bash_background', args: { command: 'npm run dev' } }, 'process starts');
  await step({ type: 'tool_execution_end', toolCallId: 't2', toolName: 'bash_background', result: { content: [] } }, 'process started');
  await step({ type: 'tool_execution_start', toolCallId: 't3', toolName: 'monitor', args: { command: 'tail -f log' } }, 'monitor starts');
  await step({ type: 'tool_execution_end', toolCallId: 't3', toolName: 'monitor', result: { content: [] } }, 'monitor started');
  await step({ type: 'tool_execution_start', toolCallId: 't4', toolName: 'read', args: { path: 'a.rs' } }, 'read starts');
  await step({ type: 'tool_execution_end', toolCallId: 't4', toolName: 'read', result: { content: [] } }, 'read ends');
  await step({ type: 'tool_execution_start', toolCallId: 't5', toolName: 'bash', args: { command: 'ls' } }, 'shell starts');
  await step({ type: 'tool_execution_end', toolCallId: 't5', toolName: 'bash', result: { content: [] } }, 'shell ends');
  await step(custom('gentle-agents.result'), 'subagent answered');
  await step(custom('gentle-jobs.notice'), 'process exited');
  await step(custom('gentle-ui.event'), 'other notice');
  assert.deepEqual(trace, [
    ['subagent starts', 1, 1],
    ['subagent ends', 1, 1],
    ['process starts', 1, 1],
    ['process started', 1, 1],
    ['monitor starts', 1, 1],
    ['monitor started', 1, 1],
    ['read starts', 0, 0],
    ['read ends', 0, 0],
    ['shell starts', 0, 0],
    ['shell ends', 1, 1],
    ['subagent answered', 1, 1],
    ['process exited', 1, 1],
    ['other notice', 0, 0],
  ]);
});

test('the lists are read every 20 s while the agent works or anything runs, also after its turn ended, and no more once nothing does', async () => {
  const host = { model: MODELS.mythos, binding: INHERITED, jobs: [job('j1', 'running')] };
  const p = page(host);
  p.clock.now = 1_000_000;
  p.snapshot({ state: { model: MODELS.opus }, messages: HISTORY });
  await p.settle();
  const reads = () => p.asked.filter((m) => m === 'list_jobs').length;
  const trace = [];
  const step = async (note, r) => {
    if (r) p.record(r);
    else await p.interval(20000);
    await p.settle();
    trace.push([note, reads(), work(p)]);
  };
  trace.push(['open', reads(), work(p)]);
  await step('20 s, idle, a process runs');
  host.jobs = [job('j1', 'exited')];
  await step('20 s, it ended');
  await step('20 s, nothing runs');
  await step('turn', { type: 'agent_start' });
  await step('20 s, working');
  await step('settled', { type: 'agent_settled' });
  await step('20 s, idle again');
  assert.deepEqual(trace, [
    ['open', 1, 'idle: 1 process = [jobs]1 process'],
    ['20 s, idle, a process runs', 2, 'idle: 1 process = [jobs]1 process'],
    ['20 s, it ended', 3, ''],
    ['20 s, nothing runs', 3, ''],
    ['turn', 3, ''],
    ['20 s, working', 4, ''],
    ['settled', 5, ''],
    ['20 s, idle again', 5, ''],
  ]);
});
