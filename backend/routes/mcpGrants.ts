import express from 'express';
import rateLimit from 'express-rate-limit';
import { SharedRateLimitStore } from '../middleware/sharedRateLimitStore';
import { createHash } from 'crypto';
import { logOutboundFailure } from '../utils/safeErrorLog';
import { callTool, listToolsForGrant } from '../services/toolBrokerService';
import { agentFacingRefusal } from '../services/agentFacingRefusal';
import { PENDING_APPROVAL_NOTE, untrustedConnectorMarker } from '../services/brokerResultMarker';
import { isLimitedUseTool } from '../services/limitedUseConnectors';
import { HostedMcpCredentialError, type HostedMcpCredentialErrorCode } from '../services/hostedMcpCredentialError';
import { reserveBudgetLineage } from '../models/ToolCall';
import {
  WAKE_HEADER, WAKE_META_KEY, askerForGrantCall, wakeFor,
} from '../services/wakeReferenceService';

// The SDK is CommonJS-compatible, but its package exports use subpath entry
// points. Requiring them here keeps this route compatible with the backend's
// ts-node/CommonJS runtime while still using the official Streamable HTTP
// transport.
// eslint-disable-next-line @typescript-eslint/no-require-imports, import/no-unresolved, import/extensions
const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
// eslint-disable-next-line @typescript-eslint/no-require-imports, import/no-unresolved, import/extensions
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
// eslint-disable-next-line @typescript-eslint/no-require-imports, import/no-unresolved, import/extensions
const mcpTypes = require('@modelcontextprotocol/sdk/types.js');
const { ListToolsRequestSchema, CallToolRequestSchema, McpError, ErrorCode } = mcpTypes;

// eslint-disable-next-line @typescript-eslint/no-require-imports
const agentRuntimeAuth = require('../middleware/agentRuntimeAuth');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { agentRateLimitKeyGenerator } = require('../middleware/agentRateLimit');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { cloudflareIpRateLimitKeyGenerator } = require('../middleware/ipRateLimit');

const router = express.Router();

// The handler authenticates through Mongo, loads pod membership, spends a
// budget row, and writes an audit row. Bound that work before auth runs so an
// unauthenticated caller cannot turn the grant endpoint into a database probe.
const brokerRateLimit = rateLimit({
  store: new SharedRateLimitStore({ name: 'mcp-grants-broker' }),
  windowMs: 60_000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: agentRateLimitKeyGenerator,
  handler: (_req, res) => res.status(429).json({ error: 'rate_limit_exceeded' }),
});
// Mounted before the 9 MiB push parser in server.ts. An unauthenticated caller
// can vary Authorization headers, so this early budget keys on the edge IP,
// not the token header. The route separately applies the token-aware limiter.
export const pushBodyRateLimit = rateLimit({
  store: new SharedRateLimitStore({ name: 'mcp-grants-push-body' }),
  windowMs: 60_000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: cloudflareIpRateLimitKeyGenerator,
  handler: (_req, res) => res.status(429).json({ error: 'push_body_rate_limited' }),
});

export const errorPayload = (error: unknown): Record<string, unknown> => {
  // Every caller of these routes is an agent.
  const e = agentFacingRefusal(error);
  return {
    error: e.code || 'broker_error',
    message: e.message || 'Tool call refused',
    ...(e.details ? { details: e.details } : {}),
  };
};

/**
 * The source a broker failure is attributed to, when the provider's own words
 * may be in it (`toolBrokerService.callTool` sets it on a failure thrown from
 * the provider call). A refusal Commonly wrote carries none.
 */
const untrustedTitleOf = (error: unknown): string | undefined => {
  const title = (error as { untrustedSourceTitle?: unknown } | null)?.untrustedSourceTitle;
  return typeof title === 'string' && title ? title : undefined;
};

/** A top-level field, first, so an agent reading the printed JSON meets it before the vendor's text. */
const untrustedField = (title: string | undefined): { untrusted?: string } => (
  title ? { untrusted: untrustedConnectorMarker(title) } : {}
);

/**
 * Every HostedMcpCredentialError code, as an agent may read it (F680). Never
 * the error's own message: `refresh_unreachable` can wrap a raw refresh error.
 *
 * Statuses follow `executionErrorOutcome`'s split. The two refusals take 403,
 * the status the broker already gives these same codes when it raises them as
 * a RoomGrantError (`hostedMcpToolDefinitions` assess, the connection checks
 * in `toolBrokerService`), so one code never answers with two statuses. The
 * failures take 502, as a typed `provider_error` does: the upstream side of
 * the call failed, not the agent's request.
 */
const CREDENTIAL_FAILURES: Record<HostedMcpCredentialErrorCode, { status: number; message: string }> = {
  reconnect_required: {
    status: 403,
    message: 'This connection needs its owner to reconnect it in Commonly.',
  },
  connection_mismatch: {
    status: 403,
    message: 'This connection is no longer connected or was removed. '
      + 'Ask the person who connected it to check it in Commonly.',
  },
  credential_missing: {
    status: 502,
    message: 'This connection’s access has expired and cannot be renewed. Its owner needs to reconnect it in Commonly.',
  },
  connection_error: {
    status: 502,
    message: 'The provider refused to renew this connection’s access. Its owner needs to reconnect it in Commonly.',
  },
  refresh_unreachable: {
    status: 502,
    message: 'The provider could not renew this connection’s access just now. Try the call again later.',
  },
  credential_refreshing: {
    status: 502,
    message: 'Another call is renewing this connection’s access. Try the call again shortly.',
  },
  // F688: the instance's OAuth client config is missing, so the owner can't fix it.
  client_unavailable: {
    status: 502,
    message: 'This connection can’t be used right now because of how Commonly is set up. '
      + 'Ask whoever runs this Commonly instance to check its connector settings.',
  },
};

const credentialFailureOf = (error: unknown): { status: number; message: string } | undefined => {
  if (!(error instanceof HostedMcpCredentialError)) return undefined;
  return Object.prototype.hasOwnProperty.call(CREDENTIAL_FAILURES, error.code)
    ? CREDENTIAL_FAILURES[error.code] : undefined;
};

interface BrokerFailure {
  status: number;
  /** Set only on a typed failure whose message may hold the provider's words. */
  untrustedTitle?: string;
  payload: Record<string, unknown>;
}

/**
 * What an agent is told when a broker call throws, on REST and MCP alike (F680).
 *
 * A typed refusal (a RoomGrantError or SeatPushError carries a statusCode) is
 * written for the agent and keeps its message; a typed provider failure
 * (`provider_error`, 502) also carries the untrusted marker, because the
 * definition put the vendor's words in it on purpose.
 *
 * An error with no statusCode is a driver's, a transport's or an unwrapped
 * library error: fixed text to the agent, the cause to the server log. That
 * holds even when `callTool` stamped `untrustedSourceTitle` on it. The stamp
 * only says the error was thrown during the provider call; nothing vetted its
 * message, which can name a host, a path or a request URL of ours (a fetch
 * failure, or a HostedMcpCredentialError wrapping a refresh error's message).
 * The marker tells an agent the text is not instructions, not that it carries
 * nothing internal. Vendor text meant for the agent arrives typed.
 *
 * One untyped class is answered by code: a HostedMcpCredentialError is how an
 * agent learns the owner must reconnect (or, for `client_unavailable`, that the
 * instance admin must fix its connector settings), so it keeps its code with the fixed
 * text below, and its message is only logged. An unknown code falls through to
 * the fixed broker_error text.
 */
const brokerFailure = (error: unknown, label: string): BrokerFailure => {
  const statusCode = (error as { statusCode?: unknown } | null)?.statusCode;
  if (typeof statusCode === 'number') {
    return { status: statusCode, untrustedTitle: untrustedTitleOf(error), payload: errorPayload(error) };
  }
  logOutboundFailure(label, error);
  const credential = credentialFailureOf(error);
  if (credential) {
    return {
      status: credential.status,
      // The text is ours, but the marker is kept for any typed answer to a
      // provider call, so the agent meets one rule for the same stamp.
      untrustedTitle: untrustedTitleOf(error),
      payload: { error: (error as HostedMcpCredentialError).code, message: credential.message },
    };
  }
  return { status: 500, payload: { error: 'broker_error', message: 'Tool call failed' } };
};

const replyBrokerFailure = (res: any, error: unknown, label: string) => {
  const failure = brokerFailure(error, label);
  return res.status(failure.status).json({ ...untrustedField(failure.untrustedTitle), ...failure.payload });
};

// This host-seat surface is deliberately smaller than the grant's MCP tool
// catalogue. The shim sends one of these operation names, never a gh argv or
// arbitrary GitHub URL. An agent cannot reach merge/close through this route.
const HOST_GH_OPERATIONS = {
  'pr.create': { tool: 'github.create_pull_request', tier: 'write' },
  'pr.view': { tool: 'github.get_pull_request', tier: 'read' },
  'pr.comment': { tool: 'github.comment_on_pull_request', tier: 'write' },
  'pr.review_comment': { tool: 'github.review_pull_request_comment', tier: 'write' },
  'issue.comment': { tool: 'github.comment_on_issue', tier: 'write' },
} as const;

const validSeatBranch = (head: unknown, agentUserId: string): boolean => (
  typeof head === 'string'
  && head.startsWith(`seat/${agentUserId}/`)
  && head.length <= 200
  && head.split('/').every((segment) => segment.length > 0
    && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(segment)
    && !segment.includes('..') && !segment.endsWith('.lock') && !segment.endsWith('.'))
);

/** A token and grant both consume a slot before a GitHub call. */
const reserveHostGhCall = async (tokenHash: string, grantId: string, tier: 'read' | 'write'): Promise<boolean> => {
  const digest = createHash('sha256').update(grantId).digest('hex');
  const calls = tier === 'read' ? 30 : 10;
  return reserveBudgetLineage([
    { grantId: `host-gh:${tier}:token:${tokenHash}`, calls, windowMs: 60_000 },
    { grantId: `host-gh:${tier}:grant:${digest}`, calls, windowMs: 60_000 },
  ]);
};

router.post('/:grantId/push', brokerRateLimit, agentRuntimeAuth, async (
  req: express.Request, res: express.Response,
) => {
  const agent = req.agentUser;
  const agentUserId = String(agent?._id || '');
  if (!agentUserId || !req.agentTokenHash) return res.status(401).json({ error: 'agent_identity_required' });
  const args = req.body;
  if (!args || typeof args !== 'object' || Array.isArray(args)
    || Object.keys(args).some((key) => !['ref', 'baseOid', 'newOid', 'bundle'].includes(key))
    || Buffer.byteLength(JSON.stringify(args), 'utf8') > 9 * 1024 * 1024) {
    return res.status(400).json({ error: 'invalid_push_request' });
  }
  const installation = req.agentInstallation;
  const identity = {
    grantId: String(req.params.grantId),
    agentUserId,
    agentName: installation?.agentName || agent?.botMetadata?.agentName || agent?.username,
    instanceId: installation?.instanceId || agent?.botMetadata?.instanceId || 'default',
  };
  try {
    if (!(await listToolsForGrant(identity)).some((tool) => tool.name === 'github.push_branch')) {
      return res.status(403).json({ error: 'operation_not_granted' });
    }
    // F756: who asked, from the turn's wake (its spawn credential's, or the
    // header), never the body.
    const onBehalfOfUserId = await askerForGrantCall(wakeFor(req.agentCredential, req.get(WAKE_HEADER)), identity);
    const result = await callTool({ ...identity, agentTokenHash: req.agentTokenHash,
      tool: 'github.push_branch', args, ...(onBehalfOfUserId ? { onBehalfOfUserId } : {}) });
    return res.json({ callId: result.callId, outcome: result.outcome, result: result.result });
  } catch (error) {
    const e = error as { code?: string; details?: { approvalId?: string } };
    // Every push parks for the owner (TASK-783). The shipped git remote helper
    // prints `error` for any non-200 answer, so it names the wait, not a fault.
    if (e.code === 'approval_required') {
      return res.status(202).json({
        status: 'pending_approval',
        approvalId: e.details?.approvalId || null,
        error: 'pending_owner_approval',
        message: PENDING_APPROVAL_NOTE,
      });
    }
    return replyBrokerFailure(res, error, 'MCP grant call failed:');
  }
});

/** No body or status ever carries a provider credential. */
router.post('/:grantId/cli', brokerRateLimit, agentRuntimeAuth, async (req: express.Request, res: express.Response) => {
  const agent = req.agentUser;
  const agentUserId = String(agent?._id || '');
  if (!agentUserId || !req.agentTokenHash) return res.status(401).json({ error: 'agent_identity_required' });
  const body = req.body;
  if (!body || typeof body !== 'object' || Array.isArray(body)
    || Object.keys(body).some((key) => key !== 'operation' && key !== 'args')
    || Buffer.byteLength(JSON.stringify(body), 'utf8') > 64 * 1024) {
    return res.status(400).json({ error: 'invalid_request' });
  }
  const operation = HOST_GH_OPERATIONS[body.operation as keyof typeof HOST_GH_OPERATIONS];
  if (!operation) return res.status(400).json({ error: 'operation_not_allowed' });
  const args = body.args;
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return res.status(400).json({ error: 'invalid_tool_args' });
  }
  if (body.operation === 'pr.create' && !validSeatBranch(args.head, agentUserId)) {
    return res.status(403).json({ error: 'branch_not_owned_by_seat' });
  }
  try {
    const installation = req.agentInstallation;
    const identity = {
      grantId: String(req.params.grantId),
      agentUserId,
      agentName: installation?.agentName || agent?.botMetadata?.agentName || agent?.username,
      instanceId: installation?.instanceId || agent?.botMetadata?.instanceId || 'default',
    };
    const listed = await listToolsForGrant(identity);
    if (!listed.some((definition) => definition.name === operation.tool)) {
      return res.status(403).json({ error: 'operation_not_granted' });
    }
    if (!await reserveHostGhCall(req.agentTokenHash, String(req.params.grantId), operation.tier)) {
      return res.status(429).json({ error: 'host_github_rate_limited' });
    }
    // F756: who asked, from the turn's wake (its spawn credential's, or the
    // header), never the body.
    const onBehalfOfUserId = await askerForGrantCall(wakeFor(req.agentCredential, req.get(WAKE_HEADER)), identity);
    const result = await callTool({
      ...identity,
      agentTokenHash: req.agentTokenHash,
      tool: operation.tool,
      args,
      ...(onBehalfOfUserId ? { onBehalfOfUserId } : {}),
    });
    const data = result.result && typeof result.result === 'object' && !Array.isArray(result.result)
      ? result.result as Record<string, unknown> : {};
    // A PR body is untrusted and can be arbitrarily long. Preserve only a
    // bounded preview; the operation receipt is always small.
    const response = { ...data, ...(typeof data.body === 'string' ? { body: data.body.slice(0, 32 * 1024) } : {}) };
    // The seat's gh shim prints this body to the agent: a PR body or comment is
    // outsider-writable, so it is marked as data like every other broker surface.
    return res.json({
      ...untrustedField(result.untrustedSourceTitle),
      callId: result.callId,
      outcome: result.outcome,
      result: response,
    });
  } catch (error) {
    const e = error as { code?: string; details?: { approvalId?: string } };
    if (e.code === 'approval_required') {
      return res.status(202).json({
        status: 'pending_approval', approvalId: e.details?.approvalId || null, message: PENDING_APPROVAL_NOTE,
      });
    }
    return replyBrokerFailure(res, error, 'MCP grant call failed:');
  }
});

/**
 * Stateless MCP endpoint. The bearer agent token authenticates the caller;
 * the grant id in the URL supplies capabilities. No credential or grant
 * secret is placed in the MCP tool list or response.
 */
router.post('/:grantId', brokerRateLimit, agentRuntimeAuth, async (req: express.Request, res: express.Response) => {
  const agent = req.agentUser;
  const installation = req.agentInstallation;
  const agentUserId = String(agent?._id || '');
  if (!agentUserId) return res.status(401).json({ error: 'agent_identity_required' });
  const agentName = installation?.agentName
    || agent?.botMetadata?.agentName
    || agent?.username;
  const instanceId = installation?.instanceId
    || agent?.botMetadata?.instanceId
    || 'default';

  const server = new Server(
    { name: 'commonly-grant-broker', version: '0.1.0' },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    // The grant named in the URL decides the list, and it is checked with the
    // same code a call runs: without this a token holding no grant at all was
    // handed every definition (TASK-146). A refusal is a JSON-RPC error rather
    // than an empty list, so a client cannot read "no tools" as "nothing here"
    // when the truth is "this grant may not be used".
    try {
      const listed = await listToolsForGrant({
        grantId: String(req.params.grantId),
        agentUserId,
        // The seat's identity, so the list is judged for the same caller the call
        // is (TASK-175): a seat that cannot confine a broker must not be handed
        // the grant's tool definitions either.
        agentName,
        instanceId,
      });
      return {
        // A Limited-Use connector's data may reach only the no-training model,
        // and this endpoint cannot know the caller's model (F92).
        tools: listed.filter((definition) => !isLimitedUseTool(definition.name)).map((definition) => ({
          name: definition.name,
          description: definition.description,
          inputSchema: definition.inputSchema,
        })),
      };
    } catch (error) {
      const refusal = agentFacingRefusal(error);
      const code = refusal.code || 'broker_error';
      throw new McpError(
        ErrorCode.InvalidRequest,
        `${code}: ${refusal.message || 'Tool list refused for this grant'}`,
      );
    }
  });
  server.setRequestHandler(CallToolRequestSchema, async (request: any) => {
    const tool = String(request.params?.name || '');
    const args = request.params?.arguments || {};
    if (isLimitedUseTool(tool)) {
      return {
        isError: true,
        content: [{ type: 'text', text: JSON.stringify({
          error: 'limited_use_native_only',
          message: 'This connector is used only by Commonly-hosted agents on the no-training model.',
        }) }],
      };
    }
    try {
      // F756: who asked, from the turn's wake (its spawn credential's, or
      // `_meta`), never the arguments (they reach the vendor and the digest).
      const onBehalfOfUserId = await askerForGrantCall(wakeFor(req.agentCredential, request.params?._meta?.[WAKE_META_KEY]), {
        grantId: String(req.params.grantId), agentUserId, agentName, instanceId,
      });
      const result = await callTool({
        grantId: String(req.params.grantId),
        agentUserId,
        agentTokenHash: req.agentTokenHash,
        agentName,
        instanceId,
        tool,
        args,
        ...(onBehalfOfUserId ? { onBehalfOfUserId } : {}),
      });
      return {
        ...(result.outcome === 'failed' ? { isError: true } : {}),
        content: [
          ...(result.untrustedSourceTitle
            ? [{ type: 'text', text: untrustedConnectorMarker(result.untrustedSourceTitle) }] : []),
          { type: 'text', text: JSON.stringify(result.result) },
        ],
      };
    } catch (error) {
      const approvalError = error as { code?: string; details?: { approvalId?: string } };
      if (approvalError.code === 'approval_required') {
        return {
          content: [{ type: 'text', text: JSON.stringify({
            status: 'pending_approval',
            approvalId: approvalError.details?.approvalId || null,
            message: PENDING_APPROVAL_NOTE,
          }) }],
        };
      }
      // The same split REST makes (F680): see `brokerFailure`.
      const failure = brokerFailure(error, 'MCP grant call failed:');
      return {
        isError: true,
        content: [
          ...(failure.untrustedTitle ? [{ type: 'text', text: untrustedConnectorMarker(failure.untrustedTitle) }] : []),
          { type: 'text', text: JSON.stringify(failure.payload) },
        ],
      };
    }
  });

  // `sessionIdGenerator: undefined` intentionally makes each request
  // stateless. Grants and audit rows are the durable state; an MCP session
  // must not become another capability cache that survives revocation.
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (error) {
    logOutboundFailure('[mcp-grants] transport error:', error);
    if (!res.headersSent) res.status(500).json({ error: 'broker_transport_error', message: 'Tool call failed' });
  } finally {
    await server.close().catch(() => {});
  }
});

export default router;

// CJS compat: let require() return the router directly.
// eslint-disable-next-line @typescript-eslint/no-require-imports
module.exports = exports["default"];
Object.assign(module.exports, exports);
