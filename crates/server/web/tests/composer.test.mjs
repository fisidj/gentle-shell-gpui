// The composer's / command menu (the session's commands, Pi's `get_commands`)
// and its @ file mention (the session's folder through `GET api/browse`),
// driven through the same fake page and host as the other screens
// (harness.mjs): `node --test crates/server/web/tests/*.mjs`.
import test from 'node:test';
import assert from 'node:assert/strict';
import { page, MODELS } from './harness.mjs';

const INHERITED = { kind: 'inherited', profile: null, origin: null };

// The session's commands as Pi lists them: a prompt template, a skill and an
// extension command without a description.
const COMMANDS = [
  { name: 'fix-tests', description: 'Fix failing tests', source: 'prompt', sourceInfo: { path: '/w/.pi/prompts/fix-tests.md', source: 'local', scope: 'project', origin: 'top-level' } },
  { name: 'skill:gentle-ai-sdd', description: 'Spec-driven development', source: 'skill', sourceInfo: { path: '/u/skills/sdd', source: 'auto', scope: 'user', origin: 'package' } },
  { name: 'gentle:review', source: 'extension', sourceInfo: { path: '/u/ext/gentle', source: 'auto', scope: 'user', origin: 'package' } },
];

const FOLDERS = {
  '/w': [{ name: 'README.md', dir: false }, { name: 'src', dir: true }, { name: '.git', dir: true }],
  '/w/src': [{ name: 'main.rs', dir: false }, { name: 'ui', dir: true }],
  '/w/src/ui': [{ name: 'button tile.rs', dir: false }],
};
const folders = (path) => (path in FOLDERS ? { type: 'folder', id: 'web-browse-1', path, entries: FOLDERS[path] } : { error: `${path}: not found` });

async function conversation(host = {}) {
  const p = page({ model: MODELS.mythos, binding: INHERITED, ...host });
  p.snapshot({ state: { model: MODELS.opus }, messages: [{ role: 'user', content: 'The question of now' }] });
  await p.settle();
  return p;
}

const slashButton = (p) => p.screen.find((e) => e.tag === 'button' && e.className === 'round slash');
const atButton = (p) => p.screen.find((e) => e.tag === 'button' && e.className === 'round mention');
// Typing `text` into the composer, as the field's input event says it.
const typeIn = async (p, text) => {
  p.type(text);
  for (const fn of p.field().listeners.input) fn({ target: p.field() });
  await p.settle();
};
// A list of commands as shown: each row's name and description.
const rowsOf = (el) => {
  const list = el?.find((e) => e.tag === 'ul');
  return list ? list.children.map((li) => {
    const b = li.find((e) => e.tag === 'button');
    return [b.find((e) => e.tag === 'b').textContent, b.find((e) => e.className === 'd')?.textContent ?? ''].join(' — ').replace(/ — $/, '');
  }) : null;
};
const errorsIn = (el) => { const found = []; el.find((e) => { if (e.className === 'err' && e.textContent) found.push(e.textContent); return false; }); return found; };
const menu = (p) => p.screen.find((e) => e.className === 'cmdmenu');
const commandsSheet = (p) => p.sheet('Commands');
const mentionSheet = (p) => p.sheet('Mention a file');
const entry = (el, name) => el.find((e) => e.tag === 'button' && e.className.startsWith('opt') && e.find((b) => b.tag === 'b')?.textContent === name);
const LISTED = ['fix-tests — Fix failing tests', 'skill:gentle-ai-sdd — Spec-driven development', 'gentle:review'];

test('the / button beside attach lists the session’s commands with their descriptions; a tap puts `/name ` in the composer and sends nothing', async () => {
  const p = await conversation({ commands: COMMANDS });
  const ctrls = p.screen.find((e) => e.className === 'ctrls');
  assert.deepEqual(ctrls.children.slice(0, 3).map((e) => e.className), ['round attach', 'round slash', 'round mention']);
  assert.equal(slashButton(p).attrs['aria-label'], 'Commands');
  assert.equal(p.ran.filter((type) => type === 'get_commands').length, 0, 'nothing is read until asked');
  await p.tap(slashButton(p));
  assert.equal(p.ran.filter((type) => type === 'get_commands').length, 1);
  assert.deepEqual(rowsOf(commandsSheet(p)), LISTED);
  await p.tap(entry(commandsSheet(p), 'fix-tests'));
  assert.equal(commandsSheet(p), null, 'the sheet closes');
  assert.equal(p.field().value, '/fix-tests ');
  assert.deepEqual(p.commands, [], 'nothing is sent');
  assert.ok(!p.ran.includes('prompt'));
  // The list is read once for the screen's life.
  await p.tap(slashButton(p));
  assert.deepEqual(rowsOf(commandsSheet(p)), LISTED);
  assert.equal(p.ran.filter((type) => type === 'get_commands').length, 1);
});

test('the sheet’s search narrows the list by name, and says when nothing matches; a pick replaces a command being typed and keeps the rest', async () => {
  const p = await conversation({ commands: COMMANDS });
  await p.tap(slashButton(p));
  const search = commandsSheet(p).find((e) => e.tag === 'input' && e.attrs.type === 'search');
  assert.equal(search.attrs['aria-label'], 'Search commands');
  search.value = 'GENTLE';
  for (const fn of search.listeners.input) fn({ target: search });
  await p.settle();
  assert.deepEqual(rowsOf(commandsSheet(p)), ['skill:gentle-ai-sdd — Spec-driven development', 'gentle:review']);
  search.value = 'nothing';
  for (const fn of search.listeners.input) fn({ target: search });
  await p.settle();
  assert.equal(rowsOf(commandsSheet(p)), null);
  assert.equal(commandsSheet(p).find((e) => e.className === 'hint').textContent, 'No command matches.');
  commandsSheet(p).find((e) => e.tag === 'button' && e.attrs['aria-label'] === 'Close').click();
  await p.settle();
  // Text already in the field follows the command.
  p.type('please, on the parser');
  await p.tap(slashButton(p));
  await p.tap(entry(commandsSheet(p), 'gentle:review'));
  assert.equal(p.field().value, '/gentle:review please, on the parser');
});

test('typing / first opens the same list over the composer, narrowed as you type; a tap fills `/name ` and the list goes', async () => {
  const p = await conversation({ commands: COMMANDS });
  assert.equal(menu(p).hidden, true);
  await typeIn(p, '/');
  assert.equal(menu(p).hidden, false);
  assert.equal(p.ran.filter((type) => type === 'get_commands').length, 1);
  assert.deepEqual(rowsOf(menu(p)), LISTED);
  await typeIn(p, '/gen');
  assert.deepEqual(rowsOf(menu(p)), ['skill:gentle-ai-sdd — Spec-driven development', 'gentle:review']);
  await typeIn(p, '/gentle:');
  assert.deepEqual(rowsOf(menu(p)), ['gentle:review']);
  await p.tap(entry(menu(p), 'gentle:review'));
  assert.equal(p.field().value, '/gentle:review ');
  assert.equal(menu(p).hidden, true, 'a command with its space is no longer being typed');
  // Nothing matches, a / later in the text, or none at all: no list.
  await typeIn(p, '/zzz');
  assert.equal(menu(p).hidden, true);
  await typeIn(p, 'see /fix');
  assert.equal(menu(p).hidden, true);
  await typeIn(p, '');
  assert.equal(menu(p).hidden, true);
  assert.equal(p.ran.filter((type) => type === 'get_commands').length, 1, 'read once for the screen');
  assert.deepEqual(p.commands, []);
});

test('a command list that can’t be read says why, in the sheet and over the composer, and the composer stays usable; the next look asks again', async () => {
  let answer = new Error('could not reach pc: timed out');
  const p = await conversation({ commands: () => answer });
  await p.tap(slashButton(p));
  assert.deepEqual(errorsIn(commandsSheet(p)), ['Couldn’t read the commands: could not reach pc: timed out']);
  commandsSheet(p).find((e) => e.tag === 'button' && e.attrs['aria-label'] === 'Close').click();
  answer = 'Unknown command: get_commands';
  await typeIn(p, '/');
  assert.equal(menu(p).hidden, false);
  assert.deepEqual(errorsIn(menu(p)), ['Couldn’t read the commands: Unknown command: get_commands']);
  assert.ok(!p.field().disabled);
  assert.equal(p.seen().send, 'open');
  await typeIn(p, '/compact now');
  assert.equal(menu(p).hidden, true);
  await p.send();
  assert.deepEqual(p.commands.map((cmd) => cmd.command.message), ['/compact now'], 'the text is sent as typed');
  p.commands[0].accept();
  await p.settle();
  answer = COMMANDS;
  await p.tap(slashButton(p));
  assert.deepEqual(rowsOf(commandsSheet(p)), LISTED);
  assert.equal(p.ran.filter((type) => type === 'get_commands').length, 3);
});

test('the @ button browses the session’s folder; into a folder and Up again; a file tapped puts `@path` from the session’s folder at the cursor', async () => {
  const p = await conversation({ browse: folders });
  assert.equal(atButton(p).attrs['aria-label'], 'Mention a file');
  p.type('fix  now');
  Object.assign(p.field(), { selectionStart: 4, selectionEnd: 4 });
  await p.tap(atButton(p));
  assert.deepEqual(p.gets, ['api/browse?machine=m&path=%2Fw']);
  const sheet = mentionSheet(p);
  assert.equal(sheet.find((e) => e.className === 'where-row').find((e) => e.className === 'path').textContent, 'w');
  assert.deepEqual(sheet.find((e) => e.tag === 'ul').children.map((li) => li.find((e) => e.tag === 'b').textContent), ['src', 'README.md']);
  await p.tap(entry(sheet, 'src'));
  assert.equal(p.gets.at(-1), 'api/browse?machine=m&path=%2Fw%2Fsrc');
  await p.tap(entry(mentionSheet(p), 'ui'));
  assert.equal(mentionSheet(p).find((e) => e.className === 'where-row').find((e) => e.className === 'path').textContent, 'w/src/ui');
  await p.tap(mentionSheet(p).find((e) => e.attrs['data-key'] === 'mention-up'));
  assert.equal(p.gets.at(-1), 'api/browse?machine=m&path=%2Fw%2Fsrc');
  await p.tap(entry(mentionSheet(p), 'main.rs'));
  assert.equal(mentionSheet(p), null, 'the sheet closes');
  assert.equal(p.field().value, 'fix @src/main.rs now');
  assert.deepEqual(p.commands, [], 'nothing is sent');
});

test('a mention opens a word and leaves a space after it at the end of the text; a name with spaces goes as it is', async () => {
  const p = await conversation({ browse: folders });
  await p.tap(atButton(p));
  await p.tap(entry(mentionSheet(p), 'README.md'));
  assert.equal(p.field().value, '@README.md ', 'into an empty field');
  p.type('look at');
  Object.assign(p.field(), { selectionStart: 7, selectionEnd: 7 });
  await p.tap(atButton(p));
  await p.tap(entry(mentionSheet(p), 'src'));
  await p.tap(entry(mentionSheet(p), 'ui'));
  await p.tap(entry(mentionSheet(p), 'button tile.rs'));
  assert.equal(p.field().value, 'look at @src/ui/button tile.rs ');
});

test('a folder the @ browser can’t read says why and keeps what was shown', async () => {
  const p = await conversation({ browse: (path) => (path === '/w/src' ? new Error('could not reach pc: timed out') : folders(path)) });
  await p.tap(atButton(p));
  await p.tap(entry(mentionSheet(p), 'src'));
  assert.deepEqual(errorsIn(mentionSheet(p)), ['could not reach pc: timed out']);
  assert.deepEqual(mentionSheet(p).find((e) => e.tag === 'ul').children.map((li) => li.find((e) => e.tag === 'b').textContent), ['src', 'README.md']);
  assert.equal(p.field().value, '');
});

test('on a 390 px portrait phone the composer row keeps the model, effort and context in sight: the output tokens go whole, the model’s name yields', async () => {
  const p = await conversation();
  // Model, effort and context are one group, first in the chips; what
  // follows (the output tokens, then the extension's chips) comes after it.
  const cbar = p.screen.find((e) => e.className === 'cbar');
  const prim = cbar.children[0];
  assert.equal(prim.className, 'cprim');
  assert.deepEqual(prim.children.map((e) => String(e.attrs['aria-label']).split(':')[0]), ['Model', 'Effort', 'Context used']);
  // The row's room at 390 px wide, from the stylesheet's own sizes (rem 16):
  // the panel's and the composer's margins and borders, the composer's
  // padding less the row's own outset, and attach, /, @ and Send side by side
  // (no gap between them).
  const { readFileSync } = await import('node:fs');
  const css = readFileSync(new URL('../app.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const rem = (name) => Number(new RegExp(`${name}: ([\\d.]+)rem`).exec(css)[1]) * 16;
  const [gutter, inset] = [rem('--gutter'), rem('--inset')];
  assert.match(css, /\.ctrls \{ display: flex; align-items: center; gap: 0;/);
  const chips = 390 - 2 * gutter - 2 - 2 * gutter - 2 - 2 * inset + 2 * gutter - 4 * 44;
  assert.equal(chips, 174);
  // Under 25rem the output tokens are hidden whole, under 15rem the model's
  // chevron goes; the group is the row's width at most and only the model
  // shrinks in it, to no less than a 44 px target.
  assert.match(css, /\.cbar \{[^}]*container-type: inline-size/);
  assert.match(css, /@container \(max-width: 25rem\) \{\s*\.cbar \.usage \{ display: none \}\s*\}/);
  assert.match(css, /@container \(max-width: 15rem\) \{\s*\.chip-btn\.model > svg \{ display: none \}\s*\}/);
  assert.ok(chips < 15 * 16);
  assert.match(css, /\.cprim \{ flex: none; max-width: 100%;/);
  assert.match(css, /\.chip-btn\.model \{ flex: 0 1 auto; min-width: 44px; overflow: hidden;/);
  assert.match(css, /\.chip-btn \{ flex: none;/);
});

// P31: on a computer (a mouse or a trackpad), Enter sends and Shift+Enter
// writes a new line, as in the desktop app; on a phone Enter writes a new
// line. Ctrl or Cmd+Enter sends on both, and the Enter that ends an IME
// composition never sends.
const prompts = (p) => p.commands.filter((x) => x.command.type === 'prompt').map((x) => x.command.message);

// Each key that must not send is pressed while a send could go (nothing on
// its way), the one that sends last: one prompt on its way holds the next.
test('on a computer Enter sends and Shift+Enter writes a new line; Ctrl or Cmd+Enter sends too, and an IME composition’s Enter never does', async () => {
  const p = await conversation({ pointer: 'fine' });
  // Shift+Enter, Alt+Enter: a new line, as the field writes it.
  p.type('first');
  assert.equal(await p.press('Enter', { shiftKey: true }), false);
  assert.equal(await p.press('Enter', { altKey: true }), false);
  // The Enter that picks an IME candidate is the composition's, not a send.
  assert.equal(await p.press('Enter', { isComposing: true }), false);
  assert.equal(await p.press('Enter', { keyCode: 229 }), false);
  assert.equal(await p.press('Enter', { ctrlKey: true, isComposing: true }), false);
  assert.deepEqual(prompts(p), []);
  assert.equal(p.field().value, 'first');
  assert.equal(await p.press('Enter'), true, 'the Enter is not written in the field');
  assert.deepEqual(prompts(p), ['first']);
  assert.equal(p.field().value, '');
  for (const mods of [{ ctrlKey: true }, { metaKey: true }]) {
    const q = await conversation({ pointer: 'fine' });
    q.type('with a modifier');
    assert.equal(await q.press('Enter', mods), true);
    assert.deepEqual(prompts(q), ['with a modifier'], JSON.stringify(mods));
  }
});

test('on a phone Enter writes a new line and only Ctrl or Cmd+Enter sends, never while an IME composes', async () => {
  for (const mods of [{ ctrlKey: true }, { metaKey: true }]) {
    const p = await conversation();
    p.type('a thought');
    assert.equal(await p.press('Enter'), false, 'the field writes the new line');
    assert.equal(await p.press('Enter', { shiftKey: true }), false);
    assert.equal(await p.press('Enter', { ...mods, isComposing: true }), false);
    assert.equal(await p.press('Enter', { ...mods, keyCode: 229 }), false);
    assert.deepEqual(prompts(p), []);
    assert.equal(p.field().value, 'a thought');
    assert.equal(await p.press('Enter', mods), true);
    assert.deepEqual(prompts(p), ['a thought'], JSON.stringify(mods));
  }
});

test('on a computer the composer has the focus once a conversation opens; on a phone nothing takes it, so the keyboard stays down', async () => {
  const pc = page({ model: MODELS.mythos, binding: INHERITED, pointer: 'fine' });
  assert.ok(pc.document.activeElement === pc.field(), 'the composer has the focus');
  const phone = page({ model: MODELS.mythos, binding: INHERITED });
  assert.ok(phone.document.activeElement === null, 'nothing has the focus');
});
