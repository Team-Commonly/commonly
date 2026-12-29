/**
 * What a turn cost, in numbers: the tokens every model request in the turn
 * used, split by the cache, and what the turn came to.
 *
 * A harness counts these four ways, so each adapter hands its own numbers to
 * one of the readers below and gets one shape back:
 *
 *   input       tokens the model read fresh, neither from the cache nor into it
 *   cacheRead   tokens read from the prompt cache
 *   cacheWrite  tokens written to it
 *   output      tokens the model wrote, its reasoning included
 *
 * The three input counts never overlap, so their sum is the prompt. Codex and
 * OpenCode need that made true: Codex counts the cached part inside its input,
 * and OpenCode counts reasoning apart from its output.
 *
 * Each count is null when the harness didn't say, never zero, and one request
 * without a count makes the turn's sum of it null: a sum that skips a request
 * reads as a cheaper turn than it was. A request with an empty prompt is one the
 * harness got no count for (pi starts every message at zeros), not a free one. A
 * harness with no reader here reports no
 * tokens at all.
 */
import {
  closeSync, fstatSync, openSync, readSync,
} from 'fs';
import { codexHomeFor, codexRolloutPath } from './session-recycle.js';

const FIELDS = ['input', 'cacheRead', 'cacheWrite', 'output'];
// The server refuses a larger count (backend/routes/agentsRuntime.ts).
export const MAX_COUNT = 2_000_000_000;

const count = (value) => (Number.isInteger(value) && value >= 0 && value <= MAX_COUNT ? value : null);
const parse = (line) => {
  try { return JSON.parse(line); } catch { return null; }
};

const uncounted = (request) => ['input', 'cacheRead', 'cacheWrite'].every((field) => request[field] === 0);

/** The turn's total over its requests, or null when none was seen. */
export const sumRequests = (requests) => {
  if (!requests.length) return null;
  const total = { requests: requests.length };
  for (const field of FIELDS) {
    const values = requests.map((request) => (uncounted(request) ? null : count(request[field])));
    total[field] = values.includes(null) ? null : count(values.reduce((sum, value) => sum + value, 0));
  }
  return total;
};

const claudeRequest = (usage) => ({
  input: usage.input_tokens,
  cacheRead: usage.cache_read_input_tokens,
  cacheWrite: usage.cache_creation_input_tokens,
  output: usage.output_tokens,
});

// The tools that start a subagent, by Claude Code's current and earlier name.
const CLAUDE_SUBAGENT_TOOLS = new Set(['Agent', 'Task']);

/**
 * A Claude Code stream-json run (measured on 2.1.358). Each request ends in one
 * `message_delta` with that request's final usage, so the run's own requests
 * are summed from those. Its `result` event is the fallback, for a stream
 * without partial messages, and the check on the sum: when the two differ, a
 * request is missing from one of them and the tokens are unknown. `modelUsage` on that event is not read: a resumed
 * session's counts every earlier turn again.
 *
 * A subagent's requests are in neither, and nor is the request that compacts
 * the session. `subagents` and `compacted` say the run had one, so a reader can
 * tell the numbers are short. `compacted` is false only for a run that reached
 * its result: a cut-off stream may have lost the line that says so.
 */
export const claudeTurnUsage = (stdout) => {
  const requests = [];
  const calls = new Set();
  const results = [];
  let subagents = false;
  let compacted = null;
  for (const line of String(stdout || '').split('\n')) {
    const event = parse(line);
    if (!event || event.parent_tool_use_id) continue;
    if (event.type === 'stream_event' && event.event?.type === 'message_delta' && event.event.usage) {
      requests.push(claudeRequest(event.event.usage));
    } else if (event.type === 'system' && event.subtype === 'compact_boundary') {
      compacted = true;
    } else if (event.type === 'result') {
      compacted ??= false;
      if (event.usage) results.push(claudeRequest(event.usage));
    } else if (event.type === 'assistant' && Array.isArray(event.message?.content)) {
      for (const block of event.message.content) {
        if (block?.type !== 'tool_use') continue;
        calls.add(block.id);
        if (CLAUDE_SUBAGENT_TOOLS.has(block.name)) subagents = true;
      }
    }
  }
  let tokens = sumRequests(requests);
  const totals = sumRequests(results);
  if (tokens && totals && FIELDS.some((field) => tokens[field] !== totals[field])) tokens = null;
  // A result covers the requests before it, so how many there were is unknown.
  else if (!tokens && totals) tokens = { ...totals, requests: null };
  return { ...(tokens || {}), toolCalls: calls.size, subagents, compacted };
};

// Codex counts the cached and the written part inside `input_tokens`.
const codexRequest = (usage) => {
  const input = count(usage?.input_tokens);
  const cacheRead = count(usage?.cached_input_tokens);
  const cacheWrite = count(usage?.cache_write_input_tokens);
  // Without a write count (an older Codex), any written part stays in `input`
  // and `cacheWrite` is null, which tells a reader so.
  const fresh = input === null || cacheRead === null ? null : input - cacheRead - (cacheWrite ?? 0);
  return {
    input: fresh, cacheRead, cacheWrite, output: count(usage?.output_tokens),
  };
};

/**
 * One turn's requests out of a Codex rollout, which holds the whole session:
 * the records stamped at or after `sinceMs`. Newer versions write a
 * `token_usage_record` per request. Older ones have only `token_count`, which
 * is written again with nothing new, so one whose running total hasn't moved is
 * skipped. `compacted` is whether the turn compacted the session. `complete` is
 * false when `text` starts after `sinceMs`, so some of the turn may be missing
 * from it.
 */
export const codexTurnUsage = (text, sinceMs) => {
  const records = new Map();
  const counted = [];
  let total = null;
  let complete = false;
  let compacted = false;
  for (const line of String(text || '').split('\n')) {
    const row = parse(line);
    const at = Date.parse(row?.timestamp);
    if (!Number.isFinite(at)) continue;
    const inTurn = at >= sinceMs;
    if (!inTurn) complete = true;
    if (row.type === 'compacted' && inTurn) {
      compacted = true;
    } else if (row.type === 'token_usage_record' && inTurn) {
      records.set(row.payload?.response_id || `row-${records.size}`, codexRequest(row.payload?.usage));
    } else if (row.payload?.type === 'token_count' && row.payload.info) {
      const running = JSON.stringify(row.payload.info.total_token_usage ?? null);
      if (inTurn && running !== total) counted.push(codexRequest(row.payload.info.last_token_usage));
      total = running;
    }
  }
  return { tokens: sumRequests(records.size ? [...records.values()] : counted), complete, compacted };
};

// A turn's own records sit at the end of the rollout. Most fit in the first
// read; a long turn gets a larger one, and past the last it stays unknown.
const ROLLOUT_READS = [4 * 1024 * 1024, 64 * 1024 * 1024];

/** The tokens of the turn that began at `sinceMs` and whether it compacted, or null when it can't all be read. */
export const codexRolloutTurnUsage = ({
  codexHome = codexHomeFor(), sessionId, sinceMs, reads = ROLLOUT_READS,
}) => {
  let fd = null;
  try {
    const file = codexRolloutPath({ codexHome, sessionId });
    if (!file) return null;
    fd = openSync(file, 'r');
    const { size } = fstatSync(fd);
    for (const limit of reads) {
      const length = Math.min(size, limit);
      const buffer = Buffer.alloc(length);
      readSync(fd, buffer, 0, length, size - length);
      const { tokens, complete, compacted } = codexTurnUsage(buffer.toString('utf8'), sinceMs);
      if (complete || length === size) return { ...tokens, compacted };
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== null) closeSync(fd);
  }
};

/** Items on Codex's own stream that are a tool at work. */
export const CODEX_TOOL_ITEMS = new Set(['command_execution', 'file_change', 'mcp_tool_call', 'web_search']);

/** One pi assistant message's usage. Its input leaves the cache out already, and pi starts each count at 0. */
export const piRequest = (usage) => ({
  input: usage?.input, cacheRead: usage?.cacheRead, cacheWrite: usage?.cacheWrite, output: usage?.output,
});

/** One dsh step's usage. Its input leaves the cache out already. */
export const dshRequest = (usage) => ({
  input: usage?.inputTokens,
  cacheRead: usage?.cacheReadTokens,
  cacheWrite: usage?.cacheWriteTokens,
  output: usage?.outputTokens,
});

/**
 * One OpenCode step's tokens. Whether `output` holds the reasoning depends on
 * the version (it does in 1.0 to 1.3, and doesn't in 1.19 or 2.x), and the tokens don't
 * say which. A `total`, where a version prints one, settles it: the output is
 * what the prompt leaves of it. Without one, the output is known only when
 * there was no reasoning. OpenCode itself writes 0 for a count its provider
 * left out, so a zero here can be one.
 */
export const opencodeRequest = (tokens) => {
  const input = count(tokens?.input);
  const cacheRead = count(tokens?.cache?.read);
  const cacheWrite = count(tokens?.cache?.write);
  const total = count(tokens?.total);
  let output = null;
  if (total !== null && input !== null && cacheRead !== null && cacheWrite !== null) {
    output = count(total - input - cacheRead - cacheWrite);
  } else if (total === null && tokens?.reasoning === 0) output = count(tokens?.output);
  return { input, cacheRead, cacheWrite, output };
};

// A model id is a short name. An ARN or a cloud resource path carries the
// account or project it runs in, so it is left out (as in reply-receipt.js).
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/@[\]-]{0,99}$/;
export const reportableModel = (model) => (typeof model === 'string' && MODEL.test(model)
  && !/^arn:|(^|\/)projects\//i.test(model) ? model : null);

const WAKE = /^[a-z][a-z0-9._-]{0,39}$/;

/** What woke the turn: the one type its events share, or `inbox.batch` for a mix. */
export const wakeReason = (event) => {
  const types = new Set((Array.isArray(event?.turnEvents) && event.turnEvents.length
    ? event.turnEvents : [event]).map((item) => item?.type));
  const [type] = types;
  const reason = types.size === 1 ? type : 'inbox.batch';
  return typeof reason === 'string' && WAKE.test(reason) ? reason : 'other';
};

/**
 * What the turn came to. `posted` is null when the wrapper couldn't look at the
 * pod, and `toolCalls` when the harness doesn't say; either leaves the outcome
 * unknown unless the other settles it.
 */
export const turnOutcomeOf = ({ failed = false, posted = null, toolCalls = null }) => {
  if (posted === true) return 'posted';
  if (failed) return 'failed';
  if (posted === null || toolCalls === null) return 'unknown';
  return toolCalls > 0 ? 'worked' : 'nothing';
};

/**
 * Sends each turn's numbers once (POST /api/agents/runtime/turn-usage), one at
 * a time and never awaited by the turn, and only once the server has said the
 * agent's owner agreed to it. The question names the pod and nothing else. A
 * turn that ends before the yes isn't counted, and a question that failed is
 * asked again at the next turn. A send that fails is dropped: a missing row
 * reads as missing, and a turn is never held or failed for its count. After a
 * no, or from an instance with no such route (404), nothing more is asked or
 * sent.
 */
export const createTurnUsageReporter = ({ client, adapter }) => {
  const path = '/api/agents/runtime/turn-usage';
  let stopped = false;
  let queue = Promise.resolve();
  const agreed = new Set(); // Pods the server said yes for: who decides can differ by pod.
  const asking = new Set();
  const ask = async (podId) => {
    if (stopped || agreed.has(podId) || asking.has(podId)) return;
    asking.add(podId);
    try {
      const answer = await client.get(path, { podId });
      if (answer?.recording === true) agreed.add(podId);
      else if (answer?.recording === false) stopped = true;
    } catch (error) {
      if (error?.status === 404) stopped = true;
    } finally {
      asking.delete(podId);
    }
  };
  const send = async (body) => {
    if (stopped) return false;
    try {
      const answer = await client.post(path, body);
      // The agent's owner has turned it off, so send no more.
      if (answer?.recorded === false) stopped = true;
      return !stopped;
    } catch (error) {
      if (error?.status === 404) stopped = true;
      return false;
    }
  };
  return {
    /** One turn: asks first if it has to. Only the first `settled` sends. */
    begin({ event, podId, model = null, sessionId = null }) {
      ask(String(podId));
      let result = null;
      let done = false;
      return {
        ran(value) { result = value; },
        settled({ failed = false, posted = null } = {}) {
          if (done) return queue;
          done = true;
          if (stopped || !agreed.has(String(podId))) return queue;
          const usage = result?.turnUsage || {};
          // An adapter that starts fresh returns another id, or none.
          const ranIn = result ? result.newSessionId : sessionId;
          const toolCalls = count(usage.toolCalls);
          const body = {
            podId: String(podId),
            adapter,
            model: reportableModel(result?.stats?.model) || reportableModel(model),
            wake: wakeReason(event),
            events: Math.max(1, event?.turnEvents?.length || 1),
            resumed: Boolean(sessionId) && ranIn === sessionId,
            input: count(usage.input),
            cacheRead: count(usage.cacheRead),
            cacheWrite: count(usage.cacheWrite),
            output: count(usage.output),
            requests: count(usage.requests),
            toolCalls,
            subagents: typeof usage.subagents === 'boolean' ? usage.subagents : null,
            compacted: typeof usage.compacted === 'boolean' ? usage.compacted : null,
            outcome: turnOutcomeOf({ failed, posted, toolCalls }),
          };
          queue = queue.then(() => send(body));
          return queue;
        },
      };
    },
  };
};
