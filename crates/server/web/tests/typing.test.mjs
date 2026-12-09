// Typing in the composer leaves the transcript above as it is: no redraw, no
// scroll, and the field never folded to one line to be measured while text
// only grows. Driven through the same fake page and host as the other
// screens (harness.mjs): `node --test crates/server/web/tests/*.mjs`.
import test from 'node:test';
import assert from 'node:assert/strict';
import { page, MODELS } from './harness.mjs';

const INHERITED = { kind: 'inherited', profile: null, origin: null };

async function conversation() {
  const p = page({ model: MODELS.mythos, binding: INHERITED });
  p.snapshot({ state: { model: MODELS.opus }, messages: [
    { role: 'user', content: 'The question of before' },
    { role: 'assistant', content: [{ type: 'text', text: 'An answer.' }] },
    { role: 'user', content: 'The question of now' },
  ] });
  await p.settle();
  return p;
}

// The transcript's scroll writes and the field's heights, as they are set.
function watch(p) {
  const tx = p.screen.find((e) => e.className === 'tx');
  const field = p.field();
  const seen = { scrolls: [], heights: [] };
  let top = 900;
  Object.defineProperty(tx, 'scrollTop', { configurable: true, get: () => top, set: (v) => { seen.scrolls.push(v); top = v; } });
  let height = field.style.height ?? '';
  field.style = { get height() { return height; }, set height(v) { seen.heights.push(v); height = v; } };
  return { tx, seen };
}
const press = async (p, value) => {
  p.type(value);
  for (const fn of p.field().listeners.input) fn({ target: p.field() });
  await p.settle();
};

test('typing ten characters on one line redraws nothing above, scrolls nothing and never folds the field', async () => {
  const p = await conversation();
  Object.defineProperty(p.field(), 'scrollHeight', { value: 28, configurable: true });
  const { tx, seen } = watch(p);
  const before = [...tx.children];
  const drawn = tx.children.map((e) => e.children.slice());
  const text = 'Fix it now';
  for (let i = 1; i <= text.length; i++) await press(p, text.slice(0, i));
  assert.equal(p.field().value, 'Fix it now');
  assert.deepEqual(seen.scrolls, [], 'the transcript is not scrolled');
  assert.deepEqual(seen.heights, ['28px'], 'the field is set to its text once and never folded');
  assert.deepEqual(tx.children, before, 'the transcript keeps its nodes');
  assert.deepEqual(tx.children.map((e) => e.children.slice()), drawn);
});

test('a new line grows the field to its text; text taken out measures it anew and the transcript keeps its place', async () => {
  const p = await conversation();
  let need = 28;
  Object.defineProperty(p.field(), 'scrollHeight', { configurable: true, get: () => need });
  const { tx, seen } = watch(p);
  await press(p, 'one');
  need = 52;
  await press(p, 'one\ntwo');
  assert.deepEqual(seen.heights, ['28px', '52px']);
  need = 28;
  await press(p, 'one');
  assert.deepEqual(seen.heights, ['28px', '52px', 'auto', '28px']);
  assert.equal(tx.scrollTop, 900);
  assert.deepEqual(seen.scrolls, []);
});
