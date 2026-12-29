// What each agent was busy with or waiting for when its run ended, from logs
// alone and the same way in every arm. It says why a run took all its time. It
// decides nothing.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

// Agents without a model leave no transcript and no list of model calls.
const linesOf = (file) => (existsSync(file) ? readFileSync(file, 'utf8') : '').split('\n').flatMap((line) => {
  try {
    return line ? [JSON.parse(line)] : [];
  } catch {
    // The tool was stopped while it wrote this line.
    return [];
  }
});
const latest = (list) => list.reduce((last, one) => (last && last.at > one.at ? last : one), null);

// One line of a tool's own transcript, as calls that started and calls that
// returned. Claude Code writes messages with parts. Codex writes one item per
// line, for its built-in tools and for a layer's tools alike.
function callsIn({ timestamp: at, message, payload }) {
  if (Array.isArray(message?.content)) {
    return message.content.flatMap((part) => {
      if (part.type === 'tool_use') return [{ id: part.id, at, tool: part.name, input: JSON.stringify(part.input) }];
      return part.type === 'tool_result' ? [{ id: part.tool_use_id, at, returned: true }] : [];
    });
  }
  if (payload?.type?.endsWith('_call_output')) return [{ id: payload.call_id, at, returned: true }];
  if (payload?.type?.endsWith('_call')) return [{ id: payload.call_id, at, tool: payload.name ?? payload.type, input: payload.arguments ?? payload.input ?? JSON.stringify(payload.action) }];
  return [];
}

// The last tool call an agent started, and when it returned, or null if it
// never did. home is the tool's own folder.
export function lastToolCall(home) {
  if (!existsSync(home)) return null;
  const files = readdirSync(home, { recursive: true }).filter((name) => name.endsWith('.jsonl'));
  const seen = files.flatMap((name) => linesOf(join(home, name))).flatMap(callsIn);
  const last = latest(seen.filter((call) => !call.returned));
  if (!last) return null;
  const returned = seen.find((call) => call.returned && call.id === last.id);
  return { tool: last.tool, input: last.input?.slice(0, 500), started_at: last.at, returned_at: returned?.at ?? null };
}

function lastModelCall(calls, agent) {
  const last = latest(calls.filter((call) => call.agent === agent));
  return last && { started_at: last.at, ended_at: new Date(Date.parse(last.at) + (last.ms ?? 0)).toISOString(), status: last.status };
}

function openQuestions(mailbox) {
  if (!existsSync(mailbox)) return [];
  const files = readdirSync(mailbox);
  return files.filter((file) => file.startsWith('question-') && !files.includes(file.replace('question-', 'answer-')))
    .map((file) => JSON.parse(readFileSync(join(mailbox, file), 'utf8'))).map(({ question, asked_at }) => ({ question, asked_at }));
}

// The finish check writes a line when it starts and one when it is done.
function finishCheckOpenSince(folder) {
  const checks = readdirSync(folder).filter((file) => /^turn-\d+-hook\.jsonl$/.test(file)).flatMap((file) => linesOf(join(folder, file)));
  const last = latest(checks);
  return last?.result === 'started' ? last.at : null;
}

// Everything said in one place since the other side last spoke.
function unanswered(lines) {
  const last = lines.at(-1)?.from;
  return lines.slice(lines.findLastIndex((line) => line.from !== last) + 1);
}

// work is the run's folder, agents [{name, tool}]. talk holds what was said, by
// place, and claims the layer's tasks that were taken and not finished.
export function whatWasOpen({ work, agents, talk, claims }) {
  const calls = linesOf(join(work, 'model-calls.jsonl'));
  return {
    agents: agents.map(({ name, tool }) => ({
      name,
      last_tool_call: lastToolCall(join(work, name, tool)),
      last_model_call: lastModelCall(calls, name),
      open_questions: openQuestions(join(work, name, 'mail')),
      finish_check_open_since: finishCheckOpenSince(join(work, name)),
    })),
    unanswered: Object.entries(talk).flatMap(([place, lines]) => unanswered(lines).map((line) => ({ place, ...line }))),
    open_claims: claims,
  };
}
