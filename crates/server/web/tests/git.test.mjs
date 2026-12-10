// The Git tool of the tool drawer: the branches and the latest commits of
// the session's repository, read through the host server's `GET api/git`,
// driven through the same fake page and host as the other screens
// (harness.mjs): `node --test crates/server/web/tests/*.mjs`.
import test from 'node:test';
import assert from 'node:assert/strict';
import { page, MODELS, ServerRefusal, FakeElement } from './harness.mjs';

const INHERITED = { kind: 'inherited', profile: null, origin: null };
const MINUTES_AGO = (n) => Math.floor(Date.now() / 1000) - n * 60;

// The server's `git` for each view, as the relay's `git` carries it.
const BRANCHES = {
  type: 'git', id: 'web-git-1', view: 'branches', branch: 'main', commits: [], truncated: false,
  branches: [
    { name: 'feature', current: false },
    { name: 'main', current: true, upstream: 'origin/main', ahead: 2, behind: 1 },
    { name: 'old', current: false, upstream: 'origin/old' },
  ],
};
const LOG = {
  type: 'git', id: 'web-git-2', view: 'log', branch: 'main', branches: [], truncated: true,
  commits: [
    { hash: 'a1b2c3d4e5', short: 'a1b2c3d', subject: 'Add the Git panel', author: 'Ann Lee', time: MINUTES_AGO(5) },
    { hash: 'f6e5d4c3b2', short: 'f6e5d4c', subject: 'First', author: 'Bo Ng', time: MINUTES_AGO(180) },
  ],
};
const views = (view) => (view === 'log' ? LOG : BRANCHES);

async function conversation(host = {}) {
  const p = page({ model: MODELS.mythos, binding: INHERITED, ...host });
  p.snapshot({ state: { model: MODELS.opus }, messages: [{ role: 'user', content: 'The question of now' }] });
  await p.settle();
  return p;
}

const drawer = (p) => p.screen.find((e) => e.attrs.id === 'drawer-right');
const named = (el, text) => el.find((e) => (e.tag === 'button' || e.tag === 'a') && e.textContent === text);
const tools = (p) => drawer(p).find((e) => e.tag === 'nav').children.map((e) => e.textContent);
async function openGit(p, title = 'Git') {
  await p.tap(p.screen.find((e) => e.tag === 'button' && e.attrs['aria-controls'] === 'drawer-right'));
  await p.tap(named(drawer(p), title));
}
// What the panel shows: its view switch (each button with whether it is
// the one shown), the checked-out branch, the list (each row as its name or
// subject, its mark, and its line under it), the note, and the errors.
const shown = (p) => {
  const panel = drawer(p);
  const list = panel.find((e) => e.tag === 'ul' && e.className === 'runs');
  return {
    views: panel.find((e) => e.attrs.role === 'group').children.map((b) => `${b.textContent}${b.attrs['aria-pressed'] === 'true' ? ' (shown)' : ''}`),
    branch: panel.find((e) => e.tag === 'p' && e.className === 'line')?.textContent ?? null,
    rows: list ? list.children.map((li) => [
      li.find((e) => e.tag === 'b').textContent,
      li.find((e) => e.className.startsWith('st '))?.textContent ?? '',
      li.find((e) => e.className === 'meta')?.textContent ?? '',
    ]) : null,
    hint: panel.find((e) => e.className === 'hint')?.textContent ?? null,
    note: panel.find((e) => e.className === 'note')?.textContent ?? null,
    errors: p.errors(),
  };
};
const ASKED = (view) => `api/git?machine=m&session=s&view=${view}`;

test('the Git tool sits after Files and opens on the branches: the checked-out one marked, an upstream with how far ahead and behind, one gone said so', async () => {
  const p = await conversation({ git: views });
  await p.tap(p.screen.find((e) => e.tag === 'button' && e.attrs['aria-controls'] === 'drawer-right'));
  assert.deepEqual(tools(p), ['Changes', 'Files', 'Git', 'Subagents', 'Background processes', 'Plan', 'Session', 'History', 'Stats', 'Profiles', 'Settings']);
  assert.deepEqual(p.gets, [], 'nothing is read until the tool opens');
  await p.tap(named(drawer(p), 'Git'));
  assert.equal(drawer(p).attrs['aria-label'], 'Git');
  assert.deepEqual(p.gets, [ASKED('branches')]);
  assert.deepEqual(shown(p), {
    views: ['Branches (shown)', 'Recent commits'],
    branch: 'On main',
    rows: [
      ['feature', '', ''],
      ['main', 'current', 'origin/main · ↑2 ↓1'],
      ['old', '', 'origin/old · gone'],
    ],
    hint: null,
    note: null,
    errors: [],
  });
});

test('Recent commits reads the log: each commit’s subject, then its short hash, author and how long ago; a cut list says so; Branches reads them again', async () => {
  const p = await conversation({ git: views });
  await openGit(p);
  await p.tap(named(drawer(p), 'Recent commits'));
  assert.deepEqual(p.gets, [ASKED('branches'), ASKED('log')]);
  assert.deepEqual(shown(p), {
    views: ['Branches', 'Recent commits (shown)'],
    branch: 'On main',
    rows: [
      ['Add the Git panel', '', 'a1b2c3d · Ann Lee · 5m'],
      ['First', '', 'f6e5d4c · Bo Ng · 3h'],
    ],
    hint: null,
    note: 'Only the latest 2 commits are shown.',
    errors: [],
  });
  await p.tap(named(drawer(p), 'Branches'));
  assert.deepEqual(p.gets, [ASKED('branches'), ASKED('log'), ASKED('branches')]);
  assert.equal(shown(p).views[0], 'Branches (shown)');
  assert.equal(shown(p).rows.length, 3);
  assert.equal(shown(p).note, null);
});

test('while a view is read its switch waits, so a second tap asks nothing more', async () => {
  let answer;
  const p = await conversation({ git: (view) => (view === 'log' ? new Promise((resolve) => { answer = resolve; }) : BRANCHES) });
  await openGit(p);
  await p.tap(named(drawer(p), 'Recent commits'));
  for (const b of drawer(p).find((e) => e.attrs.role === 'group').children) assert.equal('disabled' in b.attrs, true, b.textContent);
  await p.tap(named(drawer(p), 'Recent commits'));
  assert.deepEqual(p.gets, [ASKED('branches'), ASKED('log')]);
  assert.equal(shown(p).rows.length, 3, 'the branches stay until the log lands');
  answer(LOG);
  await p.settle();
  assert.deepEqual(shown(p).views, ['Branches', 'Recent commits (shown)']);
  for (const b of drawer(p).find((e) => e.attrs.role === 'group').children) assert.equal('disabled' in b.attrs, false, b.textContent);
});

test('a read that fails says why and keeps what was shown, and the view can be read again', async () => {
  // The host can't reach the machine, then the phone can't reach the host
  // (its fetch fails), then the log reads.
  let log = new Error('could not reach pc: timed out');
  const p = await conversation({
    git: (view) => {
      if (view !== 'log') return BRANCHES;
      if (log instanceof TypeError) throw log;
      return log;
    },
  });
  await openGit(p);
  await p.tap(named(drawer(p), 'Recent commits'));
  const kept = shown(p);
  assert.deepEqual(kept.errors, ['could not reach pc: timed out']);
  assert.deepEqual(kept.views, ['Branches (shown)', 'Recent commits']);
  assert.equal(kept.branch, 'On main');
  assert.equal(kept.rows.length, 3);
  log = new TypeError('offline');
  await p.tap(named(drawer(p), 'Recent commits'));
  assert.equal(shown(p).errors.length, 1);
  assert.match(shown(p).errors[0], /^Couldn't reach the host\. /);
  assert.equal(shown(p).rows.length, 3);
  log = LOG;
  await p.tap(named(drawer(p), 'Recent commits'));
  assert.deepEqual(shown(p).errors, []);
  assert.deepEqual(shown(p).views, ['Branches', 'Recent commits (shown)']);
  assert.equal(shown(p).rows.length, 2);
  assert.deepEqual(p.gets, [ASKED('branches'), ASKED('log'), ASKED('log'), ASKED('log')]);
});

test('a folder that is no repository shows the server’s error as text, and the host’s own refusal its message', async () => {
  const why = 'not a git repository (or any of the parent directories): .git';
  const p = await conversation({ git: { error: why } });
  await openGit(p);
  assert.deepEqual(shown(p), { views: ['Branches (shown)', 'Recent commits'], branch: null, rows: null, hint: null, note: null, errors: [why] });
  const gone = await conversation({ git: new ServerRefusal(404, 'there is no machine "m"') });
  await openGit(gone);
  assert.deepEqual(shown(gone).errors, ['there is no machine "m"']);
  // An answer that is no git answer says it couldn't read the repository.
  const odd = await conversation({ git: { type: 'git', view: 'log' } });
  await openGit(odd);
  assert.deepEqual(shown(odd).errors, ['Couldn’t read the repository.']);
});

test('a detached HEAD, no commits yet and a cut branch list each say so', async () => {
  const p = await conversation({
    git: (view) => (view === 'log'
      ? { ...LOG, branch: null, commits: [], truncated: false }
      : { ...BRANCHES, branch: null, branches: [{ name: 'main', current: false }], truncated: true }),
  });
  await openGit(p);
  assert.equal(shown(p).branch, 'Detached HEAD');
  assert.deepEqual(shown(p).rows, [['main', '', '']]);
  assert.equal(shown(p).note, 'Only the first branch is shown.');
  await p.tap(named(drawer(p), 'Recent commits'));
  assert.equal(shown(p).rows, null);
  assert.equal(shown(p).hint, 'No commits yet.');
});

test('in Spanish the Git tool, its views, marks and notes read in Spanish', async () => {
  const p = await conversation({ language: 'es', git: views });
  await p.tap(p.screen.find((e) => e.tag === 'button' && e.attrs['aria-controls'] === 'drawer-right'));
  assert.deepEqual(tools(p), ['Cambios', 'Archivos', 'Git', 'Subagentes', 'Procesos en segundo plano', 'Tareas', 'Sesión', 'Historial', 'Estadísticas', 'Perfiles', 'Configuración']);
  await p.tap(named(drawer(p), 'Git'));
  assert.deepEqual(shown(p), {
    views: ['Ramas (shown)', 'Commits recientes'],
    branch: 'En main',
    rows: [
      ['feature', '', ''],
      ['main', 'actual', 'origin/main · ↑2 ↓1'],
      ['old', '', 'origin/old · ya no existe'],
    ],
    hint: null,
    note: null,
    errors: [],
  });
  await p.tap(named(drawer(p), 'Commits recientes'));
  assert.deepEqual(shown(p).rows[0], ['Add the Git panel', '', 'a1b2c3d · Ann Lee · 5 min']);
  assert.equal(shown(p).note, 'Solo se muestran los 2 commits más recientes.');
});

// Everything the tool drawer holds, as markup: what a late read must leave
// as it is.
const outline = (el) => (el instanceof FakeElement
  ? `<${el.tag} ${el.className}${'disabled' in el.attrs ? ' disabled' : ''}>${el.children.map(outline).join('')}</${el.tag}>`
  : el.textContent);

test('a read that answers after the reader left the panel (Back to the list, another tool, the drawer closed) draws nothing and changes nothing', async () => {
  // Back to the list while the log is read, then another tool.
  let answer;
  const p = await conversation({ git: (view) => (view === 'log' ? new Promise((resolve) => { answer = resolve; }) : BRANCHES) });
  await openGit(p);
  await p.tap(named(drawer(p), 'Recent commits'));
  await p.back();
  assert.equal(drawer(p).attrs['aria-label'], 'Tools');
  const list = outline(drawer(p));
  answer(LOG);
  await p.settle();
  assert.equal(outline(drawer(p)), list);
  await openGit(p);
  await p.tap(named(drawer(p), 'Recent commits'));
  await p.back();
  await p.tap(named(drawer(p), 'Changes'));
  const changes = outline(drawer(p));
  answer(new ServerRefusal(502, 'pc did not answer'));
  await p.settle();
  assert.equal(outline(drawer(p)), changes);
  assert.deepEqual(p.errors(), []);
  // The drawer closed while the branches are read, or while they fail.
  for (const [how, late] of [['read', BRANCHES], ['failed', new ServerRefusal(502, 'pc did not answer')]]) {
    let read;
    const q = await conversation({ git: () => new Promise((resolve) => { read = resolve; }) });
    await openGit(q);
    await q.tap(drawer(q).find((e) => e.tag === 'button' && e.attrs['aria-label'] === 'Close'));
    assert.equal(drawer(q).classList.contains('open'), false);
    const closed = outline(drawer(q));
    read(late);
    await q.settle();
    assert.equal(outline(drawer(q)), closed, how);
    assert.deepEqual(q.errors(), []);
  }
});
