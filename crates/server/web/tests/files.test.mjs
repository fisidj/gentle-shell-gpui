// The Files tool of the tool drawer: the session's folder listed through the
// host server's `GET api/browse` and a text file of it read through
// `GET api/file`, driven through the same fake page and host as the other
// screens (harness.mjs): `node --test crates/server/web/tests/*.mjs`.
import test from 'node:test';
import assert from 'node:assert/strict';
import { page, MODELS, ServerRefusal, FakeElement } from './harness.mjs';

const INHERITED = { kind: 'inherited', profile: null, origin: null };

// The server's `folder` for each folder of the session (`/w`), and its
// `file` for each file, as the relay carries them.
const FOLDERS = {
  '/w': [
    { name: 'README.md', dir: false },
    { name: 'src', dir: true, repo: false },
    { name: '.git', dir: true },
    { name: '.env', dir: false },
    { name: 'Docs', dir: true },
  ],
  '/w/src': [{ name: 'main.rs', dir: false }, { name: 'lib.rs', dir: false }],
  '/w/Docs': [],
};
const folders = (path) => (path in FOLDERS ? { type: 'folder', id: 'web-browse-1', path, entries: FOLDERS[path] } : { error: `${path}: not found` });
const MAIN = { type: 'file', id: 'web-file-1', path: '/w/src/main.rs', size: 2048, text: 'fn main() {\n    println!("<b>hi</b>");\n}\n', truncated: false };
const BIG = { type: 'file', id: 'web-file-2', path: '/w/README.md', size: 300000, text: '# Read me\n', truncated: true };
const files = (path) => ({ 'src/main.rs': MAIN, 'README.md': BIG }[path] ?? { error: 'not a text file' });

async function conversation(host = {}) {
  const p = page({ model: MODELS.mythos, binding: INHERITED, ...host });
  p.snapshot({ state: { model: MODELS.opus }, messages: [{ role: 'user', content: 'The question of now' }] });
  await p.settle();
  return p;
}

const drawer = (p) => p.screen.find((e) => e.attrs.id === 'drawer-right');
const named = (el, text) => el.find((e) => (e.tag === 'button' || e.tag === 'a') && e.textContent === text);
const tools = (p) => drawer(p).find((e) => e.tag === 'nav').children.map((e) => e.textContent);
async function openFiles(p, title = 'Files') {
  await p.tap(p.screen.find((e) => e.tag === 'button' && e.attrs['aria-controls'] === 'drawer-right'));
  await p.tap(named(drawer(p), title));
}
// A row of the listing by its name.
const entry = (p, name) => drawer(p).find((e) => e.tag === 'button' && e.className.startsWith('opt') && e.find((b) => b.tag === 'b')?.textContent === name);
// What the panel shows: where it is (the folder listed, or the file open
// with its size), its rows (a folder's name ends in `/`, a row that waits is
// marked), the file's text, the notes and the errors.
const shown = (p) => {
  const panel = drawer(p);
  const list = panel.find((e) => e.tag === 'ul' && e.className === 'opts');
  const text = panel.find((e) => e.tag === 'pre');
  const up = panel.find((e) => e.attrs['data-key'] === 'files-up');
  const back = panel.find((e) => e.attrs['data-key'] === 'files-back');
  return {
    where: panel.find((e) => e.className === 'where-row')?.find((e) => e.className === 'path')?.textContent ?? null,
    size: panel.find((e) => e.className === 'where-row')?.find((e) => e.className === 'meta')?.textContent ?? null,
    up: up ? ('disabled' in up.attrs ? 'Up (blocked)' : 'Up') : null,
    back: back?.textContent ?? null,
    list: list?.attrs['aria-label'] ?? null,
    rows: list ? list.children.map((li) => {
      const b = li.find((e) => e.tag === 'button');
      return `${b.find((e) => e.tag === 'b').textContent}${b.attrs['data-key'].startsWith('files-d-') ? '/' : ''}${'disabled' in b.attrs ? ' (waits)' : ''}`;
    }) : null,
    text: text ? { label: text.attrs['aria-label'], text: text.textContent, elements: text.children.filter((c) => c instanceof FakeElement).length } : null,
    hint: panel.find((e) => e.className === 'hint')?.textContent ?? null,
    note: panel.find((e) => e.className === 'note')?.textContent ?? null,
    retry: panel.find((e) => e.tag === 'button' && e.attrs['data-key'] === 'files-retry')?.textContent ?? null,
    errors: p.errors(),
  };
};
const BROWSED = (path) => `api/browse?machine=m&path=${encodeURIComponent(path)}`;
const READ = (path) => `api/file?machine=m&session=s&path=${encodeURIComponent(path)}`;
const LISTING = {
  where: 'w', size: null, up: 'Up (blocked)', back: null, list: 'Files in w',
  rows: ['Docs/', 'src/', '.env', 'README.md'], text: null, hint: null, note: null, retry: null, errors: [],
};

test('the Files tool sits after Changes and lists the session’s folder: folders first, then files, .git left out, Up no further than the folder', async () => {
  const p = await conversation({ browse: folders, file: files });
  await p.tap(p.screen.find((e) => e.tag === 'button' && e.attrs['aria-controls'] === 'drawer-right'));
  assert.deepEqual(tools(p), ['Changes', 'Files', 'Git', 'Subagents', 'Background processes', 'Plan', 'Session', 'History', 'Stats', 'Profiles', 'Settings']);
  assert.deepEqual(p.gets, [], 'nothing is read until the tool opens');
  await p.tap(named(drawer(p), 'Files'));
  assert.equal(drawer(p).attrs['aria-label'], 'Files');
  assert.deepEqual(p.gets, [BROWSED('/w')]);
  assert.deepEqual(shown(p), LISTING);
});

test('a folder tapped is listed, a file tapped is read by its path in the folder and shown as text with its size, Back returns to the listing as it was, Up to the folder above', async () => {
  const p = await conversation({ browse: folders, file: files });
  await openFiles(p);
  await p.tap(entry(p, 'src'));
  assert.deepEqual(p.gets, [BROWSED('/w'), BROWSED('/w/src')]);
  assert.deepEqual(shown(p), { ...LISTING, where: 'w/src', up: 'Up', list: 'Files in src', rows: ['lib.rs', 'main.rs'] });
  await p.tap(entry(p, 'main.rs'));
  assert.deepEqual(p.gets, [BROWSED('/w'), BROWSED('/w/src'), READ('src/main.rs')]);
  assert.deepEqual(shown(p), {
    where: 'src/main.rs', size: '2.0 KB', up: null, back: 'Back to src', list: null, rows: null,
    // The file's text as it came, markup included, as one text node.
    text: { label: 'Contents of main.rs', text: MAIN.text, elements: 0 },
    hint: null, note: null, retry: null, errors: [],
  });
  await p.tap(drawer(p).find((e) => e.attrs['data-key'] === 'files-back'));
  assert.deepEqual(shown(p), { ...LISTING, where: 'w/src', up: 'Up', list: 'Files in src', rows: ['lib.rs', 'main.rs'] });
  assert.equal(p.gets.length, 3, 'Back reads nothing');
  await p.tap(drawer(p).find((e) => e.attrs['data-key'] === 'files-up'));
  assert.deepEqual(p.gets.at(-1), BROWSED('/w'));
  assert.deepEqual(shown(p), LISTING);
});

test('a file cut at the server’s limit says only its beginning is shown, with the whole file’s size; an empty folder says so', async () => {
  const p = await conversation({ browse: folders, file: files });
  await openFiles(p);
  await p.tap(entry(p, 'README.md'));
  assert.deepEqual(p.gets.at(-1), READ('README.md'));
  const big = shown(p);
  assert.equal(big.where, 'README.md');
  assert.equal(big.size, '293.0 KB');
  assert.equal(big.back, 'Back to w');
  assert.deepEqual(big.text, { label: 'Contents of README.md', text: '# Read me\n', elements: 0 });
  assert.equal(big.note, 'Only the beginning is shown; the whole file is 293.0 KB.');
  await p.tap(drawer(p).find((e) => e.attrs['data-key'] === 'files-back'));
  await p.tap(entry(p, 'Docs'));
  assert.deepEqual(shown(p), { ...LISTING, where: 'w/Docs', up: 'Up', list: null, rows: null, hint: 'This folder is empty.' });
});

test('a read that fails says why and keeps what was shown: a file the server refuses, a folder it can’t reach, the host gone; the next read clears the error', async () => {
  let main = { error: 'not a text file' };
  let src = new Error('could not reach pc: timed out');
  const p = await conversation({
    browse: (path) => {
      if (path !== '/w/src') return folders(path);
      if (src instanceof TypeError) throw src;
      return src;
    },
    file: (path) => (path === 'src/main.rs' ? main : files(path)),
  });
  await openFiles(p);
  await p.tap(entry(p, '.env'));
  assert.deepEqual(shown(p), { ...LISTING, errors: ['not a text file'] });
  await p.tap(entry(p, 'src'));
  assert.deepEqual(shown(p), { ...LISTING, errors: ['could not reach pc: timed out'] });
  src = new TypeError('offline');
  await p.tap(entry(p, 'src'));
  assert.equal(shown(p).errors.length, 1);
  assert.match(shown(p).errors[0], /^Couldn't reach the host\. /);
  assert.deepEqual({ ...shown(p), errors: [] }, LISTING);
  src = folders('/w/src');
  await p.tap(entry(p, 'src'));
  assert.deepEqual(shown(p), { ...LISTING, where: 'w/src', up: 'Up', list: 'Files in src', rows: ['lib.rs', 'main.rs'] });
  await p.tap(entry(p, 'main.rs'));
  assert.deepEqual(shown(p), { ...LISTING, where: 'w/src', up: 'Up', list: 'Files in src', rows: ['lib.rs', 'main.rs'], errors: ['not a text file'] });
  // The host's own refusal, and an answer that is no file, the same way.
  main = new ServerRefusal(404, 'there is no machine "m"');
  await p.tap(entry(p, 'main.rs'));
  assert.deepEqual(shown(p).errors, ['there is no machine "m"']);
  main = { type: 'file', path: '/w/src/main.rs' };
  await p.tap(entry(p, 'main.rs'));
  assert.deepEqual(shown(p).errors, ['Couldn’t read the file.']);
  assert.deepEqual(shown(p).rows, ['lib.rs', 'main.rs']);
  assert.deepEqual(p.gets, [
    BROWSED('/w'), READ('.env'), BROWSED('/w/src'), BROWSED('/w/src'), BROWSED('/w/src'),
    READ('src/main.rs'), READ('src/main.rs'), READ('src/main.rs'),
  ]);
});

test('while a read is on its way the rows and Up wait, so a second tap asks nothing more', async () => {
  let answer;
  const p = await conversation({ browse: folders, file: (path) => (path === 'README.md' ? new Promise((resolve) => { answer = resolve; }) : files(path)) });
  await openFiles(p);
  await p.tap(entry(p, 'README.md'));
  assert.deepEqual(shown(p).rows, ['Docs/ (waits)', 'src/ (waits)', '.env (waits)', 'README.md (waits)']);
  await p.tap(entry(p, 'src'));
  await p.tap(entry(p, 'README.md'));
  assert.deepEqual(p.gets, [BROWSED('/w'), READ('README.md')]);
  answer(BIG);
  await p.settle();
  assert.equal(shown(p).where, 'README.md');
  await p.tap(drawer(p).find((e) => e.attrs['data-key'] === 'files-back'));
  assert.deepEqual(shown(p), LISTING);
});

test('the folder that can’t be listed at first says why with Try again, which reads it again; a folder that is not known yet asks nothing', async () => {
  let first = new ServerRefusal(502, 'pc did not answer');
  const p = await conversation({ browse: (path) => first ?? folders(path) });
  await openFiles(p);
  assert.deepEqual(shown(p), { where: 'w', size: null, up: 'Up (blocked)', back: null, list: null, rows: null, text: null, hint: null, note: null, retry: 'Try again', errors: ['pc did not answer'] });
  first = null;
  await p.tap(drawer(p).find((e) => e.attrs['data-key'] === 'files-retry'));
  assert.deepEqual(shown(p), LISTING);
  assert.deepEqual(p.gets, [BROWSED('/w'), BROWSED('/w')]);
  // An answer that is no folder.
  const odd = await conversation({ browse: { type: 'folder', path: '/w' } });
  await openFiles(odd);
  assert.deepEqual(shown(odd).errors, ['Couldn’t read the folder.']);
  // A session whose folder the phone hasn't heard of yet.
  const unknown = await conversation({ browse: folders });
  unknown.state.machines[0].sessions[0].cwd = undefined;
  await openFiles(unknown);
  assert.deepEqual(unknown.gets, []);
  assert.deepEqual(shown(unknown).errors, ['This session’s folder isn’t known yet.']);
});

test('on a Windows folder the folders are browsed with its own separator and a file is still read by its path in the folder with /', async () => {
  const p = await conversation({
    browse: (path) => ({ 'C:\\w': { type: 'folder', path: 'C:/w', entries: [{ name: 'src', dir: true }] }, 'C:\\w\\src': { type: 'folder', path: 'C:/w/src', entries: [{ name: 'main.rs', dir: false }] } }[path] ?? { error: `${path}: not found` }),
    file: (path) => (path === 'src/main.rs' ? MAIN : { error: 'outside the session’s folder' }),
  });
  p.state.machines[0].sessions[0].cwd = 'C:\\w';
  await openFiles(p);
  await p.tap(entry(p, 'src'));
  await p.tap(entry(p, 'main.rs'));
  assert.deepEqual(p.gets, [BROWSED('C:\\w'), BROWSED('C:\\w\\src'), READ('src/main.rs')]);
  assert.equal(shown(p).where, 'src/main.rs');
  assert.deepEqual(shown(p).errors, []);
});

test('in Spanish the Files tool, its listing, the file and its notes read in Spanish', async () => {
  const p = await conversation({ language: 'es', browse: folders, file: files });
  await p.tap(p.screen.find((e) => e.tag === 'button' && e.attrs['aria-controls'] === 'drawer-right'));
  assert.deepEqual(tools(p), ['Cambios', 'Archivos', 'Git', 'Subagentes', 'Procesos en segundo plano', 'Tareas', 'Sesión', 'Historial', 'Estadísticas', 'Perfiles', 'Configuración']);
  await p.tap(named(drawer(p), 'Archivos'));
  assert.equal(drawer(p).attrs['aria-label'], 'Archivos');
  assert.deepEqual(shown(p), { ...LISTING, up: 'Up (blocked)', list: 'Archivos en w' });
  assert.equal(drawer(p).find((e) => e.attrs['data-key'] === 'files-up').textContent, 'Subir');
  await p.tap(entry(p, 'README.md'));
  const big = shown(p);
  assert.equal(big.back, 'Volver a w');
  assert.equal(big.text.label, 'Contenido de README.md');
  assert.equal(big.note, 'Solo se muestra el principio; el archivo completo ocupa 293.0 KB.');
  await p.tap(drawer(p).find((e) => e.attrs['data-key'] === 'files-back'));
  await p.tap(entry(p, 'Docs'));
  assert.equal(shown(p).hint, 'Esta carpeta está vacía.');
});

// Everything the tool drawer holds, as markup: what a late read must leave
// as it is.
const outline = (el) => (el instanceof FakeElement
  ? `<${el.tag} ${el.className}${'disabled' in el.attrs ? ' disabled' : ''}>${el.children.map(outline).join('')}</${el.tag}>`
  : el.textContent);

test('a read that answers after the reader left the panel (Back to the list, another tool, the drawer closed) draws nothing and changes nothing', async () => {
  // Back to the list while a file is read, then another tool.
  let answer;
  const p = await conversation({ browse: folders, file: () => new Promise((resolve) => { answer = resolve; }) });
  await openFiles(p);
  await p.tap(entry(p, 'README.md'));
  await p.back();
  assert.equal(drawer(p).attrs['aria-label'], 'Tools');
  const list = outline(drawer(p));
  answer(BIG);
  await p.settle();
  assert.equal(outline(drawer(p)), list);
  await openFiles(p);
  await p.tap(entry(p, 'README.md'));
  await p.back();
  await p.tap(named(drawer(p), 'Changes'));
  const changes = outline(drawer(p));
  answer({ error: 'not a text file' });
  await p.settle();
  assert.equal(outline(drawer(p)), changes);
  assert.deepEqual(p.errors(), []);
  // The drawer closed while the folder is listed, or while it fails.
  for (const [how, late] of [['listed', folders('/w')], ['failed', new ServerRefusal(502, 'pc did not answer')]]) {
    let listed;
    const q = await conversation({ browse: () => new Promise((resolve) => { listed = resolve; }) });
    await openFiles(q);
    await q.tap(drawer(q).find((e) => e.tag === 'button' && e.attrs['aria-label'] === 'Close'));
    assert.equal(drawer(q).classList.contains('open'), false);
    const closed = outline(drawer(q));
    listed(late);
    await q.settle();
    assert.equal(outline(drawer(q)), closed, how);
    assert.deepEqual(q.errors(), []);
  }
});
