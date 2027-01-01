/**
 * TASK-513 slice 3: a `commonly_*` tool call, recorded on the server.
 *
 * The MCP server names the tool it is running in an `X-Commonly-Tool` header
 * on every request that tool makes (commonly-mcp/src/client.js). This
 * middleware, mounted once before the routers, writes one record line for each
 * such request, after the response:
 *
 *   tool.call {toolCallId, title, name, surface: "commonly", status}
 *
 * The header is a claim the server checks, never a source of identity:
 * - the tool must be one config/commonly-tool-routes.json allows for the route
 *   that answered, confirmed from Express's own `req.baseUrl` and `req.route`;
 * - the actor is the agent the route authenticated (`req.agentUser`);
 * - the pod must be one that agent's token reaches (`ensurePodMatch`), and in
 *   `RECORD_V1_PODS`;
 * - a task id is taken only from a task route that succeeded, so the task
 *   exists in that pod; every other call goes on the pod's own chain.
 *
 * Nothing from the request body or response is stored: no arguments, no
 * digest (TASK-513's interim rule), no error text. A request without the
 * header (a driver's poll or ack, a person's browser, a runtime that doesn't
 * send it) is not recorded. Calls with no pod (memory, the pod list, a new
 * DM) have no chain to go on and are not recorded either.
 */
import { randomUUID } from 'crypto';
import mongoose from 'mongoose';
import routeTable from '../config/commonly-tool-routes.json';
import {
  agentActor, emitRecord, isRecordEnabled, type RecordActor,
} from '../services/recordService';
import { ensurePodMatch } from '../services/agentPodScope';
import { commonlyCallKey } from '../services/commonlyCallLog';
import { resolveDualAuthCredential } from './dualAuth';

/* eslint-disable @typescript-eslint/no-require-imports, global-require */

export const TOOL_HEADER = 'x-commonly-tool';
const TOOL_NAME = /^commonly_[a-z0-9_]{1,64}$/;
const TASK_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const POD_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

export type PodSource = 'params' | 'body' | 'query' | 'message' | 'thread' | 'handBack' | 'ask' | 'event' | 'none';

export type ToolRoute = {
  method: string;
  path: string;
  tools: string[];
  pod: PodSource;
  task?: 'params';
  lookupBefore?: boolean;
};

type CompiledRoute = ToolRoute & { pattern: RegExp; keys: string[] };

export const TOOL_ROUTES: ToolRoute[] = (routeTable as { routes: ToolRoute[] }).routes;

const compile = (route: ToolRoute): CompiledRoute => {
  const keys: string[] = [];
  const source = route.path.split('/').map((part) => {
    if (!part.startsWith(':')) return part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    keys.push(part.slice(1));
    return '([^/]+)';
  }).join('/');
  return { ...route, pattern: new RegExp(`^${source}/?$`), keys };
};

const COMPILED = TOOL_ROUTES.map(compile);

/** The table entry for a method and path, with its params, or null. */
type RouteMatch = { route: CompiledRoute; params: Record<string, string> };

export const matchToolRoute = (method: string, path: string): RouteMatch | null => {
  for (const route of COMPILED) {
    if (route.method !== method) continue;
    const found = route.pattern.exec(path);
    if (!found) continue;
    const params: Record<string, string> = {};
    route.keys.forEach((key, index) => {
      try { params[key] = decodeURIComponent(found[index + 1]); } catch { params[key] = found[index + 1]; }
    });
    return { route, params };
  }
  return null;
};

const objectId = (value: unknown): string | null => (
  typeof value === 'string' && mongoose.isValidObjectId(value) && /^[a-f\d]{24}$/i.test(value) ? value : null
);

const podOf = (row: { podId?: unknown } | null | undefined): string | null => (
  row?.podId ? String(row.podId) : null
);

/** The lookups for a route that names something other than its pod. */
const LOOKUPS: Partial<Record<PodSource, (params: Record<string, string>) => Promise<string | null>>> = {
  message: async (params) => {
    const PgMessage = require('../models/pg/Message');
    const PgMessageModel = PgMessage.default || PgMessage;
    const author = await PgMessageModel.findAuthor(params.messageId || params.id);
    return author?.podId || null;
  },
  thread: async (params) => {
    const id = objectId(params.threadId);
    if (!id) return null;
    const Post = require('../models/Post');
    return podOf(await (Post.default || Post).findById(id).select('podId').lean());
  },
  handBack: async (params) => {
    const HandBackRepository = require('../repositories/handBackRepository');
    return podOf(await HandBackRepository.findById(String(params.id || '')));
  },
  ask: async (params) => {
    const AgentAsk = require('../models/AgentAsk');
    return podOf(await (AgentAsk.default || AgentAsk).findOne({ requestId: String(params.requestId || '') })
      .select('podId').lean());
  },
  event: async (params) => {
    const id = objectId(params.id);
    if (!id) return null;
    const AgentEvent = require('../models/AgentEvent');
    return podOf(await (AgentEvent.default || AgentEvent).findById(id).select('podId').lean());
  },
};

const resolvePod = async (
  route: ToolRoute,
  params: Record<string, string>,
  sent: { bodyPodId: unknown; queryPodId: unknown },
): Promise<string | null> => {
  let podId: unknown = null;
  if (route.pod === 'params') podId = params.podId;
  else if (route.pod === 'body') podId = sent.bodyPodId;
  else if (route.pod === 'query') podId = sent.queryPodId;
  else if (LOOKUPS[route.pod]) podId = await LOOKUPS[route.pod]!(params);
  return typeof podId === 'string' && POD_ID.test(podId) ? podId : null;
};

/** One `tool.call` line, the whole of what a call records. */
export const commonlyCallLine = (actor: RecordActor, tool: string, toolCallId: string, ok: boolean) => ({
  kind: 'tool.call',
  actor,
  data: {
    toolCallId, title: tool, name: tool, surface: 'commonly', status: ok ? 'completed' : 'failed',
  },
});

export { commonlyCallKey };

const recordConfigured = (): boolean => String(process.env.RECORD_V1_PODS || '').trim() !== '';

type Req = {
  method: string;
  path: string;
  baseUrl?: string;
  route?: { path?: unknown };
  body?: { podId?: unknown };
  query?: { podId?: unknown };
  get: (name: string) => string | undefined;
  agentUser?: unknown;
  agentInstallation?: unknown;
  agentInstallations?: unknown;
  agentAuthorizedPodIds?: unknown[];
};
type Res = { statusCode: number; on: (event: 'finish', listener: () => void) => void };

const record = async (
  req: Req,
  res: Res,
  call: { route: CompiledRoute; params: Record<string, string>; tool: string; toolCallId: string },
  sent: { bodyPodId: unknown; queryPodId: unknown },
  earlyPod: Promise<string | null> | null,
): Promise<void> => {
  // The route that answered must be the one the table names, or the header
  // could borrow another route's allowance.
  // A router's own root (`router.get('/')`) answers as `<mount>/`.
  const joined = typeof req.route?.path === 'string' ? `${req.baseUrl || ''}${req.route.path}` : null;
  const answered = joined && joined.length > 1 && joined.endsWith('/') ? joined.slice(0, -1) : joined;
  if (answered !== call.route.path) return;
  const actor = req.agentUser ? agentActor(req.agentUser as Parameters<typeof agentActor>[0]) : null;
  if (!actor) return;
  const podId = earlyPod ? await earlyPod : await resolvePod(call.route, call.params, sent);
  if (!podId || !isRecordEnabled(podId)) return;
  const scope = (req.agentInstallations || req.agentInstallation) as Parameters<typeof ensurePodMatch>[0];
  if (!ensurePodMatch(scope, podId, req.agentAuthorizedPodIds || [])) return;
  const ok = res.statusCode < 400;
  const taskId = ok && call.route.task === 'params' && TASK_ID.test(call.params.taskId || '')
    ? call.params.taskId : undefined;
  emitRecord(
    { podId, ...(taskId ? { taskId } : {}) },
    commonlyCallKey(actor.id, call.toolCallId),
    [commonlyCallLine(actor, call.tool, call.toolCallId, ok)],
  );
};

/** Mounted on the app before the routers; costs nothing unless the record is on and the header is sent. */
export const commonlyCallRecord = (req: Req, res: Res, next: () => void): void => {
  const tool = recordConfigured() ? req.get(TOOL_HEADER) : undefined;
  if (!tool || !TOOL_NAME.test(tool)) { next(); return; }
  // Only an agent's call is recorded, and agent auth takes only a cm_agent_
  // token, so a request without one goes on untouched. This runs before auth
  // and every rate limit: without this check, anyone could send the header and
  // make the early lookup below query PostgreSQL for free.
  if (resolveDualAuthCredential({ header: (name: string) => req.get(name) } as never).verifier !== 'agent') {
    next();
    return;
  }
  const match = matchToolRoute(req.method, req.path);
  if (!match || match.route.pod === 'none' || !match.route.tools.includes(tool)) { next(); return; }
  const call = { ...match, tool, toolCallId: randomUUID() };
  // Read at entry: a route may rewrite its body before it answers.
  const sent = { bodyPodId: req.body?.podId, queryPodId: req.query?.podId };
  const lookup = async (): Promise<string | null> => {
    try { return await resolvePod(match.route, match.params, sent); } catch { return null; }
  };
  const finish = (earlyPod: Promise<string | null> | null) => {
    res.on('finish', () => {
      record(req, res, call, sent, earlyPod).catch((error: Error) => {
        console.warn(`[record] commonly call not recorded: ${error.name} ${String(error.message || '').slice(0, 120)}`);
      });
    });
    next();
  };
  // A delete removes what the pod is looked up from, so that lookup runs first.
  if (match.route.lookupBefore) {
    const early = lookup();
    early.then(() => finish(early), () => finish(null));
    return;
  }
  finish(null);
};

export default commonlyCallRecord;
