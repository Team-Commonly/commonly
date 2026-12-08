/**
 * One definition of "which live grants does this seat have, and what does it
 * receive from them", shared by the two delivery paths:
 *
 *  - the BYO seat projection (`services/seatGrantBrokerProjection.ts`), which
 *    hands a seat an MCP server per live grant through the daemon's /assigned
 *    or, for `commonly agent run` with no daemon, GET /runtime/grant-brokers, and
 *  - a hosted native run (`services/nativeRuntimeService.ts`), which hands the
 *    model the same grants as function tools dispatched in process.
 *
 * The selection lived inside `grantServersForIdentities` before this module,
 * and only the daemon could reach it: `nativeRuntimeService` never referenced
 * grants at all, so a hosted agent in a granted pod could not use GitHub.
 * The predicate is MOVED here, not rewritten — a second
 * implementation of "live, audience, target" is how the two paths drift apart,
 * and the drift would be invisible until a seat was handed a capability the
 * other path withholds.
 *
 * Revocation and expiry take effect on the next run or poll because they are in
 * the query, not in a stored projection. They are ALSO re-checked on every
 * single call by `toolBrokerService.callTool`, which re-reads the grant,
 * recomputes the live member set and re-runs `assertGrantUsable` with the
 * required write mode taken from the server-side definition map. That re-check
 * is the whole reason a caller may assemble this projection once per run
 * — see the cache note on `hostedBrokerToolsForRun`.
 */

import { GRANT_BROKER_ID, GRANT_BROKER_URL } from './installable/toolInstallables';
import { GRANT_BROKER_AUTHORIZATION } from './seatEnvironmentProjection';
import {
  allToolDefinitions, executionErrorOutcome, withoutToolsConnectionCannotRun, type ToolDefinition,
} from './toolBrokerService';
import { isLimitedUseTool } from './limitedUseConnectors';
import { grantHoldsPrWrite, isPrWriteTool } from './prWriteScope';
import { PENDING_APPROVAL_NOTE } from './brokerResultMarker';
import Pod from '../models/Pod';
import RoomGrant from '../models/RoomGrant';
import {
  assertGrantUsable, existingGrantOwnerIds, grantOwnerRefusal, RoomGrantError, grantOwnerIds,
} from './roomGrantService';
import type { RoomGrantTaskBinding } from '../models/RoomGrant';

type GrantTarget = { kind?: unknown; id?: unknown };

interface LiveGrant {
  grantId: string;
  binding?: RoomGrantTaskBinding;
  taskEpoch?: number;
  target: GrantTarget;
  audience?: unknown[];
  tools?: unknown[];
  writeMode?: string;
  /** F94: read through `namedByoAgentIds`, which honours them only with consent. */
  byoAgents?: unknown[];
  byoConsent?: unknown;
  /** TASK-783: read through `grantHoldsPrWrite`, which honours only `true`. */
  prWrite?: unknown;
  /** F215: what `withoutToolsConnectionCannotRun` resolves the grant's connection from. */
  connectionId?: unknown;
  ownerId?: unknown;
  createdAt?: unknown;
}

/**
 * The grammar an OpenAI-compatible function name must satisfy. LiteLLM passes
 * `tools[].function.name` straight through, so a name outside this set is a
 * rejected request, not a degraded tool — which is why the hosted path
 * sanitizes `github.list_issues` into `github_list_issues` rather than handing
 * the broker's dotted name to the model.
 */
export const GRANT_BROKER_TOOL_NAME_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;

/** The MCP server handed to a daemon seat: one URL per grant. */
export const grantBrokerServer = (
  grantId: string,
  name: string,
  options: { byoNamed?: boolean } = {},
): Record<string, unknown> => ({
  name,
  transport: 'http',
  url: GRANT_BROKER_URL.replace('${COMMONLY_GRANT_ID}', encodeURIComponent(grantId)),
  headers: { Authorization: GRANT_BROKER_AUTHORIZATION },
  // F94: the grant names this seat, so the daemon delivers it to a seat it
  // cannot confine. Delivery only: the broker re-checks the naming per call.
  ...(options.byoNamed ? { byoNamed: true } : {}),
});

/**
 * `github.list_issues` -> `github_list_issues`. Only the characters the
 * function-name grammar rejects are replaced, so the name stays recognizable to
 * both the model and a reader of an `AgentRun`.
 */
export const sanitizeGrantBrokerToolName = (tool: string): string => String(tool).replace(/[^a-zA-Z0-9_-]/g, '_');

interface LiveGrantQuery {
  /** The seats' bot User `_id`s — the same ids grants carry in `audience`. */
  identityIds: string[];
  /**
   * The pods this caller is projecting for. A daemon passes the seat's
   * installed pods; a hosted run passes only the pod it is running in,
   * which is what keeps a run from reaching a grant minted for
   * another pod.
   */
  podIds: string[];
}

/**
 * Live, in-audience grants per seat, for seats whose target covers it:
 * seat-targeted grants match the identity, pod-targeted grants match the
 * identity's CURRENT membership of one of `podIds` (the grant's audience is a
 * mint-time snapshot, so membership is re-read here and again per call).
 *
 * Seats with nothing live are absent from the map rather than mapped to `[]`,
 * so a caller cannot mistake "no grant" for "a grant that projected nothing".
 */
export const selectLiveGrantsForIdentities = async (
  { identityIds, podIds }: LiveGrantQuery,
): Promise<Map<string, LiveGrant[]>> => {
  const ids = Array.from(new Set((identityIds || []).map(String).filter(Boolean)));
  const output = new Map<string, LiveGrant[]>();
  if (!ids.length) return output;

  const scopedPodIds = Array.from(new Set((podIds || []).map(String)))
    .filter((podId) => /^[a-f\d]{24}$/i.test(podId));

  const grants = await RoomGrant.find({
    brokerId: GRANT_BROKER_ID,
    revokedAt: null,
    expiresAt: { $gt: new Date() },
    audience: { $in: ids },
  }).select('grantId target audience tools writeMode binding taskEpoch expiresAt revokedAt parentGrantId ownerId '
    + 'byoAgents byoConsent prWrite connectionId createdAt').lean() as LiveGrant[];
  if (!grants.length) return output;

  const pods = scopedPodIds.length
    ? await Pod.find({ _id: { $in: scopedPodIds } }).select('_id members').lean()
    : [];
  const podMembers = new Map<string, Set<string>>(
    pods.map((pod: { _id: unknown; members?: unknown[] }) => [
      String(pod._id),
      new Set((pod.members || []).map((member) => String(member))),
    ]),
  );

  // The owner checks the call runs (`grantOwnerRefusal`), so the list never
  // offers a grant the call would refuse on its owner: every grant needs its
  // owner's account to exist, and a pod grant its owner in the pod (F664).
  const existingOwnerIds = await existingGrantOwnerIds(
    grantOwnerIds(grants as unknown as Array<Record<string, unknown>>),
  );
  const censusOf = (grant: LiveGrant, id: string): string[] => (grant.target.kind === 'pod'
    ? [...(podMembers.get(String(grant.target.id)) || [])] : [id]);

  for (const id of ids) {
    const candidates = grants.filter((grant) => {
      const grantId = typeof grant.grantId === 'string' ? grant.grantId : '';
      if (!grantId) return false;
      const inAudience = (grant.audience || []).map(String).includes(id);
      if (!inAudience) return false;
      const target = grant.target || {};
      const targetId = String(target.id || '');
      let covers = false;
      if (target.kind === 'seat') covers = targetId === id;
      if (target.kind === 'pod') {
        covers = scopedPodIds.includes(targetId) && Boolean(podMembers.get(targetId)?.has(id));
      }
      if (!covers) return false;
      return !grantOwnerRefusal(grant as unknown as Record<string, unknown>, {
        currentMemberIds: censusOf(grant, id),
        existingOwnerIds,
      });
    });
    const selected: LiveGrant[] = [];
    for (const grant of candidates) {
      if (grant.binding) {
        try {
          // Same authority as list/call; no task context supplied by the model.
          await assertGrantUsable({ grant: grant as unknown as Record<string, unknown>, agentUserId: id,
            currentMemberIds: censusOf(grant, id) });
        } catch (error) {
          if (error instanceof RoomGrantError) continue;
          throw error;
        }
      }
      selected.push(grant);
    }
    if (selected.length) output.set(id, selected);
  }
  return output;
};

export interface HostedBrokerProjection {
  /** OpenAI-compatible function tools, ready to append to a turn's tool list. */
  tools: Record<string, unknown>[];
  /**
   * The ONLY thing a run may cache: exposed tool name -> the grant and the
   * broker tool it resolves to. Never the grant document, the member set, or
   * the result of `assertGrantUsable`.
   */
  dispatch: Map<string, { grantId: string; tool: string }>;
  /** Built for a run on the no-training model, so its Limited-Use tools may run (F92). */
  limitedUse?: boolean;
}

/**
 * Assemble the broker surface for one hosted run. Called once per run at turn
 * assembly, never per turn.
 *
 * Two deliberate narrowings, both fail-closed:
 *
 *  - **Reads, plus the writes this grant parks**. A definition whose
 *    `requiredWriteMode` is `read` is offered. A `prWrite` grant adds
 *    `HOSTED_PR_WRITE_TOOLS` (TASK-783); any other `write-with-confirm` grant
 *    adds its other writes (F215, `parkedWrites`). Each parks every call for
 *    the owner, so no hosted write runs unattended (ADR-020 D1). `callTool`
 *    re-checks the scope, the mode and the write rule on every call regardless
 *    — this is the surface, not the gate.
 *  - **The grant's `tools` list is authoritative** (`assertGrantUsable` refuses
 *    a tool the grant does not name). Filtering here keeps the model from
 *    seeing a tool that would only be refused; it is not what enforces it.
 *
 * If two live grants in the pod cover the same tool, one supplies the plain
 * name and the others are skipped with a warning: the capability is still
 * reachable, and silently overwriting the map would hand the call to whichever
 * grant happened to load last. A grant the asking person gave comes first
 * (F658), so their own connection runs their request; otherwise, and between
 * two of theirs, the order is by `grantId`.
 *
 * "The asker's grant" is only ever one of this run's own candidates: a grant
 * whose audience is this agent and whose target is this pod or this agent's
 * seat (`selectLiveGrantsForIdentities`). A grant the asker gave another agent,
 * or one for another pod, is never in that set, so it can't be borrowed.
 */
export const hostedBrokerToolsForRun = async (
  {
    identityId, podId, limitedUse = false, askerUserId,
  }: {
    identityId: string;
    podId: string;
    /** The run is on the no-training model route, so Limited-Use tools may be offered (F92). */
    limitedUse?: boolean;
    /**
     * F658: the person whose message started this run, server-derived from
     * its claim. Only orders the run's own grants; it adds none.
     */
    askerUserId?: string | null;
  },
): Promise<HostedBrokerProjection> => {
  const tools: Record<string, unknown>[] = [];
  const dispatch = new Map<string, { grantId: string; tool: string }>();
  if (!identityId || !podId) return { tools, dispatch, limitedUse };

  const byIdentity = await selectLiveGrantsForIdentities({
    identityIds: [String(identityId)],
    podIds: [String(podId)],
  });
  // A task-bound grant is offered only in a run in its task's own pod. A seat
  // grant reaches the agent in every pod, and its claim is checked against the
  // task's pod, so without this a turn elsewhere could use that task's tools.
  const grants = (byIdentity.get(String(identityId)) || [])
    .filter((grant) => !grant.binding || String(grant.binding.podId) === String(podId));
  if (!grants.length) return { tools, dispatch, limitedUse };

  const definitions = allToolDefinitions();
  const readable = definitions.filter((definition) => definition.requiredWriteMode === 'read');
  const asker = askerUserId ? String(askerUserId) : '';
  const askersFirst = (grant: LiveGrant): number => (asker && String(grant.ownerId || '') === asker ? 0 : 1);
  const ordered = [...grants].sort((a, b) => askersFirst(a) - askersFirst(b)
    || String(a.grantId).localeCompare(String(b.grantId)));

  for (const grant of ordered) {
    const allowed = new Set((grant.tools || []).map(String));
    // eslint-disable-next-line no-await-in-loop -- one grant's connection, at most once per run
    const writes = await withoutToolsConnectionCannotRun(grant, parkedWrites(grant, definitions));
    for (const definition of [...readable, ...writes]) {
      if (!allowed.has(definition.name)) continue;
      if (!limitedUse && isLimitedUseTool(definition.name)) continue;
      const exposed = sanitizeGrantBrokerToolName(definition.name);
      if (!GRANT_BROKER_TOOL_NAME_PATTERN.test(exposed)) {
        // Unreachable for the definitions that ship today; fail closed rather
        // than send LiteLLM a tool list it will reject wholesale.
        console.warn(`[grant-broker] tool name ${definition.name} has no usable function name; not offered`);
        continue;
      }
      const claimed = dispatch.get(exposed);
      if (claimed) {
        if (claimed.grantId !== grant.grantId || claimed.tool !== definition.name) {
          console.warn(
            `[grant-broker] ${grant.grantId} also covers ${definition.name}; `
            + `${claimed.grantId} supplies the name. One tool, one grant, chosen deterministically.`,
          );
        }
        continue;
      }
      dispatch.set(exposed, { grantId: grant.grantId, tool: definition.name });
      tools.push({
        type: 'function',
        function: {
          name: exposed,
          description: definition.description,
          parameters: definition.inputSchema,
        },
      });
    }
  }

  return { tools, dispatch, limitedUse };
};

/**
 * The writes a hosted run is offered on one grant: only ones whose every call
 * parks for the connection owner under `callTool`'s own predicate.
 *
 *  - A `prWrite` grant holds the PR writes and nothing else.
 *  - Any other `write-with-confirm` grant holds every other write it names. The
 *    PR writes stay out: they need `prWrite`, and `github.push_branch` carries a
 *    git bundle a hosted turn cannot make.
 *  - A `read` grant holds none, and neither does a `write` grant: a reversible
 *    write there would run unattended, and the pod gate refuses that mode on
 *    every call anyway. A grant that names a BYO seat holds none either, since
 *    the write rule refuses it.
 */
const parkedWrites = (grant: LiveGrant, definitions: ToolDefinition[]): ToolDefinition[] => {
  if (grantHoldsPrWrite(grant)) {
    return definitions.filter((definition) => HOSTED_PR_WRITE_TOOLS.includes(definition.name)
      && definition.requiresApproval === true);
  }
  if (grant.writeMode !== 'write-with-confirm' || grant.byoConsent) return [];
  return definitions.filter((definition) => definition.requiredWriteMode === 'write-with-confirm'
    && !isPrWriteTool(definition.name));
};

/**
 * The PR writes a hosted turn can use. `github.push_branch` is not one: it
 * carries a git bundle, and a hosted turn has no git.
 */
export const HOSTED_PR_WRITE_TOOLS: ReadonlyArray<string> = ['github.commit_files', 'github.create_pull_request'];

type HostedBrokerOutcome = 'ok' | 'refused' | 'failed' | 'pending_approval';

interface HostedBrokerCall {
  /** The same payload `routes/mcpGrants.ts` sends as its tool text. */
  content: unknown;
  callId?: string;
  outcome: HostedBrokerOutcome;
  untrustedSourceTitle?: string;
}

/**
 * Dispatch one broker tool call in process. Returns `null` when `name` is not a
 * broker tool, so the caller falls through to its own dispatcher.
 *
 * The grant id and the broker tool name come from the run's projection map, NOT
 * from `args` or from the model's tool name: pod content is untrusted, so a
 * `grantId` inside the arguments is ignored by construction (there is nothing
 * here that reads one) and the audit row is attributed to `agentUserId`, which
 * the caller takes from the run record.
 *
 * The payload shapes mirror `routes/mcpGrants.ts` exactly — an agent reaching
 * the broker through a hosted run and one reaching it through MCP see the same
 * JSON for the same outcome.
 */
export const dispatchHostedBrokerTool = async (
  {
    projection, name, args, agentUserId, agentName, instanceId, noOutboundRelay, runId, runPodId, onBehalfOfUserId,
  }: {
    projection: HostedBrokerProjection;
    name: string;
    args: unknown;
    agentUserId: string;
    agentName?: string;
    instanceId?: string;
    noOutboundRelay?: boolean;
    runId?: string;
    runPodId?: string;
    /** F658: the run's asker, from the runtime's own claim; recorded on the call. */
    onBehalfOfUserId?: string | null;
  },
): Promise<HostedBrokerCall | null> => {
  const mapped = projection.dispatch.get(name);
  if (!mapped) return null;

  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { callTool } = require('./toolBrokerService');
  try {
    const result = await callTool({
      grantId: mapped.grantId,
      agentUserId,
      agentName,
      instanceId,
      tool: mapped.tool,
      args,
      noOutboundRelay,
      runId,
      runPodId,
      ...(onBehalfOfUserId ? { onBehalfOfUserId: String(onBehalfOfUserId) } : {}),
      // A hosted turn has no shell, web or file tools: there is nothing for a
      // sandbox to confine, so the seat-confinement refusal does not apply
      // (TASK-175). This is the only caller that sets it.
      hostedTurn: true,
      limitedUse: projection.limitedUse === true,
    });
    return {
      content: result.result,
      callId: result.callId,
      outcome: result.outcome,
      ...(result.untrustedSourceTitle
        ? { untrustedSourceTitle: result.untrustedSourceTitle } : {}),
    };
  } catch (error) {
    const e = error as {
      code?: string; message?: string; details?: Record<string, unknown>; untrustedSourceTitle?: unknown;
    };
    const callId = typeof e.details?.callId === 'string' ? e.details.callId : undefined;
    if (e.code === 'approval_required') {
      return {
        content: {
          status: 'pending_approval',
          approvalId: (e.details?.approvalId as string | undefined) || null,
          message: PENDING_APPROVAL_NOTE,
        },
        callId,
        outcome: 'pending_approval',
      };
    }
    return {
      content: {
        error: e.code || 'broker_error',
        message: e.message || 'Tool call refused',
        ...(e.details ? { details: e.details } : {}),
      },
      callId,
      outcome: executionErrorOutcome(error),
      // A failure thrown from the provider call may carry the provider's words.
      ...(typeof e.untrustedSourceTitle === 'string' && e.untrustedSourceTitle
        ? { untrustedSourceTitle: e.untrustedSourceTitle } : {}),
    };
  }
};

export default {
  GRANT_BROKER_TOOL_NAME_PATTERN,
  HOSTED_PR_WRITE_TOOLS,
  grantBrokerServer,
  sanitizeGrantBrokerToolName,
  selectLiveGrantsForIdentities,
  hostedBrokerToolsForRun,
  dispatchHostedBrokerTool,
};

// CJS compat: let require() return the default export directly.
// eslint-disable-next-line @typescript-eslint/no-require-imports
module.exports = exports.default;
Object.assign(module.exports, exports);
