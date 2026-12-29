import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { crashedRuns, whyLost } from '../lib/lost.mjs';

const at = (second) => new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();
const turn = (more = {}) => ({ at: at(30), event: 'turn_ended', agent: 'owner-1', exit: 1, timed_out: false, ...more });
const call = (more = {}) => ({ at: at(10), ms: 1000, agent: 'owner-1', status: 200, ...more });

function lost(events, calls) {
  const work = mkdtempSync(join(tmpdir(), 'bench-lost-'));
  const write = (name, lines) => writeFileSync(join(work, name), lines.map((line) => `${JSON.stringify(line)}\n`).join(''));
  write('runner.jsonl', events);
  if (calls) write('model-calls.jsonl', calls);
  return whyLost(work);
}

test('an agent that the model service stopped makes the run lost', () => {
  for (const fault of [{ status: 529 }, { status: 429 }, { status: null }, { broke_off: 'socket hang up' }, { status: 400, error: 'Your credit balance is too low to access the API.' }]) {
    assert.equal(lost([turn()], [call(), call({ at: at(12), ...fault })]), 'model_service_error', JSON.stringify(fault));
  }
});

test('a run counts when the service was not the reason', () => {
  const fault = call({ at: at(12), status: 529 });
  assert.equal(lost([turn({ exit: 0 })], [fault]), null, 'the agent finished anyway');
  assert.equal(lost([turn({ timed_out: true })], [fault]), null, 'the time was up');
  assert.equal(lost([turn()], [fault, call({ at: at(20) })]), null, 'the service was back');
  assert.equal(lost([turn()], [call(), { ...fault, agent: 'owner-2' }]), null, 'the other agent had the fault');
  assert.equal(lost([turn()], [call(), call({ at: at(40), status: 529 })]), null, 'it came after the agent had stopped');
  assert.equal(lost([turn()], [call({ status: 400, error: 'prompt is too long' })]), null, 'the call was wrong');
  assert.equal(lost([turn()], [call({ status: 400, ms: undefined, refused: 'the cap could be passed' })]), null, 'our own proxy refused it');
  assert.equal(lost([turn()]), null, 'no model was called');
});

test('a failed download makes the run lost', () => {
  assert.equal(lost([{ at: at(1), event: 'download_failed', message: 'x' }]), 'image_download');
});

test('only a machine that went away counts as a crash, and only without sealed results', () => {
  const gone = { run: 'a', messages: ['The hosted runner lost communication with the server.'] };
  assert.deepEqual(crashedRuns([gone, { run: 'b', messages: ['The operation was canceled.'] }], []), ['a']);
  assert.deepEqual(crashedRuns([gone], ['a']), []);
});
