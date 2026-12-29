import {
  describe, expect, jest, test,
} from '@jest/globals';
import {
  mkdirSync, mkdtempSync, rmSync, writeFileSync,
} from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import {
  claudeTurnUsage, codexRolloutTurnUsage, codexTurnUsage, createTurnUsageReporter, dshRequest, opencodeRequest,
  reportableModel, sumRequests, turnOutcomeOf, wakeReason,
} from '../src/lib/turn-usage.js';

const lines = (...rows) => rows.map((row) => JSON.stringify(row)).join('\n');

describe('a Claude Code run', () => {
  const delta = (input, cacheRead, cacheWrite, output) => ({
    type: 'stream_event',
    event: {
      type: 'message_delta',
      usage: {
        input_tokens: input, cache_read_input_tokens: cacheRead, cache_creation_input_tokens: cacheWrite, output_tokens: output,
      },
    },
  });
  const assistant = (...content) => ({ type: 'assistant', message: { content } });
  // The numbers of a real run on 2.1.358 that started one subagent.
  const result = {
    type: 'result',
    usage: {
      input_tokens: 4, cache_read_input_tokens: 9321, cache_creation_input_tokens: 4249, output_tokens: 141,
    },
    modelUsage: { m: { inputTokens: 6, cacheReadInputTokens: 9321, cacheCreationInputTokens: 9147, outputTokens: 145 } },
  };

  test('sums its own requests, once each, and says it started a subagent', () => {
    const call = { type: 'tool_use', id: 't1', name: 'Agent' };
    expect(claudeTurnUsage(lines(
      assistant(call), assistant(call), delta(2, 2715, 3891, 137), delta(2, 6606, 358, 4), result,
    ))).toEqual({
      requests: 2, input: 4, cacheRead: 9321, cacheWrite: 4249, output: 141, toolCalls: 1, subagents: true, compacted: false,
    });
  });

  test('without partial messages the result event counts, with the number of requests unknown', () => {
    expect(claudeTurnUsage(lines(result))).toEqual({
      requests: null, input: 4, cacheRead: 9321, cacheWrite: 4249, output: 141, toolCalls: 0, subagents: false, compacted: false,
    });
  });

  test('a run that names no usage gives no counts, not zeros', () => {
    expect(claudeTurnUsage('not json\n{"type":"system"}')).toEqual({ toolCalls: 0, subagents: false, compacted: null });
  });

  test('requests that do not add up to the result leave the tokens unknown', () => {
    expect(claudeTurnUsage(lines(delta(2, 100, 5, 10), result))).toEqual({ toolCalls: 0, subagents: false, compacted: false });
  });

  test('a compaction is flagged, because its own request is in no count', () => {
    const boundary = { type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'auto' } };
    expect(claudeTurnUsage(lines(boundary, delta(4, 9321, 4249, 141), result))).toMatchObject({ requests: 1, compacted: true });
    expect(claudeTurnUsage(lines(boundary))).toMatchObject({ compacted: true });
  });
});

describe('a Codex rollout', () => {
  const T0 = Date.parse('2026-12-28T10:00:00Z');
  const at = (seconds) => new Date(T0 + seconds * 1000).toISOString();
  const usage = (input, cached, written, output) => ({
    input_tokens: input, cached_input_tokens: cached, ...(written === null ? {} : { cache_write_input_tokens: written }),
    output_tokens: output,
  });
  const counted = (seconds, total, last) => ({
    timestamp: at(seconds), type: 'event_msg',
    payload: { type: 'token_count', info: { total_token_usage: usage(total, 0, 0, 0), last_token_usage: last } },
  });
  const recorded = (seconds, id, value) => ({
    timestamp: at(seconds), type: 'token_usage_record', payload: { response_id: id, usage: value },
  });

  test('counts only this turn, and takes the cached and written parts out of the input', () => {
    const text = lines(
      recorded(-60, 'old', usage(9000, 0, 0, 900)),
      recorded(1, 'a', usage(1000, 600, 100, 20)), counted(1, 10000, usage(1000, 600, 100, 20)),
      recorded(2, 'b', usage(1200, 1100, 0, 30)), counted(2, 11200, usage(1200, 1100, 0, 30)),
    );
    expect(codexTurnUsage(text, T0)).toEqual({
      complete: true, compacted: false, tokens: { requests: 2, input: 400, cacheRead: 1700, cacheWrite: 100, output: 50 },
    });
  });

  test('an older version\'s repeated count is one request, and its missing write count is unknown', () => {
    const text = lines(
      counted(-60, 9000, usage(9000, 0, null, 900)),
      counted(1, 9000, usage(9000, 0, null, 900)), // written again as the turn starts
      counted(2, 10000, usage(1000, 600, null, 20)), counted(3, 10000, usage(1000, 600, null, 20)),
    );
    expect(codexTurnUsage(text, T0).tokens).toEqual({
      requests: 1, input: 400, cacheRead: 600, cacheWrite: null, output: 20,
    });
  });

  test('a compaction counts only in its own turn', () => {
    const compacted = (seconds) => ({ timestamp: at(seconds), type: 'compacted', payload: { message: '' } });
    expect(codexTurnUsage(lines(compacted(-60), recorded(1, 'a', usage(1, 0, 0, 1))), T0).compacted).toBe(false);
    expect(codexTurnUsage(lines(recorded(-60, 'a', usage(1, 0, 0, 1)), compacted(1)), T0).compacted).toBe(true);
  });

  test('reads further back when the tail starts inside the turn, and gives up rather than undercount', () => {
    const codexHome = mkdtempSync(join(tmpdir(), 'codex-usage-'));
    try {
      const day = join(codexHome, 'sessions', '2026', '12', '28');
      mkdirSync(day, { recursive: true });
      const text = lines(
        recorded(-1, 'old', usage(1, 0, 0, 1)), recorded(1, 'a', usage(10, 0, 0, 1)), recorded(2, 'b', usage(20, 0, 0, 2)),
      );
      writeFileSync(join(day, 'rollout-2026-12-28T10-00-00-sid.jsonl'), text);
      const read = (reads, sessionId = 'sid') => codexRolloutTurnUsage({
        codexHome, sessionId, sinceMs: T0, reads,
      });
      const lastRow = text.length - text.lastIndexOf('\n');
      expect(read([lastRow, text.length])).toMatchObject({ requests: 2, input: 30 });
      expect(read([lastRow])).toBeNull();
      expect(read([lastRow], 'another')).toBeNull();
    } finally {
      rmSync(codexHome, { recursive: true, force: true });
    }
  });
});

test('one request without a count leaves the turn\'s sum of it unknown', () => {
  expect(sumRequests([
    dshRequest({ inputTokens: 5, cacheReadTokens: 7, outputTokens: 1 }),
    dshRequest({ inputTokens: 5, outputTokens: 2 }),
  ])).toEqual({ requests: 2, input: 10, cacheRead: null, cacheWrite: null, output: 3 });
  expect(sumRequests([])).toBeNull();
});

test('an OpenCode step\'s output holds its reasoning once, whichever way its version counts it', () => {
  const cache = { read: 50, write: 5 };
  // 1.3 (inside output) and 1.19 (apart from it), the same step.
  expect(opencodeRequest({ total: 95, input: 10, output: 30, reasoning: 12, cache }).output).toBe(30);
  expect(opencodeRequest({ total: 95, input: 10, output: 18, reasoning: 12, cache }).output).toBe(30);
  expect(opencodeRequest({ input: 10, output: 18, reasoning: 12, cache }).output).toBeNull();
  expect(opencodeRequest({ input: 10, output: 18, reasoning: 0, cache }))
    .toEqual({ input: 10, cacheRead: 50, cacheWrite: 5, output: 18 });
});

test('a model id that carries an account, or isn\'t one, is left out', () => {
  expect(reportableModel('claude-opus-5-5[1m]')).toBe('claude-opus-5-5[1m]');
  expect(reportableModel('openai/gpt-6.1-sol')).toBe('openai/gpt-6.1-sol');
  expect(reportableModel('arn:aws:bedrock:us-east-1:123:x/y')).toBeNull();
  expect(reportableModel('projects/acme/models/m')).toBeNull();
  expect(reportableModel('a model')).toBeNull();
});

test('a batch is named by its events when they are all one type', () => {
  expect(wakeReason({ type: 'chat.mention' })).toBe('chat.mention');
  expect(wakeReason({ type: 'inbox.batch', turnEvents: [{ type: 'heartbeat' }, { type: 'heartbeat' }] })).toBe('heartbeat');
  expect(wakeReason({ type: 'inbox.batch', turnEvents: [{ type: 'heartbeat' }, { type: 'chat.mention' }] })).toBe('inbox.batch');
});

test.each([
  [{ posted: true, toolCalls: null }, 'posted'],
  [{ posted: true, failed: true }, 'posted'],
  [{ failed: true, toolCalls: 3 }, 'failed'],
  [{ posted: false, toolCalls: 2 }, 'worked'],
  [{ posted: false, toolCalls: 0 }, 'nothing'],
  [{ posted: false, toolCalls: null }, 'unknown'],
  [{ posted: null, toolCalls: 2 }, 'unknown'],
])('%j is %s', (turn, outcome) => {
  expect(turnOutcomeOf(turn)).toBe(outcome);
});

describe('the reporter', () => {
  const begin = (post) => createTurnUsageReporter({ client: { post }, adapter: 'claude' });
  const event = { type: 'chat.mention' };

  test('sends one turn once, with its unknown counts as null', async () => {
    const post = jest.fn().mockResolvedValue({});
    const turn = begin(post).begin({ event, podId: 'p', model: 'm', resumed: true });
    turn.ran({ text: 'the reply', turnUsage: { input: 0, cacheRead: 5, toolCalls: 0 } });
    await turn.settled({ posted: false });
    await turn.settled({ failed: true });
    expect(post.mock.calls).toEqual([['/api/agents/runtime/turn-usage', {
      podId: 'p', adapter: 'claude', model: 'm', wake: 'chat.mention', events: 1, resumed: true,
      input: 0, cacheRead: 5, cacheWrite: null, output: null, requests: null, toolCalls: 0, subagents: null,
      compacted: null,
      outcome: 'nothing',
    }]]);
  });

  test('a failed send never throws; only a 404 stops the sends', async () => {
    const post = jest.fn().mockRejectedValueOnce(Object.assign(new Error('x'), { status: 503 }))
      .mockRejectedValueOnce(Object.assign(new Error('x'), { status: 404 }));
    const reporter = begin(post);
    const send = () => reporter.begin({ event, podId: 'p' }).settled({ failed: true });
    expect([await send(), await send(), await send()]).toEqual([false, false, false]);
    expect(post).toHaveBeenCalledTimes(2);
  });

  test('stops once the server says the owner has product usage off', async () => {
    const post = jest.fn().mockResolvedValueOnce({ recorded: true })
      .mockResolvedValue({ recorded: false, code: 'turn_usage_off' });
    const reporter = begin(post);
    const send = () => reporter.begin({ event, podId: 'p' }).settled();
    expect([await send(), await send(), await send()]).toEqual([true, false, false]);
    expect(post).toHaveBeenCalledTimes(2);
  });
});
