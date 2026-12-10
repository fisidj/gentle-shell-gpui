// How the phone client turns the host server's answers into data or errors
// (`request` and `desktop` in app.js), run against a fake `fetch`:
// `node --test crates/server/web/tests/*.mjs`.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import * as i18n from '../i18n.js';

// app.js without its imports, exports and boot, as harness.mjs
// loads it, with its texts' helper in English; `request` and `desktop` are
// not exported.
const js = readFileSync(new URL('../app.js', import.meta.url), 'utf8')
  .replace(/^import .*$/gm, '')
  .replace(/^export /gm, '')
  .replace(/^if \(globalThis\.document\) boot\(\);\s*$/m, '');
const context = { ...i18n };
context.globalThis = context;
vm.runInContext(`${js}\n;globalThis.__t = { request, desktop };`, vm.createContext(context));
const { request, desktop } = context.__t;

// The host server answers every request with HTTP `status` and `body`; a
// body of `undefined` is not JSON.
function answer(status, body, statusText = { 200: 'OK', 500: 'Internal Server Error' }[status] || '') {
  context.fetch = async () => ({
    ok: status >= 200 && status < 300, status, statusText,
    json: async () => {
      if (body === undefined) throw new SyntaxError('Unexpected token < in JSON');
      return body;
    },
  });
}

// The extension's line for a Desktop request, as the host server passes it
// on with HTTP 200.
const line = (fields) => ({ schema: 'gentle-shell.desktop-rpc/v1', kind: 'response', requestId: 'web-desktop-1', ...fields });

// What a call threw: its message and code.
async function failure(call) {
  try {
    await call();
  } catch (error) {
    // An Error of app.js's own realm.
    assert.equal(Object.prototype.toString.call(error), '[object Error]', `${error} is an Error`);
    return { message: error.message, code: error.code };
  }
  assert.fail('the call did not throw');
}

test('a request the session’s extension refuses becomes an error with the extension’s message and code', async () => {
  answer(200, line({ ok: false, error: { code: 'unsupported_method', message: 'get_review_mode is not supported' } }));
  assert.deepEqual(await failure(() => desktop('m', 's', 'get_review_mode')), { message: 'get_review_mode is not supported', code: 'unsupported_method' });
  assert.deepEqual(await failure(() => request('api/desktop', { machine: 'm', session: 's', method: 'get_review_mode', params: {} })), { message: 'get_review_mode is not supported', code: 'unsupported_method' });
  // A code alone is the message too.
  answer(200, line({ ok: false, error: { code: 'not_found' } }));
  assert.deepEqual(await failure(() => desktop('m', 's', 'get_subagent_thread', { id: 'a1' })), { message: 'not_found', code: 'not_found' });
  // A refusal that says nothing names the answer.
  answer(200, line({ ok: false, error: {} }));
  assert.deepEqual(await failure(() => desktop('m', 's', 'list_agent_definitions')), { message: 'the host answered 200 OK', code: undefined });
  answer(200, line({ ok: false, error: [] }));
  assert.deepEqual(await failure(() => desktop('m', 's', 'list_agent_definitions')), { message: 'the host answered 200 OK', code: undefined });
});

test('a request the host server refuses keeps the server’s own text and no code', async () => {
  for (const [status, body, message] of [
    [403, { error: 'set_permission_mode is not offered to the phone' }, 'set_permission_mode is not offered to the phone'],
    [404, { error: 'no session s on m' }, 'no session s on m'],
    [502, { error: 'the session did not answer the request' }, 'the session did not answer the request'],
    [200, { error: 'the phone reads only the profiles' }, 'the phone reads only the profiles'],
    [500, undefined, 'the host answered 500 Internal Server Error'],
  ]) {
    answer(status, body);
    assert.deepEqual(await failure(() => desktop('m', 's', 'get_config', { store: 'settings' })), { message, code: undefined }, `${status} ${JSON.stringify(body)}`);
  }
  // Pi's own refusal of a command.
  answer(200, { type: 'response', command: 'prompt', success: false, error: 'Agent is already processing' });
  assert.deepEqual(await failure(() => request('api/command', { machine: 'm', session: 's', command: { type: 'prompt', message: 'hi' } })), { message: 'Agent is already processing', code: undefined });
});

test('a Desktop answer that is not ok and says no error names the method that failed', async () => {
  for (const error of [null, 0, '']) {
    answer(200, line({ ok: false, error }));
    assert.deepEqual(await failure(() => desktop('m', 's', 'get_review_mode')), { message: 'get_review_mode failed', code: undefined }, JSON.stringify(error));
  }
});

test('a Desktop answer that is ok gives its data', async () => {
  answer(200, line({ ok: true, data: { mode: 'yolo', default_mode: 'normal' } }));
  assert.deepEqual(await desktop('m', 's', 'get_permission_mode'), { mode: 'yolo', default_mode: 'normal' });
});

test('a refusal an owning server sends as text with HTTP 200 is marked refused, with its status; an HTTP error is not', async () => {
  const caught = async (call) => {
    try {
      await call();
    } catch (error) {
      return { message: error.message, status: error.status, refused: error.refused };
    }
    assert.fail('the call did not throw');
  };
  const work = { machine: 'm', botId: '0000000000000001', submissionId: 'w1', text: 'Review notes.' };
  answer(200, { error: 'could not save private bot assignment' });
  assert.deepEqual(await caught(() => request('api/bot-assignments', work)), { message: 'could not save private bot assignment', status: 200, refused: true });
  answer(501, { error: 'private bots are not available on this connection' });
  assert.deepEqual(await caught(() => request('api/bot-assignments', work)), { message: 'private bots are not available on this connection', status: 501, refused: false });
  answer(500, undefined);
  assert.deepEqual(await caught(() => request('api/bots?machine=m')), { message: 'the host answered 500 Internal Server Error', status: 500, refused: false });
});
