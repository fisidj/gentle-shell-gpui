// The open-a-session screen (Machines), driven through the same fake page as
// conversation.test.mjs (harness.mjs), with a fake host that lists a machine's folders and
// opens sessions: `node --test crates/server/web/tests/*.mjs`.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { page } from './harness.mjs';

// A Windows machine: each folder and the folders inside it. Its home is
// C:/Users/x, and it has a second drive, D:.
const WINDOWS = {
  'C:/': ['Users'],
  'C:/Users': ['x'],
  'C:/Users/x': ['docs', 'proj'],
  'C:/Users/x/docs': [],
  'C:/Users/x/proj': [],
  'D:/': ['work'],
  'D:/work': [],
};
const KEY = 'gentle-shell.folders:m';

// The phone's storage, as `localStorage` reads it, kept in `items`.
function memory(items = {}) {
  return {
    items,
    getItem: (key) => (key in items ? items[key] : null),
    setItem: (key, value) => { items[key] = String(value); },
    removeItem: (key) => { delete items[key]; },
  };
}

// The Machines screen for machine `m` (named `pc`), whose server lists
// `tree`, starting at `home`, and names `roots` as its drives (none: an older
// server, or another system). `storage` is the page's `localStorage` (none:
// the page has none); `missing` are folders the machine no longer has. Its
// texts are in `language`, English unless set. `computer` is the host's
// Favourites (`api/favourites`): `{ machine, folders }`, changed by each
// star it takes, with `readFails` or `writeFails` the error it answers
// instead (409 and 500), and `refuses` the folders it refuses to star, each
// with `[status, error, reason]` (no reason: a server before it), or
// `'network'` for a star that never arrives; none: a host without them (404).
async function machines({ tree = WINDOWS, home = 'C:/Users/x', roots = ['C:/', 'D:/'], sessions = [], storage, missing = [], language, computer } = {}) {
  const p = page({ language });
  await p.settle();
  p.view.leave();
  p.state.machines = [{ id: 'm', name: 'pc', os: 'windows', host: true, status: 'connected', sessions }];
  if (storage !== undefined) Object.defineProperty(p.context, 'localStorage', { configurable: true, get: () => (storage instanceof Error ? (() => { throw storage; })() : storage) });
  const browsed = []; // each folder listed, as the server answered it
  const opened = []; // the body of each `api/open`
  const stars = []; // the body of each `POST api/favourites`
  const reply = (status, body) => ({ ok: status >= 200 && status < 300, status, statusText: '', json: async () => body });
  const base = p.context.fetch;
  p.context.fetch = async (url, init) => {
    if (url.startsWith('api/browse?')) {
      const query = new URLSearchParams(url.slice(url.indexOf('?') + 1));
      assert.equal(query.get('machine'), 'm');
      const path = query.get('path') || home;
      if (!(path in tree) || missing.includes(path)) return reply(200, { error: `${path}: The system cannot find the path specified. (os error 3)` });
      browsed.push(path);
      const answer = { type: 'folder', id: 'b', path, entries: tree[path].map((name) => ({ name, dir: true, repo: false })) };
      if (roots) answer.roots = roots;
      return reply(200, answer);
    }
    if (url === 'api/favourites' && computer) {
      if (init?.body === undefined) {
        if (computer.readFails) return reply(409, { error: computer.readFails });
        return reply(200, { machine: computer.machine, folders: [...computer.folders] });
      }
      const body = JSON.parse(init.body);
      stars.push(body);
      const refused = computer.refuses?.[body.folder];
      if (refused === 'network') throw new TypeError('Failed to fetch');
      if (refused) return reply(refused[0], refused[2] === undefined ? { error: refused[1] } : { error: refused[1], reason: refused[2] });
      if (computer.writeFails) return reply(500, { error: computer.writeFails });
      const has = computer.folders.some((f) => f.toLowerCase() === body.folder.toLowerCase());
      if (body.starred && !has) computer.folders.push(body.folder);
      if (!body.starred) computer.folders = computer.folders.filter((f) => f.toLowerCase() !== body.folder.toLowerCase());
      return reply(200, { machine: computer.machine, folders: [...computer.folders] });
    }
    if (url === 'api/open') {
      const body = JSON.parse(init.body);
      opened.push(body);
      if (missing.includes(body.cwd)) return reply(200, { error: `${body.cwd}: The system cannot find the path specified. (os error 3)` });
      return reply(200, { session: 'new' });
    }
    return base(url, init);
  };
  p.context.machinesScreen();
  await p.settle();
  return Object.assign(p, { browsed, opened, stars });
}

const isButton = (e) => e.tag === 'button';
// The folder area under the machines: everything a tap can browse or open.
const folderArea = (p) => p.screen.find((e) => e.className === 'scroll').children[1];
// What a button is, for finding it again on another page.
const identity = (b) => `${b.attrs['data-key'] || ''}|${b.attrs['aria-label'] || ''}|${b.textContent}`;
const buttons = (el) => {
  const found = [];
  el.find((e) => { if (isButton(e)) found.push(e); return false; });
  return found;
};
// The section headed `title`: its heading and what follows it.
const section = (p, title) => {
  const heading = p.screen.find((e) => e.tag === 'h2' && e.textContent === title);
  if (!heading) return null;
  return heading.parent.children[heading.parent.children.indexOf(heading) + 1];
};
// The folder rows of the section headed `title`, as `name · path`.
const rows = (p, title) => section(p, title)?.children.map((li) => {
  const go = li.children[0];
  return `${go.find((e) => e.tag === 'b').textContent} · ${go.find((e) => e.classList.contains('path')).textContent}`;
}) ?? null;
const rowOf = (p, title, path) => section(p, title).children.find((li) => li.children[0].find((e) => e.classList.contains('path')).textContent === path);
const star = (li) => li.children.find((e) => e.className === 'star');
// Where the browser stands, and the folders it lists.
const where = (p) => folderArea(p).find((e) => e.className === 'where-row').find((e) => e.classList.contains('path')).textContent;
const listed = (p) => {
  const list = folderArea(p).find((e) => e.attrs['data-list'] === 'browse');
  return list ? list.children.map((li) => li.children[0].find((e) => e.tag === 'b').textContent) : [];
};
const named = (el, text) => buttons(el).find((b) => b.textContent === text);
const up = (p) => buttons(folderArea(p)).find((b) => b.attrs['data-key'] === 'up');
const startButton = (p) => p.screen.find((e) => e.className === 'btn primary');
const errors = (p) => {
  const found = [];
  p.screen.find((e) => { if (e.classList.contains('err') && e.textContent) found.push(e.textContent); return false; });
  return found;
};

test('reproduction: on Windows every drive can be reached by taps from the picker, starting at the home folder', async () => {
  // Every state taps can reach (no star, nothing that opens a session),
  // breadth first: each replayed on a new page from the start.
  const reached = new Set();
  const seen = new Set();
  let frontier = [[]];
  for (let depth = 0; depth < 5 && frontier.length; depth++) {
    const next = [];
    for (const taps of frontier) {
      const p = await machines();
      for (const tap of taps) await p.tap(buttons(folderArea(p)).find((b) => identity(b) === tap));
      for (const path of p.browsed) reached.add(path);
      const shown = folderArea(p).textContent;
      if (p.opened.length || seen.has(shown)) continue;
      seen.add(shown);
      for (const b of buttons(folderArea(p))) {
        if (!('disabled' in b.attrs) && !('aria-pressed' in b.attrs)) next.push([...taps, identity(b)]);
      }
    }
    frontier = next;
  }
  assert.ok(reached.has('D:/'), `taps reach only ${[...reached].join(', ')}`);
});

test('the screen shows Projects, Favourites and This computer with their rows', async () => {
  const p = await machines({
    sessions: [
      { id: 'a', title: 'A', cwd: 'C:/Users/x/proj', state: 'idle', since: 3000 },
      { id: 'b', title: 'B', cwd: 'c:\\users\\x\\PROJ\\', state: 'idle', since: 1000 },
      { id: 'c', title: 'C', cwd: 'D:/work', state: 'working', since: 2000 },
    ],
    storage: memory({ [KEY]: JSON.stringify({ v: 1, favourites: ['C:/Users/x/docs'], opened: [{ path: 'C:/Users/x/docs', at: 2500 }] }) }),
  });
  assert.deepEqual(rows(p, 'Projects'), ['proj · C:/Users/x/proj', 'docs · C:/Users/x/docs', 'work · D:/work']);
  assert.deepEqual(rows(p, 'Favourites'), ['docs · C:/Users/x/docs']);
  assert.deepEqual(section(p, 'This computer').children.map((b) => [b.textContent, b.attrs['aria-label']]), [['C:', 'Drive C:'], ['D:', 'Drive D:']]);
  assert.deepEqual(['C:/Users/x/proj', 'C:/Users/x/docs'].map((path) => star(rowOf(p, 'Projects', path)).attrs['aria-pressed']), ['false', 'true']);
  // One tap opens a session there, with the same request as Start.
  await p.tap(rowOf(p, 'Projects', 'D:/work').children[0]);
  assert.deepEqual(p.opened, [{ machine: 'm', cwd: 'D:/work' }]);
  assert.equal(p.location.hash, '#/s/m/new');
});

test('in Spanish the open-a-session screen reads in Spanish, and folder names and paths stay as they are', async () => {
  const p = await machines({
    language: 'es',
    sessions: [{ id: 'a', title: 'A', cwd: 'C:/Users/x/proj', state: 'idle', since: 3000 }],
    storage: memory({ [KEY]: JSON.stringify({ v: 1, favourites: ['C:/Users/x/docs'], opened: [] }) }),
  });
  assert.equal(p.screen.find((e) => e.tag === 'h1').textContent, 'Máquinas');
  assert.ok(section(p, 'Iniciar una sesión en'));
  assert.equal(p.screen.find((e) => e.attrs.id === 'm-m-d').textContent, 'Windows · En línea · 1 sesión');
  assert.deepEqual(rows(p, 'Proyectos'), ['proj · C:/Users/x/proj']);
  assert.deepEqual(rows(p, 'Favoritos'), ['docs · C:/Users/x/docs']);
  assert.equal(star(rowOf(p, 'Proyectos', 'C:/Users/x/proj')).attrs['aria-label'], 'Favorito: proj');
  assert.deepEqual(section(p, 'Esta computadora').children.map((b) => [b.textContent, b.attrs['aria-label']]), [['C:', 'Unidad C:'], ['D:', 'Unidad D:']]);
  assert.ok(section(p, 'Carpeta en pc'));
  assert.equal(where(p), 'C:/Users/x');
  assert.equal(up(p).textContent, 'Subir');
  assert.equal(startButton(p).textContent, 'Iniciar en x');
  await p.tap(named(section(p, 'Esta computadora'), 'D:'));
  await p.tap(up(p));
  assert.equal(where(p), 'Esta computadora');
  assert.equal(folderArea(p).find((e) => e.attrs['data-list'] === 'browse').attrs['aria-label'], 'Unidades');
  assert.equal(startButton(p).textContent, 'Iniciar una sesión');
});

test('a drive tile browses that drive, and Up from a drive root shows the drives', async () => {
  const p = await machines();
  assert.equal(where(p), 'C:/Users/x');
  await p.tap(named(section(p, 'This computer'), 'D:'));
  assert.equal(where(p), 'D:/');
  assert.deepEqual(listed(p), ['work']);
  assert.equal(startButton(p).textContent, 'Start in D:');
  await p.tap(up(p));
  assert.equal(where(p), 'This computer');
  assert.deepEqual(listed(p), ['C:/', 'D:/']);
  assert.equal('disabled' in up(p).attrs, true);
  assert.equal(startButton(p).disabled, true);
  await p.tap(folderArea(p).find((e) => e.attrs['data-list'] === 'browse').children[0].children[0]);
  assert.equal(where(p), 'C:/');
  assert.deepEqual(listed(p), ['Users']);
});

test('a pinned folder shows under Favourites, stays on a new page with the same storage, and unpinning removes it', async () => {
  const storage = memory();
  const p = await machines({ storage });
  assert.equal(section(p, 'Favourites'), null);
  const here = folderArea(p).find((e) => e.className === 'where-row').find((e) => e.className === 'star');
  assert.equal(here.attrs['aria-label'], 'Favourite: x');
  await p.tap(here);
  assert.deepEqual(rows(p, 'Favourites'), ['x · C:/Users/x']);
  assert.equal(folderArea(p).find((e) => e.className === 'where-row').find((e) => e.className === 'star').attrs['aria-pressed'], 'true');
  // A child folder's row has its own star.
  await p.tap(star(folderArea(p).find((e) => e.attrs['data-list'] === 'browse').children[1]));
  assert.deepEqual(rows(p, 'Favourites'), ['x · C:/Users/x', 'proj · C:/Users/x/proj']);
  assert.deepEqual(JSON.parse(storage.items[KEY]), { v: 1, favourites: ['C:/Users/x', 'C:/Users/x/proj'], opened: [] });

  const again = await machines({ storage });
  assert.deepEqual(rows(again, 'Favourites'), ['x · C:/Users/x', 'proj · C:/Users/x/proj']);
  await again.tap(star(rowOf(again, 'Favourites', 'C:/Users/x')));
  assert.deepEqual(rows(again, 'Favourites'), ['proj · C:/Users/x/proj']);
  await again.tap(star(rowOf(again, 'Favourites', 'C:/Users/x/proj')));
  assert.equal(section(again, 'Favourites'), null);
  assert.deepEqual(JSON.parse(storage.items[KEY]).favourites, []);
});

test('a favourite the machine no longer has shows the error when tapped and stays until it is unpinned', async () => {
  const storage = memory({ [KEY]: JSON.stringify({ v: 1, favourites: ['D:/gone'], opened: [] }) });
  const p = await machines({ storage, missing: ['D:/gone'] });
  await p.tap(rowOf(p, 'Favourites', 'D:/gone').children[0]);
  assert.deepEqual(errors(p), ["Couldn't start a session: D:/gone: The system cannot find the path specified. (os error 3)"]);
  assert.equal(p.location.hash, '#/s/m/s');
  assert.deepEqual(rows(p, 'Favourites'), ['gone · D:/gone']);
  assert.equal(section(p, 'Projects'), null, 'a folder that did not open is not remembered');
  await p.tap(star(rowOf(p, 'Favourites', 'D:/gone')));
  assert.equal(section(p, 'Favourites'), null);
});

test('opening a folder sends the same request as before and remembers it under Projects', async () => {
  const storage = memory();
  const p = await machines({ storage });
  await p.tap(named(folderArea(p), 'docs'));
  assert.equal(startButton(p).textContent, 'Start in docs');
  await p.tap(startButton(p));
  assert.deepEqual(p.opened, [{ machine: 'm', cwd: 'C:/Users/x/docs' }]);
  assert.equal(p.location.hash, '#/s/m/new');
  assert.deepEqual(JSON.parse(storage.items[KEY]).opened.map((o) => o.path), ['C:/Users/x/docs']);
  const again = await machines({ storage });
  assert.deepEqual(rows(again, 'Projects'), ['docs · C:/Users/x/docs']);
});

test('storage that throws leaves the screen working, with nothing remembered and no error', async () => {
  const quota = Object.assign(new Error('The quota has been exceeded.'), { name: 'QuotaExceededError' });
  const broken = { getItem() { throw quota; }, setItem() { throw quota; }, removeItem() { throw quota; } };
  for (const storage of [broken, new Error('The operation is insecure.')]) {
    const p = await machines({ storage, sessions: [{ id: 'a', title: 'A', cwd: 'D:/work', state: 'idle', since: 1 }] });
    assert.deepEqual(rows(p, 'Projects'), ['work · D:/work']);
    await p.tap(folderArea(p).find((e) => e.className === 'where-row').find((e) => e.className === 'star'));
    await p.tap(named(section(p, 'This computer'), 'D:'));
    assert.deepEqual(listed(p), ['work']);
    await p.tap(startButton(p));
    assert.deepEqual(p.opened, [{ machine: 'm', cwd: 'D:/' }]);
    assert.deepEqual(errors(p), []);
  }
});

test('a server answer without roots shows no drives, and Up stops at the drive root as before', async () => {
  const p = await machines({ roots: null });
  assert.equal(section(p, 'This computer'), null);
  await p.tap(up(p));
  await p.tap(up(p));
  assert.equal(where(p), 'C:/');
  assert.equal('disabled' in up(p).attrs, true);
  const posix = await machines({ roots: [], home: '/home/x', tree: { '/': ['home'], '/home': ['x'], '/home/x': [] } });
  assert.equal(section(posix, 'This computer'), null);
});

test('a drive picked from the drives list that cannot be read leaves Up working, and Up shows the drives again', async () => {
  const p = await machines({ missing: ['D:/'] });
  await p.tap(up(p));
  await p.tap(up(p));
  await p.tap(up(p));
  assert.equal(where(p), 'This computer');
  await p.tap(folderArea(p).find((e) => e.attrs['data-list'] === 'browse').children[1].children[0]);
  assert.deepEqual(errors(p), ["Couldn't read the folder: D:/: The system cannot find the path specified. (os error 3)"]);
  assert.equal('disabled' in up(p).attrs, false, 'Up can be tapped');
  await p.tap(up(p));
  assert.equal(where(p), 'This computer');
  assert.deepEqual(listed(p), ['C:/', 'D:/']);
  assert.deepEqual(errors(p), []);
  // From there, a drive that reads still opens.
  await p.tap(folderArea(p).find((e) => e.attrs['data-list'] === 'browse').children[0].children[0]);
  assert.equal(where(p), 'C:/');
  assert.deepEqual(listed(p), ['Users']);
});

// How a browser shows a folder row's name: `.mid` draws it as two flex items
// (the part that may be cut and the end kept whole), and each item drops its
// leading and trailing spaces and folds runs of them unless the stylesheet
// keeps white space there. The name read out from the row's content is the
// same text.
const css = readFileSync(new URL('../app.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const declared = (selector, property) => {
  const found = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter(([, sel]) => sel.split(',').map((s) => s.trim()).includes(selector));
  const value = found.map(([, , body]) => new RegExp(`(?:^|;)\\s*${property}:\\s*([^;]+)`).exec(body)?.[1]?.trim()).filter(Boolean).at(-1);
  return value || null;
};
const whiteSpace = (part) => declared(`.mid .${part}`, 'white-space') || declared('.mid', 'white-space') || 'normal';
const keepsSpaces = (value) => ['pre', 'pre-wrap', 'break-spaces'].includes(value);
const shownName = (row) => {
  const mid = row.children[0].find((e) => e.tag === 'b').find((e) => e.classList.contains('mid'));
  return mid.children.map((part) => {
    const text = part.textContent;
    return keepsSpaces(whiteSpace(part.className)) ? text : text.replace(/ +/g, ' ').trim();
  }).join('');
};

test('a folder name with spaces reads as the folder is named, in its text and as the browser shows it, wherever the name is cut', async () => {
  const names = ['ANIMATRONIC VIDEO', 'Configuración local', 'abc defghi', 'Mis  proyectos  2024', ' lead', 'trail ', 'a b', 'one space here'];
  const tree = { 'E:/': ['Work'], 'E:/Work': names };
  for (const name of names) tree[`E:/Work/${name}`] = [];
  const p = await machines({
    tree, home: 'E:/Work', roots: ['E:/'],
    sessions: [{ id: 'a', title: 'A', cwd: 'E:/Work/ANIMATRONIC VIDEO', state: 'idle', since: 1 }],
  });
  const browseRows = folderArea(p).find((e) => e.attrs['data-list'] === 'browse').children;
  const seen = browseRows.map((li) => [li.children[0].find((e) => e.tag === 'b').textContent, shownName(li)]);
  const sorted = [...names].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
  assert.deepEqual(seen, sorted.map((name) => [name, name]));
  const project = rowOf(p, 'Projects', 'E:/Work/ANIMATRONIC VIDEO');
  assert.deepEqual([project.children[0].find((e) => e.tag === 'b').textContent, shownName(project)], ['ANIMATRONIC VIDEO', 'ANIMATRONIC VIDEO']);
});

// S15: one Favourites list for the computer and the phone, kept on the
// computer (`api/favourites`).
test('Favourites of the computer come from it, and a star changes them there, not on the phone', async () => {
  const storage = memory();
  const computer = { machine: 'm', folders: ['C:/Users/x/docs'] };
  const p = await machines({ storage, computer });
  assert.deepEqual(rows(p, 'Favourites'), ['docs · C:/Users/x/docs']);
  const here = folderArea(p).find((e) => e.className === 'where-row').find((e) => e.className === 'star');
  assert.equal(here.attrs['aria-pressed'], 'false');
  await p.tap(here);
  assert.deepEqual(p.stars, [{ machine: 'm', folder: 'C:/Users/x', starred: true }]);
  assert.deepEqual(rows(p, 'Favourites'), ['docs · C:/Users/x/docs', 'x · C:/Users/x']);
  assert.equal(folderArea(p).find((e) => e.className === 'where-row').find((e) => e.className === 'star').attrs['aria-pressed'], 'true');
  await p.tap(star(rowOf(p, 'Favourites', 'C:/Users/x/docs')));
  assert.deepEqual(p.stars.at(-1), { machine: 'm', folder: 'C:/Users/x/docs', starred: false });
  assert.deepEqual(rows(p, 'Favourites'), ['x · C:/Users/x']);
  assert.deepEqual(computer.folders, ['C:/Users/x']);
  assert.equal(storage.items[KEY], undefined, 'nothing kept on the phone');
  assert.deepEqual(errors(p), []);
  // A star on the desktop shows the next time the screen opens.
  computer.folders.push('D:/work');
  const again = await machines({ storage, computer });
  assert.deepEqual(rows(again, 'Favourites'), ['x · C:/Users/x', 'work · D:/work']);
});

test('the phone’s own favourites of the computer join its list once and leave the phone, which keeps the folders it opened', async () => {
  const opened = [{ path: 'D:/work', at: 5 }];
  const storage = memory({ [KEY]: JSON.stringify({ v: 1, favourites: ['C:/Users/x/proj', 'c:\\users\\x\\docs'], opened }) });
  const computer = { machine: 'm', folders: ['C:/Users/x/docs'] };
  const p = await machines({ storage, computer });
  assert.deepEqual(p.stars, [{ machine: 'm', folder: 'C:/Users/x/proj', starred: true }]);
  assert.deepEqual(rows(p, 'Favourites'), ['docs · C:/Users/x/docs', 'proj · C:/Users/x/proj']);
  assert.deepEqual(JSON.parse(storage.items[KEY]), { v: 1, favourites: [], opened });
  assert.deepEqual(rows(p, 'Projects'), ['work · D:/work']);
  const again = await machines({ storage, computer });
  assert.deepEqual(again.stars, []);
  assert.deepEqual(rows(again, 'Favourites'), ['docs · C:/Users/x/docs', 'proj · C:/Users/x/proj']);
});

test('a read or a star the computer fails keeps the Favourites shown and says why', async () => {
  const storage = memory({ [KEY]: JSON.stringify({ v: 1, favourites: ['D:/work'], opened: [] }) });
  const computer = { machine: 'm', folders: ['C:/Users/x/docs'], writeFails: 'the favourites were not saved: disk full' };
  const p = await machines({ storage, computer });
  // The phone's own one could not join: it stays on the phone, to join later.
  assert.deepEqual(errors(p), ["Couldn't change the favourites: the favourites were not saved: disk full"]);
  assert.deepEqual(rows(p, 'Favourites'), ['docs · C:/Users/x/docs']);
  assert.deepEqual(JSON.parse(storage.items[KEY]).favourites, ['D:/work']);
  await p.tap(star(rowOf(p, 'Favourites', 'C:/Users/x/docs')));
  assert.deepEqual(rows(p, 'Favourites'), ['docs · C:/Users/x/docs']);
  assert.deepEqual(errors(p), ["Couldn't change the favourites: the favourites were not saved: disk full"]);
  // Opened again on the same page while they don't read: the list last read.
  computer.readFails = "this computer's favourites do not read, so they are left as they are: not a favourites file";
  p.context.machinesScreen();
  await p.settle();
  assert.deepEqual(rows(p, 'Favourites'), ['docs · C:/Users/x/docs']);
  assert.deepEqual(errors(p), ["Couldn't read the computer's favourites: this computer's favourites do not read, so they are left as they are: not a favourites file"]);
  // Never read on this page: the phone's own ones, and why.
  const fresh = await machines({ storage, computer });
  assert.deepEqual(rows(fresh, 'Favourites'), ['work · D:/work']);
  assert.deepEqual(errors(fresh), ["Couldn't read the computer's favourites: this computer's favourites do not read, so they are left as they are: not a favourites file"]);
});

// B2: a favourite the computer refuses for good (400, 409) leaves the phone,
// said once; one it couldn't take now (5xx, no answer) stays to join later.
for (const [status, why] of [[400, 'folder is not a folder on this computer'], [409, 'Favourites already holds 50 folders']]) {
  test(`a phone favourite the computer refuses with ${status} leaves the phone and is not sent again`, async () => {
    const opened = [{ path: 'D:/work', at: 5 }];
    const storage = memory({ [KEY]: JSON.stringify({ v: 1, favourites: ['D:/gone', 'D:/later', 'C:/Users/x/proj'], opened }) });
    const computer = { machine: 'm', folders: ['C:/Users/x/docs'], refuses: { 'D:/gone': [status, why], 'D:/later': 'network' } };
    const p = await machines({ storage, computer });
    assert.deepEqual(p.stars.map((s) => s.folder), ['D:/gone', 'D:/later', 'C:/Users/x/proj']);
    assert.deepEqual(rows(p, 'Favourites'), ['docs · C:/Users/x/docs', 'proj · C:/Users/x/proj']);
    assert.deepEqual(JSON.parse(storage.items[KEY]), { v: 1, favourites: ['D:/later'], opened });
    assert.deepEqual(errors(p), [
      "Removed favourites the computer can't use: gone",
      "Couldn't change the favourites: Couldn't reach pc. Check the connection and try again.",
    ]);
    // Opened again: the refused one is not sent, and nothing is said of it.
    delete computer.refuses['D:/later'];
    const again = await machines({ storage, computer });
    assert.deepEqual(again.stars, [{ machine: 'm', folder: 'D:/later', starred: true }]);
    assert.deepEqual(JSON.parse(storage.items[KEY]).favourites, []);
    assert.deepEqual(errors(again), []);
    const last = await machines({ storage, computer });
    assert.deepEqual(last.stars, []);
    assert.deepEqual(errors(last), []);
  });
}

// R1-003: the computer says which refusals are for good. A path it can never
// star (`network`, `invalid`) leaves the phone; one it can't take now
// (`missing`: an unplugged drive; `full`; `unreadable`) stays to join later,
// whatever the status.
for (const [status, reason, dropped] of [[400, 'network', true], [400, 'invalid', true], [400, 'missing', false], [409, 'full', false], [409, 'unreadable', false]]) {
  test(`a phone favourite the computer refuses as ${reason} ${dropped ? 'leaves the phone' : 'stays on the phone to join later'}`, async () => {
    const storage = memory({ [KEY]: JSON.stringify({ v: 1, favourites: ['D:/usb'], opened: [] }) });
    const computer = { machine: 'm', folders: ['C:/Users/x/docs'], refuses: { 'D:/usb': [status, `refused: ${reason}`, reason] } };
    const p = await machines({ storage, computer });
    assert.deepEqual(p.stars, [{ machine: 'm', folder: 'D:/usb', starred: true }]);
    assert.deepEqual(rows(p, 'Favourites'), ['docs · C:/Users/x/docs']);
    assert.deepEqual(JSON.parse(storage.items[KEY]).favourites, dropped ? [] : ['D:/usb']);
    assert.deepEqual(errors(p), [dropped ? "Removed favourites the computer can't use: usb" : `Couldn't change the favourites: refused: ${reason}`]);
    // Opened again once it can take it (the drive is back): sent only if kept.
    delete computer.refuses['D:/usb'];
    const again = await machines({ storage, computer });
    assert.deepEqual(again.stars.map((s) => s.folder), dropped ? [] : ['D:/usb']);
    assert.deepEqual(rows(again, 'Favourites'), dropped ? ['docs · C:/Users/x/docs'] : ['docs · C:/Users/x/docs', 'usb · D:/usb']);
    assert.deepEqual(JSON.parse(storage.items[KEY]).favourites, []);
    assert.deepEqual(errors(again), []);
  });
}

// R3-002: a merge with several failures names every favourite it removed,
// and says the latest error of those kept for later.
test('a merge with several failures names the removed favourites and the latest error of the kept ones', async () => {
  const storage = memory({ [KEY]: JSON.stringify({ v: 1, favourites: ['//nas/share', 'D:/usb', 'C:/Users/x/a.txt', 'E:/card', 'C:/Users/x/proj'], opened: [] }) });
  const computer = {
    machine: 'm',
    folders: ['C:/Users/x/docs'],
    refuses: {
      '//nas/share': [400, "a network or device path can't be starred", 'network'],
      'D:/usb': [400, 'folder is not on this computer now', 'missing'],
      'C:/Users/x/a.txt': [400, 'folder is not a folder on this computer', 'invalid'],
      'E:/card': [500, 'the favourites were not saved: disk full'],
    },
  };
  const p = await machines({ storage, computer });
  assert.deepEqual(p.stars.map((s) => s.folder), ['//nas/share', 'D:/usb', 'C:/Users/x/a.txt', 'E:/card', 'C:/Users/x/proj']);
  assert.deepEqual(rows(p, 'Favourites'), ['docs · C:/Users/x/docs', 'proj · C:/Users/x/proj']);
  assert.deepEqual(JSON.parse(storage.items[KEY]).favourites, ['D:/usb', 'E:/card']);
  assert.deepEqual(errors(p), [
    "Removed favourites the computer can't use: share, a.txt",
    "Couldn't change the favourites: the favourites were not saved: disk full",
  ]);
  // In Spanish too.
  const es = await machines({ storage: memory({ [KEY]: JSON.stringify({ v: 1, favourites: ['//nas/share'], opened: [] }) }), computer, language: 'es' });
  assert.deepEqual(errors(es), ['Se quitaron favoritos que la computadora no puede usar: share']);
});

test('another machine’s favourites stay on the phone', async () => {
  const storage = memory({ [KEY]: JSON.stringify({ v: 1, favourites: ['D:/work'], opened: [] }) });
  const computer = { machine: 'this', folders: ['/home/me'] };
  const p = await machines({ storage, computer });
  assert.deepEqual(rows(p, 'Favourites'), ['work · D:/work']);
  await p.tap(folderArea(p).find((e) => e.className === 'where-row').find((e) => e.className === 'star'));
  assert.deepEqual(p.stars, []);
  assert.deepEqual(JSON.parse(storage.items[KEY]).favourites, ['D:/work', 'C:/Users/x']);
  assert.deepEqual(computer.folders, ['/home/me']);
  assert.deepEqual(errors(p), []);
});
