import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { lastToolCall, whatWasOpen } from '../lib/stuck.mjs';

const temp = () => mkdtempSync(join(tmpdir(), 'bench-stuck-'));
const jsonl = (list) => `${list.map((line) => JSON.stringify(line)).join('\n')}\n`;
const put = (folder, file, text) => { mkdirSync(join(folder, file, '..'), { recursive: true }); writeFileSync(join(folder, file), text); };

const claudeCalls = (at, id, name, input) => ({ type: 'assistant', timestamp: at, message: { content: [{ type: 'text', text: 'x' }, { type: 'tool_use', id, name, input }] } });
const claudeReturns = (at, id) => ({ type: 'user', timestamp: at, message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'x' }] } });
const codexCalls = (at, id, name, args) => ({ timestamp: at, type: 'response_item', payload: { type: 'function_call', name, arguments: args, call_id: id } });
const codexReturns = (at, id) => ({ timestamp: at, type: 'response_item', payload: { type: 'function_call_output', call_id: id, output: 'x' } });

test('the last call of Claude Code is found across its sessions, half a line at the end included', () => {
  const home = temp();
  put(home, 'projects/-app/one.jsonl', `${jsonl([claudeCalls('T01', 'a', 'Bash', { command: 'ls' }), claudeReturns('T02', 'a'), claudeCalls('T05', 'b', 'Bash', { command: 'ask-owner "?"' })])}{"type":"assis`);
  put(home, 'projects/-app/one/subagents/two.jsonl', jsonl([claudeCalls('T03', 'c', 'Read', {}), claudeReturns('T04', 'c')]));
  assert.deepEqual(lastToolCall(home), { tool: 'Bash', input: '{"command":"ask-owner \\"?\\""}', started_at: 'T05', returned_at: null });
});

test('the last call of Codex is found, whichever kind of tool it is', () => {
  const home = temp();
  put(home, 'sessions/2026/12/28/rollout.jsonl', jsonl([
    { timestamp: 'T00', type: 'session_meta', payload: { id: 'x' } },
    codexCalls('T01', 'a', 'exec_command', '{"cmd":"ls"}'), codexReturns('T02', 'a'),
    { timestamp: 'T03', type: 'response_item', payload: { type: 'custom_tool_call', name: 'apply_patch', input: 'a patch', call_id: 'b' } },
    { timestamp: 'T04', type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'b', output: 'x' } },
  ]));
  assert.deepEqual(lastToolCall(home), { tool: 'apply_patch', input: 'a patch', started_at: 'T03', returned_at: 'T04' });
  assert.equal(lastToolCall(join(home, 'nowhere')), null);
});

test('everything still open at the end is named with its time', () => {
  const work = temp();
  const agents = [{ name: 'owner-1', tool: 'claude-code' }, { name: 'owner-2', tool: 'codex' }];
  put(work, 'owner-1/claude-code/projects/x.jsonl', jsonl([claudeCalls('T01', 'a', 'Bash', {})]));
  put(work, 'owner-1/mail/question-1-7.json', JSON.stringify({ id: '1-7', question: 'Which name?', asked_at: 'T06' }));
  put(work, 'owner-1/mail/question-2-8.json', JSON.stringify({ id: '2-8', question: 'And then?', asked_at: 'T07' }));
  put(work, 'owner-1/mail/answer-1-7.json', '{}');
  put(work, 'owner-1/turn-2-hook.jsonl', jsonl([{ at: 'T03', result: 'started' }, { at: 'T04', result: 'blocked' }]));
  put(work, 'owner-1/turn-10-hook.jsonl', jsonl([{ at: 'T08', result: 'started' }]));
  put(work, 'owner-2/turn-1-hook.jsonl', jsonl([{ at: 'T03', result: 'started' }, { at: 'T04', result: 'landed' }]));
  put(work, 'model-calls.jsonl', jsonl([
    { at: '2026-12-28T10:00:00.000Z', agent: 'owner-2', ms: 1000, status: 200 },
    { at: '2026-12-28T10:05:00.000Z', agent: 'owner-2', ms: 90_000, status: null },
  ]));
  const line = (at, from) => ({ at, from, text: `${from} ${at}` });
  const claims = [{ task: 'T-1', by: 'owner-1', claimed_at: 'T02' }];
  const open = whatWasOpen({ work, agents, claims, talk: { 'the pod': [line('T01', 'owner-1'), line('T02', 'owner-2'), line('T03', 'owner-1'), line('T04', 'owner-1')], 'the notes file': [] } });

  const [one, two] = open.agents;
  assert.deepEqual([one.last_tool_call.returned_at, one.last_model_call], [null, null]);
  assert.deepEqual(one.open_questions, [{ question: 'And then?', asked_at: 'T07' }]);
  assert.equal(one.finish_check_open_since, 'T08');
  assert.deepEqual([two.last_tool_call, two.open_questions, two.finish_check_open_since], [null, [], null]);
  assert.deepEqual(two.last_model_call, { started_at: '2026-12-28T10:05:00.000Z', ended_at: '2026-12-28T10:06:30.000Z', status: null });
  assert.deepEqual(open.unanswered.map((said) => [said.place, said.at]), [['the pod', 'T03'], ['the pod', 'T04']]);
  assert.deepEqual(open.open_claims, claims);
});

test('an agent without a model leaves nothing to read', () => {
  const work = temp();
  mkdirSync(join(work, 'owner-1'));
  const { agents, unanswered } = whatWasOpen({ work, agents: [{ name: 'owner-1', tool: 'codex' }], talk: {}, claims: [] });
  assert.deepEqual([agents[0].last_tool_call, agents[0].last_model_call, unanswered], [null, null, []]);
});
