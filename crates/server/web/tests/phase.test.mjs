// The working line's phase, a port of gentle_core::gentle_state::infer_phase:
// `node --test crates/server/web/tests/*.mjs`.
import test from 'node:test';
import assert from 'node:assert/strict';
import { phaseOf } from '../app.js';

// Mirrors every case of the Rust test `phase_inference_follows_tool_activity`
// (crates/core/src/gentle_state.rs): a case added there is added here.
test('phase inference follows tool activity, as the desktop infers it', () => {
  assert.equal(phaseOf('read', {}), 'exploring');
  assert.equal(phaseOf('edit', { path: 'odd/tasks/x.md' }), 'planning');
  assert.equal(phaseOf('edit', { path: 'src/a.rs' }), 'implementing');
  assert.equal(phaseOf('bash', { command: 'cargo test -p app' }), 'checking');
  assert.equal(phaseOf('bash', { command: 'git status && rg foo | head' }), 'exploring');
  assert.equal(phaseOf('bash', { command: 'cd crates && CI=1 npm test 2>&1' }), 'checking');
  assert.equal(phaseOf('bash', { command: 'rm -rf target' }), null);
  assert.equal(phaseOf('bash', { command: "echo 'a && cargo test'" }), null);
  assert.equal(phaseOf('subagent_run', { agent: 'gentle-ai-verify' }), 'checking');
  assert.equal(phaseOf('subagent_run', { agent: 'review-risk' }), null);
  // A name every object answers to is no agent of ours.
  for (const agent of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) assert.equal(phaseOf('subagent_run', { agent }), null, agent);
  assert.equal(phaseOf('gentle_odd_phase', { phase: 'closing' }), 'closing');
  assert.equal(phaseOf('mystery', {}), null);
});
