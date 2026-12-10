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
  const p = page({ model: MODELS.mythos, binding: INHERITED, rich: true, ...host });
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
// marked), the file's text, or its formatted view and the switch between
// them (the one pressed marked), the notes and the errors.
const shown = (p) => {
  const panel = drawer(p);
  const list = panel.find((e) => e.tag === 'ul' && e.className === 'opts');
  const detail = panel.find((e) => e.className === 'tool-detail');
  const text = detail?.children.find((e) => e.tag === 'pre');
  const formatted = detail?.children.find((e) => e.className === 'md');
  const views = panel.find((e) => e.attrs.role === 'group');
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
    views: views ? [views.attrs['aria-label'], ...views.children.map((b) => `${b.textContent}${b.attrs['aria-pressed'] === 'true' ? ' (on)' : ''}`)] : null,
    formatted: formatted ? { role: formatted.attrs.role, label: formatted.attrs['aria-label'], text: formatted.textContent } : null,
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
  rows: ['Docs/', 'src/', '.env', 'README.md'], text: null, views: null, formatted: null, hint: null, note: null, retry: null, errors: [],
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
    text: { label: 'Contents of main.rs', text: MAIN.text, elements: 0 }, views: null, formatted: null,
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
  assert.deepEqual(big.formatted, { role: 'region', label: 'Contents of README.md', text: 'Read me' });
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
  assert.deepEqual(shown(p), { where: 'w', size: null, up: 'Up (blocked)', back: null, list: null, rows: null, text: null, views: null, formatted: null, hint: null, note: null, retry: 'Try again', errors: ['pc did not answer'] });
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
  assert.equal(big.formatted.label, 'Contenido de README.md');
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

// A project's Markdown files: one that uses what the transcript formats,
// with front matter, links of each kind, images and raw HTML; one of each
// other extension; one cut in a table and one in a code fence; and a file
// that is no Markdown.
const GUIDE = [
  '---',
  'title: Guide',
  'tags: [a, b]',
  '---',
  '# Guide',
  '',
  'Some **bold**, `code`, the [manual](https://example.com/manual), [the setup](./setup.md) and [usage](#usage).',
  '',
  '- one',
  '  - nested',
  '- [x] done',
  '- [ ] open',
  '',
  '| Name | Size |',
  '|---|--:|',
  '| a | 1 |',
  '',
  '> a quote',
  '',
  '```sh',
  'echo "<b>hi</b>"',
  '```',
  '',
  '![The architecture](docs/arch.png) and ![](images/logo.png), [![CI](https://img.shields.io/ci.svg)](https://example.com/ci)',
  '',
  '<script>alert(1)</script>',
  '<img src="x.png" onerror="alert(1)">',
].join('\n');
const MARKDOWN = {
  'guide.md': { type: 'file', path: '/w/guide.md', size: GUIDE.length, text: GUIDE, truncated: false },
  'NOTES.MARKDOWN': { type: 'file', path: '/w/NOTES.MARKDOWN', size: 9, text: '## Notes\n', truncated: false },
  'page.mdx': { type: 'file', path: '/w/page.mdx', size: 22, text: 'import X from "./x"\n\n# Page\n', truncated: false },
  'cut-table.md': { type: 'file', path: '/w/cut-table.md', size: 300000, text: '# Sizes\n\n| Name | Size |\n|---|---|\n| a | 1 |\n| b', truncated: true },
  'cut-fence.md': { type: 'file', path: '/w/cut-fence.md', size: 300000, text: 'Run:\n\n```sh\ncargo build\ncargo te', truncated: true },
  'main.rs': MAIN,
};
const markdownFolder = (path) => (path === '/w' ? { type: 'folder', path, entries: Object.keys(MARKDOWN).map((name) => ({ name, dir: false })) } : { error: `${path}: not found` });
const markdownFile = (path) => MARKDOWN[path] ?? { error: 'not a text file' };
// The formatted view, every element in it, and a tap on the switch's side.
const formattedView = (p) => drawer(p).find((e) => e.className === 'md');
const everything = (el) => el.children.filter((c) => c instanceof FakeElement).flatMap((c) => [c, ...everything(c)]);
const view = (p, key) => p.tap(drawer(p).find((e) => e.attrs['data-key'] === `files-${key}`));

test('a Markdown file opens formatted as the agent’s messages are, with Formatted and Text in its head; Text shows the file as it came and Formatted again reads nothing', async () => {
  const p = await conversation({ browse: markdownFolder, file: markdownFile });
  await openFiles(p);
  await p.tap(entry(p, 'guide.md'));
  assert.deepEqual(p.gets, [BROWSED('/w'), READ('guide.md')]);
  const formatted = shown(p);
  assert.deepEqual({ ...formatted, formatted: null }, {
    where: 'guide.md', size: `${GUIDE.length} B`, up: null, back: 'Back to w', list: null, rows: null,
    text: null, views: ['Show as', 'Formatted (on)', 'Text'], formatted: null, hint: null, note: null, retry: null, errors: [],
  });
  assert.equal(formatted.formatted.role, 'region');
  assert.equal(formatted.formatted.label, 'Contents of guide.md');
  // The front matter as YAML code, then the blocks as the transcript draws
  // them: no rule and paragraph for the front matter.
  const md = formattedView(p);
  assert.deepEqual(md.children.map((e) => `${e.tag}.${e.className}`), [
    'div.code', 'h3.md-h', 'p.', 'ul.md-list', 'div.tbl', 'blockquote.', 'div.code', 'p.', 'p.',
  ]);
  const [front, , words, list, table, quote, code] = md.children;
  assert.equal(front.find((e) => e.className === 'lang').textContent, 'yaml');
  assert.equal(front.find((e) => e.tag === 'code').textContent, 'title: Guide\ntags: [a, b]');
  assert.equal(md.children[1].textContent, 'Guide');
  assert.deepEqual(list.children.map((li) => li.className), ['', 'task done', 'task']);
  assert.deepEqual(everything(table).filter((e) => e.tag === 'td' || e.tag === 'th').map((e) => e.textContent), ['Name', 'Size', 'a', '1']);
  assert.equal(quote.textContent, 'a quote');
  assert.equal(code.find((e) => e.tag === 'code').textContent, 'echo "<b>hi</b>"');
  // A link on the web opens elsewhere as a box with its copy button; a link
  // into the project, or within the file, is its text and nothing more.
  assert.equal(words.textContent, 'Some bold, code, the manual, the setup and usage.');
  const links = everything(md).filter((e) => e.tag === 'a');
  assert.deepEqual(links.map((a) => [a.attrs.href, a.attrs.target, a.attrs.rel, a.textContent, a.parent.className, a.parent.find((e) => e.tag === 'button').attrs['aria-label']]), [
    ['https://example.com/manual', '_blank', 'noopener noreferrer', 'manual', 'link', 'Copy link'],
    ['https://example.com/ci', '_blank', 'noopener noreferrer', 'CI', 'link', 'Copy link'],
  ]);
  // Images are never fetched: their alt text, or one that has none named by
  // its file (a badge in a link, the link's text). Raw HTML is text.
  assert.equal(md.children[7].textContent, 'The architecture and Image: logo.png, CI');
  assert.equal(md.children[8].textContent, '<script>alert(1)</script><img src="x.png" onerror="alert(1)">');
  assert.deepEqual(everything(md).filter((e) => ['img', 'script', 'b', 'iframe'].includes(e.tag)), []);
  // Text: the file as it came, as one text node; Formatted again.
  await view(p, 'text');
  assert.deepEqual(shown(p), {
    ...formatted, views: ['Show as', 'Formatted', 'Text (on)'], formatted: null,
    text: { label: 'Contents of guide.md', text: GUIDE, elements: 0 },
  });
  await view(p, 'formatted');
  assert.deepEqual(shown(p), formatted);
  assert.deepEqual(p.gets, [BROWSED('/w'), READ('guide.md')], 'switching reads nothing');
});

test('the choice holds while the panel is open and applies to the next Markdown file (.md, .markdown, .mdx, any case); a file that is no Markdown shows as text without it; the panel opened again starts formatted', async () => {
  const p = await conversation({ browse: markdownFolder, file: markdownFile });
  await openFiles(p);
  const read = async (name) => {
    await p.tap(drawer(p).find((e) => e.attrs['data-key'] === 'files-back'));
    await p.tap(entry(p, name));
  };
  await p.tap(entry(p, 'guide.md'));
  await view(p, 'text');
  await read('page.mdx');
  assert.deepEqual([shown(p).views, shown(p).text?.text, shown(p).formatted], [['Show as', 'Formatted', 'Text (on)'], MARKDOWN['page.mdx'].text, null]);
  await view(p, 'formatted');
  // An .mdx file as plain Markdown: its import line is text.
  assert.equal(shown(p).formatted.text, 'import X from "./x"Page');
  await read('main.rs');
  assert.deepEqual([shown(p).views, shown(p).text, shown(p).formatted], [null, { label: 'Contents of main.rs', text: MAIN.text, elements: 0 }, null]);
  await read('NOTES.MARKDOWN');
  assert.deepEqual([shown(p).views, shown(p).formatted?.text, shown(p).text], [['Show as', 'Formatted (on)', 'Text'], 'Notes', null]);
  await view(p, 'text');
  await p.back();
  await p.back();
  await openFiles(p);
  await p.tap(entry(p, 'guide.md'));
  assert.deepEqual(shown(p).views, ['Show as', 'Formatted (on)', 'Text']);
});

test('a Markdown file the server cut says so in both views, and its formatted view keeps what came: a table cut in a row, a code block cut in its fence', async () => {
  const p = await conversation({ browse: markdownFolder, file: markdownFile });
  await openFiles(p);
  const NOTE = 'Only the beginning is shown; the whole file is 293.0 KB.';
  await p.tap(entry(p, 'cut-table.md'));
  const md = formattedView(p);
  assert.deepEqual(md.children.map((e) => `${e.tag}.${e.className}`), ['h3.md-h', 'div.tbl']);
  assert.deepEqual(everything(md).filter((e) => e.tag === 'tr').map((tr) => tr.children.map((c) => c.textContent)), [['Name', 'Size'], ['a', '1'], ['b', '']]);
  assert.equal(shown(p).note, NOTE);
  await view(p, 'text');
  assert.deepEqual([shown(p).text.text, shown(p).note], [MARKDOWN['cut-table.md'].text, NOTE]);
  await view(p, 'formatted');
  await p.tap(drawer(p).find((e) => e.attrs['data-key'] === 'files-back'));
  await p.tap(entry(p, 'cut-fence.md'));
  const cut = formattedView(p);
  assert.deepEqual(cut.children.map((e) => `${e.tag}.${e.className}`), ['p.', 'div.code']);
  assert.equal(cut.children[1].find((e) => e.tag === 'code').textContent, 'cargo build\ncargo te');
  assert.equal(shown(p).note, NOTE);
  await view(p, 'text');
  assert.deepEqual([shown(p).text.text, shown(p).note], [MARKDOWN['cut-fence.md'].text, NOTE]);
  assert.deepEqual(p.errors(), []);
});

test('in Spanish the switch reads Con formato and Texto, and an image without alt text names its file in Spanish', async () => {
  const p = await conversation({ language: 'es', browse: markdownFolder, file: markdownFile });
  await openFiles(p, 'Archivos');
  await p.tap(entry(p, 'guide.md'));
  assert.deepEqual(shown(p).views, ['Mostrar como', 'Con formato (on)', 'Texto']);
  assert.equal(formattedView(p).children[7].textContent, 'The architecture and Imagen: logo.png, CI');
  await view(p, 'text');
  assert.deepEqual(shown(p).views, ['Mostrar como', 'Con formato', 'Texto (on)']);
});
