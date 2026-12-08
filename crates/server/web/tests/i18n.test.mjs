// The phone client's texts in English and Spanish (`i18n.js`): the catalogs
// agree, the code asks only for texts that exist and words nothing itself at
// a text sink, and the language follows the phone or the reader's choice:
// `node --test crates/server/web/tests/*.mjs`.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { page } from './conversation.test.mjs';
import { CATALOGS, translate, pickLanguage, phoneLanguages, readChoice, saveChoice, CHOICE_KEY, t, setLanguage, language, locale } from '../i18n.js';

const source = (name) => readFileSync(new URL(`../${name}`, import.meta.url), 'utf8');
// The client's modules that show text.
const CLIENT = ['app.js', 'surfaces.js', 'rich.js'];

// A text's values: a string, or its plural forms.
const forms = (value) => (typeof value === 'string' ? [value] : Object.values(value));
const params = (value) => [...new Set(forms(value).flatMap((text) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1])))].sort();

test('both catalogs have the same keys, the same parameters per key and the same plural forms, and no empty text', () => {
  const { en, es } = CATALOGS;
  assert.deepEqual(Object.keys(es).sort(), Object.keys(en).sort());
  for (const key of Object.keys(en)) {
    assert.deepEqual(params(es[key]), params(en[key]), key);
    assert.equal(typeof es[key], typeof en[key], key);
    if (typeof en[key] === 'object') {
      assert.deepEqual(Object.keys(en[key]).sort(), ['one', 'other'], key);
      assert.deepEqual(Object.keys(es[key]).sort(), ['one', 'other'], key);
      assert.ok(params(en[key]).includes('n'), `${key} counts {n}`);
    }
    for (const lang of ['en', 'es']) for (const text of forms(CATALOGS[lang][key])) assert.ok(text.trim(), `${lang} ${key} is empty`);
  }
});

test('every text the client asks for exists, and every text in the catalogs is asked for', () => {
  const asked = new Set(CLIENT.flatMap((name) => [...source(name).matchAll(/\bt\(\s*'([^']+)'/g)].map((m) => m[1])));
  const missing = [...asked].filter((key) => !(key in CATALOGS.en));
  assert.deepEqual(missing, []);
  const unused = Object.keys(CATALOGS.en).filter((key) => !asked.has(key));
  assert.deepEqual(unused, []);
  // The helper is only ever called with a key written out, so the scan above
  // sees them all.
  for (const name of CLIENT) assert.deepEqual([...source(name).matchAll(/\bt\(\s*[^'\s)]/g)].map((m) => m[0]), [], name);
});

// The tokens of a script: names, punctuation, and its texts (string literals;
// a template literal's own text, `{}` for each expression, whose tokens follow
// it). Comments and regular expressions are left out.
function tokenize(src) {
  const out = [];
  const NO_REGEX_AFTER = new Set([')', ']', '}']);
  const KEYWORDS = new Set(['return', 'typeof', 'case', 'in', 'of', 'new', 'delete', 'void', 'throw', 'else', 'do', 'yield', 'await']);
  const regexHere = () => {
    const prev = out.at(-1);
    if (!prev) return true;
    if (prev.type === 'punct') return !NO_REGEX_AFTER.has(prev.value);
    if (prev.type === 'name') return KEYWORDS.has(prev.value);
    return false;
  };
  // From `i` to the `}` that closes an expression (`stop`), or the end.
  function lex(i, stop) {
    let depth = 0;
    while (i < src.length) {
      const c = src[i];
      if (/\s/.test(c)) { i++; continue; }
      if (c === '/' && src[i + 1] === '/') { i = src.indexOf('\n', i); if (i < 0) i = src.length; continue; }
      if (c === '/' && src[i + 1] === '*') { i = src.indexOf('*/', i + 2) + 2; continue; }
      if (c === "'" || c === '"') {
        let j = i + 1;
        let value = '';
        while (src[j] !== c) { if (src[j] === '\\') { value += src[j + 1]; j += 2; } else value += src[j++]; }
        out.push({ type: 'str', value, at: i });
        i = j + 1;
        continue;
      }
      if (c === '`') {
        const token = { type: 'str', value: '', at: i, template: true };
        out.push(token);
        let j = i + 1;
        while (src[j] !== '`') {
          if (src[j] === '\\') { token.value += src[j + 1]; j += 2; } else if (src[j] === '$' && src[j + 1] === '{') { token.value += '{}'; j = lex(j + 2, true) + 1; } else token.value += src[j++];
        }
        i = j + 1;
        continue;
      }
      if (c === '/' && regexHere()) {
        let j = i + 1;
        let inClass = false;
        while (j < src.length && (src[j] !== '/' || inClass)) { if (src[j] === '\\') j++; else if (src[j] === '[') inClass = true; else if (src[j] === ']') inClass = false; j++; }
        i = j + 1;
        while (/\w/.test(src[i] || '')) i++;
        out.push({ type: 'regex', at: i });
        continue;
      }
      const name = /^[A-Za-z_$][\w$]*/.exec(src.slice(i, i + 80));
      if (name) { out.push({ type: 'name', value: name[0], at: i }); i += name[0].length; continue; }
      const num = /^\d[\w.]*/.exec(src.slice(i, i + 40));
      if (num) { out.push({ type: 'num', at: i }); i += num[0].length; continue; }
      if (c === '{') depth++;
      if (c === '}') { if (stop && depth === 0) return i; depth--; }
      out.push({ type: 'punct', value: c, at: i });
      i++;
    }
    return i;
  }
  lex(0, false);
  return out;
}

const OPEN = { '(': ')', '[': ']', '{': '}' };
const CLOSE = new Set([')', ']', '}']);
// Each argument of the call whose `(` is token `at`: its tokens.
function callArgs(tokens, at) {
  const args = [[]];
  let depth = 0;
  for (let i = at + 1; i < tokens.length; i++) {
    const tk = tokens[i];
    if (tk.type === 'punct' && OPEN[tk.value]) depth++;
    if (tk.type === 'punct' && CLOSE.has(tk.value)) { if (depth === 0) break; depth--; }
    if (depth === 0 && tk.type === 'punct' && tk.value === ',') { args.push([]); continue; }
    args.at(-1).push(tk);
  }
  return args;
}
// The texts among `tokens` that are shown as they are: not inside a call or
// a block (a key given to `t`, a function's body), inside lists or as either
// side of a condition.
function shownTexts(tokens) {
  const found = [];
  const stack = [];
  for (const tk of tokens) {
    if (tk.type === 'punct' && OPEN[tk.value]) stack.push(tk.value);
    else if (tk.type === 'punct' && CLOSE.has(tk.value)) stack.pop();
    else if (tk.type === 'str' && !stack.includes('(') && !stack.includes('{')) found.push(tk);
  }
  return found;
}
// The tokens of an expression from `at` to its end: a `,` `;` or a closing
// bracket at its own depth.
function expression(tokens, at) {
  const out = [];
  let depth = 0;
  for (let i = at; i < tokens.length; i++) {
    const tk = tokens[i];
    if (tk.type === 'punct' && OPEN[tk.value]) depth++;
    if (tk.type === 'punct' && CLOSE.has(tk.value)) { if (depth === 0) break; depth--; }
    if (depth === 0 && tk.type === 'punct' && (tk.value === ',' || tk.value === ';')) break;
    out.push(tk);
  }
  return out;
}

// Where the client puts text on the screen: the arguments of these calls (by
// position), the values of these attributes and fields, and these properties.
const SINK_CALLS = { h: (i) => i >= 2, s: (i) => i >= 2, chip: (i) => i === 1 || i === 2, openSheet: (i) => i === 0, toolPanel: (i) => i === 0, row: (i) => i <= 1, Error: (i) => i === 0 };
const SINK_FIELDS = new Set(['aria-label', 'title', 'placeholder', 'alt', 'label', 'text', 'badge', 'lead']);
const SINK_PROPS = new Set(['textContent', 'title', 'placeholder']);
const words = (text) => /\p{L}{2,}/u.test(text);
// The icons index.html defines, by name.
const ICONS = new Set([...source('index.html').matchAll(/<symbol id="i-([\w-]+)"/g)].map((m) => m[1]));
// A text that reads as a phrase: two words with a space between.
const prose = (text) => /\p{L}{2,}\s+\p{L}{2,}/u.test(text);

// Literals that stay as they are, each with its reason.
const ALLOWED = new Map([
  // Product names, never translated.
  ['Gentle Shell', 'the product’s name'],
  ['Super YOLO', 'a permission mode’s name, as the desktop keeps it'],
  ['Gemini CLI', 'a provider’s product name'],
  ['GitHub Copilot', 'a provider’s product name'],
  // The marker Gentle Shell’s agents extension writes, matched to hide it.
  ['[System-generated Gentle Agents notification, not written by the user]', 'a protocol marker the extension writes'],
  // A sequence diagram’s keyword and a column constraint, as the agent’s
  // spec and SQL write them.
  ['else {}', 'a sequence diagram’s keyword'],
  ['opt', 'a sequence diagram’s keyword'],
  [' unique', 'an SQL column constraint'],
  // What a form surface tells the agent it did: a prompt, in the agent's
  // language, never shown on the phone.
  ['Submitted the form', 'a prompt to the agent'],
  // The page an html surface runs in, and its content policy: markup, not
  // text.
  ["default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:", 'the sandboxed page’s content policy'],
  ['<!doctype html><meta http-equiv="Content-Security-Policy" content="{}"><meta name="viewport" content="width=device-width,initial-scale=1"><script>window.gentleUi={data:{}};</script>{}', 'the sandboxed page’s markup'],
]);

// Every literal of the script `src` the reader would see as written: at a
// text sink, or a phrase anywhere.
function hardcodedIn(src) {
  const tokens = tokenize(src);
  const found = new Set();
  // A class name, a link's relation, an icon's name or a route is no text.
  const styling = new Set();
  tokens.forEach((tk, i) => {
    if (['class', 'className', 'rel'].includes(tk.value) && [':', '='].includes(tokens[i + 1]?.value)) for (const x of expression(tokens, i + 2)) styling.add(x);
  });
  // A value compared with (`kind === 'tail'`) is no text either.
  const compared = new Set(tokens.filter((tk, i) => tk.type === 'str' && ((tokens[i - 1]?.value === '=' && ['=', '!'].includes(tokens[i - 2]?.value)) || (tokens[i + 2]?.value === '=' && ['=', '!'].includes(tokens[i + 1]?.value)))));
  const add = (tk) => {
    const text = tk.value;
    if (styling.has(tk) || compared.has(tk)) return;
    if (words(text) && !ALLOWED.has(text) && !ICONS.has(text) && !text.startsWith('#')) found.add(text);
  };
  tokens.forEach((tk, i) => {
    const next = tokens[i + 1];
    const prev = tokens[i - 1];
    if (tk.type === 'name' && SINK_CALLS[tk.value] && next?.value === '(' && prev?.value !== 'function' && prev?.value !== '.') {
      callArgs(tokens, i + 1).forEach((arg, ix) => { if (SINK_CALLS[tk.value](ix)) shownTexts(arg).forEach(add); });
    }
    if (tk.type === 'name' && tk.value === 'setAttribute' && next?.value === '(') {
      const [attr, value] = callArgs(tokens, i + 1);
      if (attr?.[0]?.type === 'str' && SINK_FIELDS.has(attr[0].value)) shownTexts(value || []).forEach(add);
    }
    // `field: value` in an object, `.prop = value`.
    if ((tk.type === 'name' || tk.type === 'str') && SINK_FIELDS.has(tk.value) && next?.value === ':' && prev?.value !== '?') shownTexts(expression(tokens, i + 2)).forEach(add);
    if (tk.type === 'name' && SINK_PROPS.has(tk.value) && prev?.value === '.' && next?.value === '=' && tokens[i + 2]?.value !== '=') shownTexts(expression(tokens, i + 2)).forEach(add);
    if (tk.type === 'str' && prose(tk.value)) add(tk);
  });
  return [...found];
}

test('no text of the client is written out at a text sink, past a short list of names and markup', () => {
  const found = Object.fromEntries(CLIENT.map((name) => [name, hardcodedIn(source(name))]));
  assert.deepEqual(found, Object.fromEntries(CLIENT.map((name) => [name, []])));
});

test('the scan finds a text written out at each kind of sink', () => {
  // The scan itself, on a made-up module: what it must find, and what not
  // (keys given to `t`, icons, marks without words).
  const sample = [
    "h('p', {}, 'Hello there');",
    "h('b', { 'aria-label': 'Close' }, t('common.close'));",
    "h('p', {}, ok ? t('a.b') : 'Nope', [x, 'Listed']);",
    "el.textContent = `Sent ${n}`;",
    "btn.setAttribute('aria-label', 'Send');",
    "throw new Error('Broken');",
    "const x = { title: 'Plan', class: 'Wide' };",
    "const y = 'a long phrase here';",
    "h('i', {}, icon('spin'), '●', t('a.c'), fn('Hidden'));",
    "const re = /it's a 'regex'/g;",
  ].join('\n');
  assert.deepEqual(hardcodedIn(sample).sort(), ['Broken', 'Close', 'Hello there', 'Listed', 'Nope', 'Plan', 'Send', 'Sent {}', 'a long phrase here'].sort());
});

test('the server and the service worker carry every module the client imports', () => {
  const imported = new Set(CLIENT.flatMap((name) => [...source(name).matchAll(/from '\.\/([\w.]+)'/g)].map((m) => m[1])));
  assert.ok(imported.has('i18n.js'));
  const sw = source('sw.js');
  const shell = JSON.parse(/const SHELL = (\[[^\]]*\])/.exec(sw)[1].replace(/'/g, '"'));
  const rust = readFileSync(new URL('../../src/web.rs', import.meta.url), 'utf8');
  for (const module of imported) {
    assert.ok(shell.includes(module), `sw.js caches ${module}`);
    assert.ok(rust.includes(`include_bytes!("../web/${module}")`), `web.rs serves ${module}`);
  }
});

test('Spanish uses tú forms, never voseo', () => {
  const VOSEO = /\b(querés|tenés|podés|sabés|elegí|pegá|tocá|abrí|escribí|probá|usá|mirá|fijate|andá|decí|hacé|poné|volvé|cerrá|esperá|activá|agregá|seguí|vos)\b/iu;
  for (const [key, value] of Object.entries(CATALOGS.es)) {
    for (const text of forms(value)) assert.doesNotMatch(text, VOSEO, key);
  }
});

test('the language is Spanish when the phone’s starts with es, English otherwise, and a saved choice wins', () => {
  assert.equal(pickLanguage('auto', ['es-AR', 'en-US']), 'es');
  assert.equal(pickLanguage('auto', ['es']), 'es');
  assert.equal(pickLanguage('auto', 'es_MX'), 'es');
  assert.equal(pickLanguage('auto', ['en-US', 'es-AR']), 'en');
  assert.equal(pickLanguage('auto', ['fr']), 'en');
  assert.equal(pickLanguage('auto', ['et-EE']), 'en');
  assert.equal(pickLanguage('auto', []), 'en');
  assert.equal(pickLanguage('auto', undefined), 'en');
  assert.equal(pickLanguage('en', ['es-AR']), 'en');
  assert.equal(pickLanguage('es', ['fr']), 'es');
  // A saved value it doesn't know is no choice.
  assert.equal(pickLanguage('de', ['es-ES']), 'es');
  // The phone's languages, from its `navigator`.
  assert.deepEqual(phoneLanguages({ languages: ['es-AR', 'en'], language: 'es-AR' }), ['es-AR', 'en']);
  assert.deepEqual(phoneLanguages({ languages: [], language: 'es-CL' }), ['es-CL']);
  assert.deepEqual(phoneLanguages(undefined), []);
});

test('the choice is kept in the phone’s storage, and a storage that is missing or throws reads as automatic', () => {
  const items = {};
  const storage = { getItem: (k) => (k in items ? items[k] : null), setItem: (k, v) => { items[k] = String(v); }, removeItem: (k) => { delete items[k]; } };
  const use = () => storage;
  assert.equal(readChoice(use), 'auto');
  saveChoice(use, 'es');
  assert.deepEqual(items, { [CHOICE_KEY]: 'es' });
  assert.equal(readChoice(use), 'es');
  saveChoice(use, 'auto');
  assert.deepEqual(items, {});
  items[CHOICE_KEY] = 'klingon';
  assert.equal(readChoice(use), 'auto');
  // Private mode: the storage itself throws, reading or writing.
  const blocked = () => { throw new Error('SecurityError'); };
  assert.equal(readChoice(blocked), 'auto');
  assert.doesNotThrow(() => saveChoice(blocked, 'en'));
  const refusing = () => ({ getItem() { throw new Error('denied'); }, setItem() { throw new Error('QuotaExceededError'); }, removeItem() { throw new Error('denied'); } });
  assert.equal(readChoice(refusing), 'auto');
  assert.doesNotThrow(() => saveChoice(refusing, 'es'));
  assert.doesNotThrow(() => saveChoice(refusing, 'auto'));
  assert.equal(readChoice(() => undefined), 'auto');
});

// The Settings screen on a phone whose languages are `languages` and whose
// storage is `storage` (a function that may throw, as private mode's does).
async function settings({ languages = ['fr-FR'], storage } = {}) {
  const p = page({});
  await p.settle();
  p.view.leave();
  p.context.navigator = { languages };
  Object.defineProperty(p.context, 'localStorage', { configurable: true, get: storage });
  p.location.hash = '#/settings';
  p.context.route();
  await p.settle();
  const choices = () => p.screen.find((e) => e.attrs.role === 'radiogroup' && e.attrs['aria-labelledby'] === 'language');
  return Object.assign(p, {
    title: () => p.screen.find((e) => e.tag === 'h1').textContent,
    // Each choice, `✓` on the one chosen.
    choices: () => choices().children.map((li) => `${li.children[0].find((e) => e.tag === 'b').textContent}${li.children[0].attrs['aria-checked'] === 'true' ? ' ✓' : ''}`),
    choose: (id) => p.tap(choices().find((e) => e.attrs['data-key'] === `lang-${id}`)),
    lang: () => p.document.documentElement.lang,
  });
}

test('Settings offers the language; a choice redraws the screen at once, in place, and is kept on the phone', async () => {
  const items = {};
  const store = { getItem: (k) => (k in items ? items[k] : null), setItem: (k, v) => { items[k] = String(v); }, removeItem: (k) => { delete items[k]; } };
  try {
    const p = await settings({ storage: () => store });
    assert.equal(p.title(), 'Settings');
    assert.equal(p.screen.find((e) => e.attrs.id === 'language').textContent, 'Language');
    assert.deepEqual(p.choices(), ['Automatic ✓', 'English', 'Español']);
    const screen = p.screen;
    await p.choose('es');
    assert.equal(p.title(), 'Configuración');
    assert.deepEqual(p.choices(), ['Automático', 'English', 'Español ✓']);
    assert.equal(p.screen.find((e) => e.attrs.id === 'language').textContent, 'Idioma');
    assert.equal(p.screen.find((e) => e.className === 'back').attrs['aria-label'], 'Volver a la bandeja');
    assert.equal(p.lang(), 'es');
    assert.deepEqual(items, { 'gentle-shell.language': 'es' });
    // No reload: the same page, still on Settings.
    assert.equal(p.screen, screen);
    assert.equal(p.location.hash, '#/settings');
    await p.choose('en');
    assert.equal(p.title(), 'Settings');
    assert.deepEqual(p.choices(), ['Automatic', 'English ✓', 'Español']);
    assert.deepEqual(items, { 'gentle-shell.language': 'en' });
    // Automatic follows the phone: French is English.
    await p.choose('auto');
    assert.deepEqual(p.choices(), ['Automatic ✓', 'English', 'Español']);
    assert.equal(p.lang(), 'en');
    assert.deepEqual(items, {});
  } finally {
    setLanguage('en');
  }
});

test('a Spanish phone shows Spanish unless English was chosen, and a choice holds for the visit when the storage refuses it', async () => {
  try {
    let p = await settings({ languages: ['es-AR', 'en'], storage: () => null });
    p.context.applyLanguage();
    p.context.route();
    await p.settle();
    assert.equal(p.title(), 'Configuración');
    assert.deepEqual(p.choices(), ['Automático ✓', 'English', 'Español']);
    assert.equal(p.lang(), 'es');
    const blocked = () => { throw new Error('SecurityError'); };
    p = await settings({ languages: ['es-AR'], storage: blocked });
    p.context.applyLanguage();
    await p.choose('en');
    assert.equal(p.title(), 'Settings');
    assert.deepEqual(p.choices(), ['Automatic', 'English ✓', 'Español']);
    // Drawn again later in this visit, the choice still holds.
    p.context.applyLanguage();
    p.context.route();
    await p.settle();
    assert.equal(p.title(), 'Settings');
    const saved = await settings({ languages: ['es-AR'], storage: () => ({ getItem: () => 'en' }) });
    saved.context.applyLanguage();
    saved.context.route();
    await saved.settle();
    assert.equal(saved.title(), 'Settings');
  } finally {
    setLanguage('en');
  }
});

test('a text missing in Spanish falls back to English, never to its key', () => {
  const catalogs = { en: { 'a.b': 'Hello {name}', 'a.n': { one: '{n} file', other: '{n} files' } }, es: {} };
  assert.equal(translate(catalogs, 'es', 'a.b', { name: 'Ana' }), 'Hello Ana');
  assert.equal(translate(catalogs, 'es', 'a.n', { n: 2 }), '2 files');
  assert.equal(translate(catalogs, 'fr', 'a.b', { name: 'Ana' }), 'Hello Ana');
  // Missing everywhere: nothing, not the key nor `undefined`.
  assert.equal(translate(catalogs, 'es', 'a.gone'), '');
  // A parameter not given stays as written.
  assert.equal(translate(catalogs, 'en', 'a.b'), 'Hello {name}');
});

test('the helper fills named parameters and picks the plural form in both languages', () => {
  try {
    setLanguage('en');
    assert.equal(language(), 'en');
    assert.equal(t('count.sessions', { n: 1 }), '1 session');
    assert.equal(t('count.sessions', { n: 2 }), '2 sessions');
    assert.equal(t('count.sessions', { n: 0 }), '0 sessions');
    assert.equal(t('count.sessions', { n: 1234 }), '1,234 sessions');
    assert.equal(t('time.ago', { time: t('time.minutes', { n: 5 }) }), '5m ago');
    setLanguage('es');
    assert.equal(language(), 'es');
    assert.equal(t('count.sessions', { n: 1 }), '1 sesión');
    assert.equal(t('count.sessions', { n: 2 }), '2 sesiones');
    assert.equal(t('count.sessions', { n: 0 }), '0 sesiones');
    assert.equal(t('count.sessions', { n: 12345 }), '12.345 sesiones');
    assert.equal(locale(), 'es');
    // Numbers as the phone writes them when it speaks the language.
    setLanguage('es', ['es-MX', 'en']);
    assert.equal(locale(), 'es-MX');
    setLanguage('es', ['en-US']);
    assert.equal(locale(), 'es');
    setLanguage('es');
    assert.equal(t('time.ago', { time: t('time.minutes', { n: 5 }) }), 'hace 5 min');
    // A language it doesn't have is English.
    setLanguage('fr');
    assert.equal(language(), 'en');
  } finally {
    setLanguage('en');
  }
});
