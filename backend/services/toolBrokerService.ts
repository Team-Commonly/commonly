import { isHostedRoomRefusal } from './hostedRoomRefusal';
import { HOSTED_OWNER_REFUSAL_CODES } from './agentFacingRefusal';
import { isLimitedUseTool } from './limitedUseConnectors';
import { createHash, randomUUID } from 'crypto';
import Pod from '../models/Pod';
import Integration from '../models/Integration';
import RoomGrant, { IRoomGrant, RoomGrantWriteMode } from '../models/RoomGrant';
import ToolCall, { digestArgs, reserveBudgetLineage, type CallerConfinement } from '../models/ToolCall';
import {
  assertGrantToolAllowed,
  assertGrantUsable,
  getGrantLineage,
  RoomGrantError,
} from './roomGrantService';
import { GRANT_BROKER_REFUSAL_CODE } from './grantBrokerConfinement';
import { SessionAccountRefusal, loadSessionAccount, sessionRefusal } from './sessionAccountService';
import { hostedCallerStillCommonlyRun, judgeSeatConfinement } from './seatGrantConfinement';
import { findHostedToolDefinition, hostedToolDefinitions } from './hostedMcpToolDefinitions';
import { HostedMcpCredentialError } from './hostedMcpCredentialError';
import { assertPinnedArgValues } from './hostedMcpArgValues';
import { outsiderGrantPodRefusal, outsiderGrantRefusalMessage } from './outsiderGrantPodEligibility';
import { byoPodExemptAgentIds, namingLiftsFor, namingLiftsRefusal } from './byoGrantNaming';
import { recordBrokerCall } from './brokerRecordService';
import { APPROVAL_OUTCOME_UNKNOWN, isWriteUnknown } from './brokerWriteOutcome';
import { parseSeatPushArgs, pushSeatBranch, SeatPushError } from './seatGithubPush';
import {
  assertOwnedSeatBranch, commitSeatFiles, hasAttributionTrailer, prepareCommitFiles,
} from './seatGithubCommit';
import { grantHoldsPrWrite, isPrWriteTool } from './prWriteScope';

// Typed, so tsc refuses a call that names an installation without its App (F172).
// eslint-disable-next-line @typescript-eslint/no-require-imports
const GitHubAppService: typeof import('./githubAppService').default = require('./githubAppService');
import { githubAppOfConfig, isGithubAppConfigured, type GitHubAppName } from './githubAppNames';
import { assertConnectStillProven } from './githubConnectReproof';

interface ToolDefinitionBase {
  name: string;
  description: string;
  requiredWriteMode: RoomGrantWriteMode;
  irreversible?: boolean | ((args: Record<string, unknown>) => boolean);
  /**
   * Every call parks for the connection owner, whatever the grant's mode and
   * whether or not the act can be undone (TASK-783's PR-write tools).
   */
  requiresApproval?: true;
  inputSchema: Record<string, unknown>;
  /** Prose-free fields a parked call may return in its resolution cue. */
  receipt?: ReadonlyArray<{ field: string; kind: 'positive-integer' }>;
}

/** A connection to an installed GitHub App: the tenant a call runs against. */
export interface GithubToolConnection {
  type: 'github-app';
  installationId: string;
  /** The GitHub App that signs for `installationId` (F172). Required, so no path can drop it to a default. */
  app: GitHubAppName;
  owner: string;
  repo: string;
  ownerUserId?: string;
  /** The Integration row (F172): the key of the per-call Connect re-proof. */
  rowId?: string;
  /** GitHub's repository id recorded at proof. A Connect token is narrowed to it. */
  repositoryId?: string;
}

/**
 * A connection to a hosted-MCP Connection row. It names the ROW that holds the
 * credential rather than carrying a token. Both a call and its drift check
 * fetch the credential by row id, so a vendor's tools/list is assessed under
 * the same authority as tools/call rather than another member's token.
 */
export interface HostedToolConnection {
  type: 'hosted-mcp';
  entryId: string;
  connectionId: string;
  ownerUserId?: string;
}

/** What a tool is handed. Discriminated on `type` — narrow before reading a field. */
export type ToolConnection = GithubToolConnection | HostedToolConnection;

export interface GithubToolDefinition extends ToolDefinitionBase {
  connectionType: 'github-app';
  /** Enrich the canonical approval payload with provider state captured now. */
  prepareApproval?: (
    args: Record<string, unknown>,
    connection: GithubToolConnection,
    agentUserId: string,
  ) => Promise<Record<string, unknown>>;
  call: (args: Record<string, unknown>, connection: GithubToolConnection, agentUserId?: string) => Promise<unknown>;
}

/**
 * A hosted-MCP tool. `entryId` is the catalogue entry it was projected from,
 * and `call` is built by `hostedMcpToolDefinitions` — the only module that
 * knows how to reach a vendor.
 */
export interface HostedToolDefinition extends ToolDefinitionBase {
  connectionType: 'hosted-mcp';
  entryId: string;
  definitionDigest: string;
  /** Server-owned catalogue title for the agent-facing untrusted-content marker. */
  entryTitle: string;
  /** Refuse a changed or withdrawn upstream pin before approval or budget use. */
  assess: (connection: HostedToolConnection) => Promise<void>;
  call: (args: Record<string, unknown>, connection: HostedToolConnection) => Promise<unknown>;
}

export type ToolDefinition = GithubToolDefinition | HostedToolDefinition;

/**
 * The most argument text a parked call's card carries. Past it, nobody can be
 * said to have read what they approve, so the call refuses instead of parking.
 * It leaves room for GitHub's 65,536-character body in multi-byte text. A PR
 * write's card is a labelled summary with its own caps (`prWriteScope.ts`).
 */
const APPROVAL_CARD_ARGS_MAX_BYTES = 128 * 1024;

export interface BrokerCallInput {
  grantId: string;
  agentUserId: string;
  /** Middleware-derived token hash; never a request-body field. */
  agentTokenHash?: string;
  agentName?: string;
  instanceId?: string;
  tool: string;
  args?: unknown;
  /**
   * Set only by the native runtime's in-process dispatch
   * (`grantBrokerProjectionService.dispatchHostedBrokerTool`). A hosted turn has
   * no shell, web or file tools, so it has nothing for a sandbox to confine and
   * the seat-confinement refusal does not apply to it (Wren, TASK-175 74882).
   *
   * Named for the TURN and not the connection: a caller may hold a hosted
   * connection and still be a shelled seat, which is a different question and
   * one this flag must not answer.
   */
  hostedTurn?: boolean;
  /**
   * Set only by a hosted run on the no-training model (F92). Without it a
   * Limited-Use connector's tool (Calendar) is refused before anything loads.
   */
  limitedUse?: boolean;
  /** Server-set native turn marker. A parked approval card must stay in the pod. */
  noOutboundRelay?: boolean;
  /** Server-owned origin for approval cards posted into another pod. */
  runId?: string;
  runPodId?: string;
  /**
   * F658: the person the agent is acting for, by the rule a post uses
   * (`messageActorService.personWhoAsked`). Set by the native runtime's
   * in-process dispatch, from the message its run claimed; and by the seat
   * broker routes (`/:grantId`, `/push`, `/cli`) only from a wake reference
   * (the turn's spawn credential's, else one presented in a header or
   * `_meta`) they verified against the caller's outstanding delivery, in the
   * grant's pod (`wakeReferenceService.askerForGrantCall`, F756). Never a body or
   * argument field. It decides nothing here: the grant and the connection
   * owner still decide the call, and a seat's route never swaps its grant for
   * the asker's. It is recorded on the trail row, on the parked envelope and
   * on the record's agent actor (`actor.onBehalfOf`).
   */
  onBehalfOfUserId?: string;
}

interface BrokerCallResult {
  callId: string;
  result: unknown;
  outcome: 'ok' | 'failed';
  untrustedSourceTitle?: string;
  receipt?: Record<string, number>;
  /**
   * Approved path only: the provider ran but this call's trail row was not
   * written. The approval still records the call as run and writes the row,
   * under `callId`, on its retry, from these facts.
   */
  trailUnwritten?: UnwrittenTrailRow;
}

/** What a trail row holds that only the broker knows. Carries no secret. */
interface UnwrittenTrailRow {
  podId?: string;
  installationId?: string;
  credentialOwnerId?: string;
  providerRef?: string;
  durationMs: number;
}

const issueView = (issue: Record<string, unknown>): Record<string, unknown> => ({
  number: issue.number,
  title: issue.title,
  body: issue.body || '',
  url: issue.html_url,
  labels: Array.isArray(issue.labels)
    ? issue.labels.map((label: unknown) => String((label as Record<string, unknown>)?.name || label))
    : [],
  milestone: issue.milestone && typeof issue.milestone === 'object'
    ? String((issue.milestone as Record<string, unknown>).title || '') || null
    : null,
});

const pullView = (pull: Record<string, unknown>): Record<string, unknown> => ({
  number: pull.number,
  title: pull.title,
  body: pull.body || '',
  url: pull.html_url,
  state: pull.state,
  merged: pull.merged,
  base: pull.base && typeof pull.base === 'object'
    ? String((pull.base as Record<string, unknown>).ref || '') : undefined,
  head: pull.head && typeof pull.head === 'object'
    ? String((pull.head as Record<string, unknown>).ref || '') : undefined,
});

const objectArgs = (args: unknown): Record<string, unknown> => {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw new RoomGrantError('invalid_tool_args', 'tool arguments must be an object', 400);
  }
  return args as Record<string, unknown>;
};

const assertNoUnknown = (args: Record<string, unknown>, allowed: string[]): void => {
  const unknown = Object.keys(args).filter((key) => !allowed.includes(key));
  if (unknown.length) {
    throw new RoomGrantError('invalid_tool_args', `unknown tool argument: ${unknown[0]}`, 400);
  }
};

const positiveInteger = (value: unknown, field: string, fallback?: number): number => {
  if (value === undefined && fallback !== undefined) return fallback;
  if (!Number.isInteger(value) || Number(value) < 1) {
    throw new RoomGrantError('invalid_tool_args', `${field} must be a positive integer`, 400);
  }
  return Number(value);
};

const nonEmptyString = (value: unknown, field: string): string => {
  if (typeof value !== 'string' || !value.trim()) {
    throw new RoomGrantError('invalid_tool_args', `${field} is required`, 400);
  }
  return value.trim();
};

/** A comment body runs exactly as the owner approved it; leading spaces are Markdown. */
const nonBlankText = (value: unknown, field: string): string => {
  if (typeof value !== 'string' || !value.trim()) {
    throw new RoomGrantError('invalid_tool_args', `${field} is required`, 400);
  }
  return value;
};

// Approval envelopes bind the provider destination as well as the visible
// tool arguments. These fields are server-owned metadata: the executor
// validates them against the current connection, then removes them before
// invoking the provider so an approved envelope can never steer the call.
const pinConnectionRepository = (
  rawArgs: Record<string, unknown>,
  connection: GithubToolConnection,
): Record<string, unknown> => ({
  ...rawArgs,
  owner: connection.owner,
  repo: connection.repo,
});

const providerArgsFromApprovedEnvelope = (
  args: Record<string, unknown>,
  connection: GithubToolConnection,
): Record<string, unknown> => {
  if (args.owner !== connection.owner || args.repo !== connection.repo) {
    throw new RoomGrantError('repo_mismatch', 'connected repository changed since approval', 409);
  }
  const { owner: _owner, repo: _repo, ...providerArgs } = args;
  return providerArgs;
};

const listIssues: GithubToolDefinition = {
  name: 'github.list_issues',
  description: 'List open issues in this instance\'s GitHub repository.',
  requiredWriteMode: 'read',
  connectionType: 'github-app',
  inputSchema: {
    type: 'object',
    properties: { perPage: { type: 'integer', minimum: 1, maximum: 100 } },
    additionalProperties: false,
  },
  async call(rawArgs, connection) {
    assertNoUnknown(rawArgs, ['perPage']);
    const perPage = positiveInteger(rawArgs.perPage, 'perPage', 20);
    if (perPage > 100) throw new RoomGrantError('invalid_tool_args', 'perPage must be at most 100', 400);
    const issues = await GitHubAppService.listOpenIssues({
      owner: connection.owner,
      repo: connection.repo,
      installationId: connection.installationId,
      app: connection.app,
      repositoryId: connection.repositoryId,
      forceApp: true,
      perPage,
    });
    return { issues: ((issues || []) as unknown as Array<Record<string, unknown>>).map((issue) => issueView(issue)) };
  },
};

const createIssue: GithubToolDefinition = {
  name: 'github.create_issue',
  description: 'Create an issue in this instance\'s GitHub repository.',
  requiredWriteMode: 'write-with-confirm',
  connectionType: 'github-app',
  irreversible: true,
  receipt: [{ field: 'number', kind: 'positive-integer' }],
  inputSchema: {
    type: 'object',
    properties: {
      title: { type: 'string', minLength: 1 },
      body: { type: 'string' },
      labels: { type: 'array', items: { type: 'string' }, maxItems: 20 },
    },
    required: ['title'],
    additionalProperties: false,
  },
  async prepareApproval(rawArgs, connection) {
    return pinConnectionRepository(rawArgs, connection);
  },
  async call(rawArgs, connection) {
    assertNoUnknown(rawArgs, ['title', 'body', 'labels']);
    const title = nonEmptyString(rawArgs.title, 'title');
    if (rawArgs.body !== undefined && typeof rawArgs.body !== 'string') {
      throw new RoomGrantError('invalid_tool_args', 'body must be a string', 400);
    }
    if (rawArgs.labels !== undefined
      && (!Array.isArray(rawArgs.labels) || rawArgs.labels.some((label) => typeof label !== 'string'))) {
      throw new RoomGrantError('invalid_tool_args', 'labels must be an array of strings', 400);
    }
    const issue = await GitHubAppService.createIssue({
      owner: connection.owner,
      repo: connection.repo,
      installationId: connection.installationId,
      app: connection.app,
      repositoryId: connection.repositoryId,
      forceApp: true,
      title,
      body: rawArgs.body as string | undefined,
      labels: rawArgs.labels as string[] | undefined,
    });
    return issueView(issue as unknown as Record<string, unknown>);
  },
};

const getIssue: GithubToolDefinition = {
  name: 'github.get_issue',
  description: 'Fetch one issue from this instance\'s GitHub repository.',
  requiredWriteMode: 'read',
  connectionType: 'github-app',
  inputSchema: {
    type: 'object',
    properties: { issueNumber: { type: 'integer', minimum: 1 } },
    required: ['issueNumber'],
    additionalProperties: false,
  },
  async call(rawArgs, connection) {
    assertNoUnknown(rawArgs, ['issueNumber']);
    const issue = await GitHubAppService.getIssue({
      owner: connection.owner,
      repo: connection.repo,
      installationId: connection.installationId,
      app: connection.app,
      repositoryId: connection.repositoryId,
      forceApp: true,
      issueNumber: positiveInteger(rawArgs.issueNumber, 'issueNumber'),
    });
    return issueView(issue as unknown as Record<string, unknown>);
  },
};

const getPullRequest: GithubToolDefinition = {
  name: 'github.get_pull_request',
  description: 'Fetch one pull request from this instance\'s GitHub repository.',
  requiredWriteMode: 'read',
  connectionType: 'github-app',
  inputSchema: {
    type: 'object',
    properties: { pullNumber: { type: 'integer', minimum: 1 } },
    required: ['pullNumber'],
    additionalProperties: false,
  },
  async call(rawArgs, connection) {
    assertNoUnknown(rawArgs, ['pullNumber']);
    const pull = await GitHubAppService.getPullRequest({
      owner: connection.owner,
      repo: connection.repo,
      installationId: connection.installationId,
      app: connection.app,
      repositoryId: connection.repositoryId,
      forceApp: true,
      pullNumber: positiveInteger(rawArgs.pullNumber, 'pullNumber'),
    });
    return pullView(pull as Record<string, unknown>);
  },
};

// F168/F464: text that ends up in a commit answers to the commit message's
// rule (seatGithubCommit.hasAttributionTrailer): an agent's work is attributed to
// the App, and it does not get to name people. A squash merge puts a PR body in
// the commit; a merge's commitTitle/commitMessage IS the commit.
const assertNoAttributionTrailer = (
  texts: unknown[],
  refusal: { code: string; what: string },
): void => {
  if (texts.some((text) => typeof text === 'string' && hasAttributionTrailer(text))) {
    throw new RoomGrantError(
      refusal.code,
      `${refusal.what} may not carry a trailer that attributes anyone (Co-authored-by:, Signed-off-by:, ...)`,
      400,
    );
  }
};
const PR_BODY_TRAILER = {
  code: 'pr_attribution_trailer',
  what: 'a pull request body (a squash merge puts it in the commit)',
};
const MERGE_MESSAGE_TRAILER = { code: 'merge_attribution_trailer', what: 'a merge commit title or message' };

const createPullRequest: GithubToolDefinition = {
  name: 'github.create_pull_request',
  description: 'Open a pull request in the connected GitHub repository from your own seat/<your user id>/ '
    + 'branch. The repository owner approves each call before anything reaches GitHub.',
  requiredWriteMode: 'write-with-confirm',
  connectionType: 'github-app',
  irreversible: true,
  requiresApproval: true,
  receipt: [{ field: 'number', kind: 'positive-integer' }],
  inputSchema: {
    type: 'object',
    properties: {
      title: { type: 'string', minLength: 1, maxLength: 256 },
      head: { type: 'string', minLength: 1, maxLength: 200 },
      base: { type: 'string', minLength: 1, maxLength: 200 },
      body: { type: 'string', maxLength: 65536 },
      draft: { type: 'boolean' },
    },
    required: ['title', 'head', 'base'],
    additionalProperties: false,
  },
  async prepareApproval(rawArgs, connection, agentUserId) {
    assertNoUnknown(rawArgs, ['title', 'head', 'base', 'body', 'draft']);
    assertOwnedSeatBranch(rawArgs.head, agentUserId);
    assertNoAttributionTrailer([rawArgs.body], PR_BODY_TRAILER);
    return pinConnectionRepository(rawArgs, connection);
  },
  async call(rawArgs, connection, agentUserId) {
    assertNoUnknown(rawArgs, ['title', 'head', 'base', 'body', 'draft']);
    const title = nonEmptyString(rawArgs.title, 'title');
    const head = nonEmptyString(rawArgs.head, 'head');
    assertOwnedSeatBranch(head, agentUserId || '');
    const base = nonEmptyString(rawArgs.base, 'base');
    if (title.length > 256 || !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/.test(head)
      || !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/.test(base)) {
      throw new RoomGrantError('invalid_tool_args', 'title or branch is invalid', 400);
    }
    if (rawArgs.body !== undefined && (typeof rawArgs.body !== 'string' || rawArgs.body.length > 65536)) {
      throw new RoomGrantError('invalid_tool_args', 'body must be a string of at most 65536 characters', 400);
    }
    if (rawArgs.draft !== undefined && typeof rawArgs.draft !== 'boolean') {
      throw new RoomGrantError('invalid_tool_args', 'draft must be boolean', 400);
    }
    assertNoAttributionTrailer([rawArgs.body], PR_BODY_TRAILER);
    const pull = await GitHubAppService.createPullRequest({
      owner: connection.owner,
      repo: connection.repo,
      installationId: connection.installationId,
      app: connection.app,
      repositoryId: connection.repositoryId,
      forceApp: true,
      title,
      head,
      base,
      body: rawArgs.body as string | undefined,
      draft: rawArgs.draft as boolean | undefined,
    });
    return pullView(pull as Record<string, unknown>);
  },
};

const commitFilesDefinition: GithubToolDefinition = {
  name: 'github.commit_files',
  description: 'Commit text files to your own seat/<your user id>/ branch in the connected GitHub repository, '
    + 'creating it from `base`, which must be the repository\'s default branch, if it does not exist. '
    + 'No attribution trailers (Co-authored-by:, Signed-off-by:). The repository owner approves each call '
    + 'before anything reaches GitHub. Then open a pull request from that branch.',
  requiredWriteMode: 'write-with-confirm',
  connectionType: 'github-app',
  requiresApproval: true,
  inputSchema: {
    type: 'object',
    properties: {
      branch: { type: 'string', minLength: 1, maxLength: 200 },
      base: { type: 'string', minLength: 1, maxLength: 200 },
      message: { type: 'string', minLength: 1, maxLength: 4096 },
      files: {
        type: 'array',
        minItems: 1,
        maxItems: 50,
        items: {
          type: 'object',
          properties: { path: { type: 'string', minLength: 1, maxLength: 1024 }, content: { type: 'string' } },
          required: ['path', 'content'],
          additionalProperties: false,
        },
      },
    },
    required: ['branch', 'base', 'message', 'files'],
    additionalProperties: false,
  },
  async prepareApproval(rawArgs, connection, agentUserId) {
    return pinConnectionRepository(await prepareCommitFiles(rawArgs, connection, agentUserId), connection);
  },
  async call(rawArgs, connection, agentUserId) {
    if (!agentUserId) throw new RoomGrantError('agent_identity_required', 'seat identity is required', 403);
    return commitSeatFiles(rawArgs, connection, agentUserId);
  },
};

const pushSeatBranchDefinition: GithubToolDefinition = {
  name: 'github.push_branch',
  description: 'Push one fast-forward seat branch to the connected GitHub repository. '
    + 'The repository owner approves each push before it reaches GitHub.',
  requiredWriteMode: 'write-with-confirm',
  connectionType: 'github-app',
  requiresApproval: true,
  inputSchema: {
    type: 'object',
    properties: {
      ref: { type: 'string', maxLength: 220 },
      baseOid: { type: 'string', pattern: '^[0-9a-f]{40}$' },
      newOid: { type: 'string', pattern: '^[0-9a-f]{40}$' },
      bundle: { type: 'string', maxLength: 8388612 },
    },
    required: ['ref', 'baseOid', 'newOid', 'bundle'],
    additionalProperties: false,
  },
  async prepareApproval(rawArgs, connection, agentUserId) {
    parseSeatPushArgs(rawArgs, agentUserId);
    return pinConnectionRepository(rawArgs, connection);
  },
  async call(args, connection, agentUserId) {
    if (!agentUserId) throw new RoomGrantError('agent_identity_required', 'seat identity is required', 403);
    parseSeatPushArgs(args, agentUserId);
    return pushSeatBranch(args, connection, agentUserId);
  },
};

const commentPullRequest: GithubToolDefinition = {
  name: 'github.comment_on_pull_request',
  description: 'Add a plain conversation comment to a pull request in the connected GitHub repository.',
  requiredWriteMode: 'write-with-confirm',
  connectionType: 'github-app',
  irreversible: true,
  inputSchema: {
    type: 'object',
    properties: {
      pullNumber: { type: 'integer', minimum: 1 },
      body: { type: 'string', minLength: 1, maxLength: 65536 },
    },
    required: ['pullNumber', 'body'],
    additionalProperties: false,
  },
  async prepareApproval(rawArgs, connection) {
    return pinConnectionRepository(rawArgs, connection);
  },
  async call(rawArgs, connection) {
    assertNoUnknown(rawArgs, ['pullNumber', 'body']);
    const pullNumber = positiveInteger(rawArgs.pullNumber, 'pullNumber');
    const body = nonBlankText(rawArgs.body, 'body');
    if (body.length > 65536) throw new RoomGrantError('invalid_tool_args', 'body is too long', 400);
    // The issue-comment endpoint takes issues too, so confirm the number is a
    // pull request first; otherwise this grant would reach comment_on_issue.
    try {
      await GitHubAppService.getPullRequest({
        owner: connection.owner,
        repo: connection.repo,
        installationId: connection.installationId,
        app: connection.app,
        repositoryId: connection.repositoryId,
        forceApp: true,
        pullNumber,
      });
    } catch (error) {
      const status = (error as { response?: { status?: unknown } }).response?.status;
      if (Number(status) === 404) {
        throw new RoomGrantError('not_a_pull_request', 'pullNumber is not a pull request in the connected repository', 404);
      }
      throw error;
    }
    const comment = await GitHubAppService.addIssueComment({
      owner: connection.owner,
      repo: connection.repo,
      installationId: connection.installationId,
      app: connection.app,
      repositoryId: connection.repositoryId,
      forceApp: true,
      issueNumber: pullNumber,
      body,
    }) as Record<string, unknown>;
    return { id: comment.id, url: comment.html_url, pullNumber };
  },
};

const reviewPullRequestComment: GithubToolDefinition = {
  name: 'github.review_pull_request_comment',
  description: 'Submit a comment-only review of a pull request in the connected GitHub repository.',
  requiredWriteMode: 'write-with-confirm',
  connectionType: 'github-app',
  irreversible: true,
  inputSchema: {
    type: 'object',
    properties: {
      pullNumber: { type: 'integer', minimum: 1 },
      body: { type: 'string', minLength: 1, maxLength: 65536 },
    },
    required: ['pullNumber', 'body'],
    additionalProperties: false,
  },
  async prepareApproval(rawArgs, connection) {
    return pinConnectionRepository(rawArgs, connection);
  },
  async call(rawArgs, connection) {
    assertNoUnknown(rawArgs, ['pullNumber', 'body']);
    const pullNumber = positiveInteger(rawArgs.pullNumber, 'pullNumber');
    const body = nonBlankText(rawArgs.body, 'body');
    if (body.length > 65536) throw new RoomGrantError('invalid_tool_args', 'body is too long', 400);
    const review = await GitHubAppService.createPullReview({
      owner: connection.owner,
      repo: connection.repo,
      installationId: connection.installationId,
      app: connection.app,
      repositoryId: connection.repositoryId,
      forceApp: true,
      pullNumber,
      event: 'COMMENT',
      body,
    }) as Record<string, unknown>;
    return { id: review.id, url: review.html_url, pullNumber };
  },
};

/**
 * A review needs the code, not just the file names: each file's `patch` (its
 * unified-diff hunks, as GitHub returns them) rides along, capped so one large
 * pull request can't flood a turn. A cut patch ends on a whole line and says it
 * was cut; a file left out says why. GitHub itself omits `patch` for binary
 * files and very large diffs.
 */
export const PR_FILE_PATCH_MAX_BYTES = 8 * 1024;
export const PR_FILES_PATCH_TOTAL_MAX_BYTES = 32 * 1024;

/** At most `maxBytes` of UTF-8, never splitting a character, ending on a whole line when it can. */
const truncatePatch = (text: string, maxBytes: number): string => {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= maxBytes) return text;
  let end = maxBytes;
  // eslint-disable-next-line no-bitwise
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end -= 1;
  const cut = bytes.subarray(0, end).toString('utf8');
  const lastLine = cut.lastIndexOf('\n');
  return lastLine > 0 ? cut.slice(0, lastLine + 1) : cut;
};

const prFileView = (file: Record<string, unknown>, remainingBytes: number) => {
  const base = {
    filename: file.filename,
    status: file.status,
    additions: file.additions,
    deletions: file.deletions,
    changes: file.changes,
    url: file.blob_url,
  };
  if (typeof file.patch !== 'string') return { ...base, patch: null, patchOmitted: 'not_provided_by_github' };
  if (remainingBytes <= 0) return { ...base, patch: null, patchOmitted: 'total_cap' };
  const limit = Math.min(PR_FILE_PATCH_MAX_BYTES, remainingBytes);
  const patch = truncatePatch(file.patch, limit);
  if (patch === file.patch) return { ...base, patch };
  // What the total leaves is too small for one whole line: name the file, send no fragment.
  if (limit < PR_FILE_PATCH_MAX_BYTES && !patch.endsWith('\n')) {
    return { ...base, patch: null, patchOmitted: 'total_cap' };
  }
  return { ...base, patch, patchTruncated: true };
};

const listPullRequestFiles: GithubToolDefinition = {
  name: 'github.list_pull_request_files',
  description: 'List files changed by a pull request in this instance\'s GitHub repository, with each file\'s diff '
    + `(\`patch\`). Patches are capped at ${PR_FILE_PATCH_MAX_BYTES / 1024} KB per file and `
    + `${PR_FILES_PATCH_TOTAL_MAX_BYTES / 1024} KB in total; a cut patch has \`patchTruncated: true\`, `
    + 'and a file whose patch is left out has `patch: null` with `patchOmitted` saying why.',
  requiredWriteMode: 'read',
  connectionType: 'github-app',
  inputSchema: {
    type: 'object',
    properties: { pullNumber: { type: 'integer', minimum: 1 } },
    required: ['pullNumber'],
    additionalProperties: false,
  },
  async call(rawArgs, connection) {
    assertNoUnknown(rawArgs, ['pullNumber']);
    const files = await GitHubAppService.listPullRequestFiles({
      owner: connection.owner,
      repo: connection.repo,
      installationId: connection.installationId,
      app: connection.app,
      repositoryId: connection.repositoryId,
      forceApp: true,
      pullNumber: positiveInteger(rawArgs.pullNumber, 'pullNumber'),
    });
    let remaining = PR_FILES_PATCH_TOTAL_MAX_BYTES;
    return {
      files: ((files || []) as Array<Record<string, unknown>>).map((file) => {
        const view = prFileView(file, remaining);
        if (typeof view.patch === 'string') remaining -= Buffer.byteLength(view.patch, 'utf8');
        return view;
      }),
    };
  },
};

const commentIssue: GithubToolDefinition = {
  name: 'github.comment_on_issue',
  description: 'Add a comment to an issue in this instance\'s GitHub repository.',
  requiredWriteMode: 'write-with-confirm',
  connectionType: 'github-app',
  irreversible: true,
  inputSchema: {
    type: 'object',
    properties: { issueNumber: { type: 'integer', minimum: 1 }, body: { type: 'string', minLength: 1 } },
    required: ['issueNumber', 'body'],
    additionalProperties: false,
  },
  async prepareApproval(rawArgs, connection) {
    return pinConnectionRepository(rawArgs, connection);
  },
  async call(rawArgs, connection) {
    assertNoUnknown(rawArgs, ['issueNumber', 'body']);
    const issueNumber = positiveInteger(rawArgs.issueNumber, 'issueNumber');
    const body = nonBlankText(rawArgs.body, 'body');
    const result = await GitHubAppService.addIssueComment({
      owner: connection.owner,
      repo: connection.repo,
      installationId: connection.installationId,
      app: connection.app,
      repositoryId: connection.repositoryId,
      forceApp: true,
      issueNumber,
      body,
    });
    const comment = (result && typeof result === 'object') ? result as Record<string, unknown> : {};
    return { id: comment.id, url: comment.html_url, issueNumber };
  },
};

const closeIssue: GithubToolDefinition = {
  name: 'github.close_issue',
  description: 'Close an issue in this instance\'s GitHub repository.',
  requiredWriteMode: 'write-with-confirm',
  connectionType: 'github-app',
  // Closing an issue is reversible (it can be reopened). Agent text is a
  // separate comment tool so the approval tier is not argument-dependent.
  inputSchema: {
    type: 'object',
    properties: {
      issueNumber: { type: 'integer', minimum: 1 },
    },
    required: ['issueNumber'],
    additionalProperties: false,
  },
  async prepareApproval(rawArgs, connection) {
    return pinConnectionRepository(rawArgs, connection);
  },
  async call(rawArgs, connection) {
    assertNoUnknown(rawArgs, ['issueNumber']);
    const issueNumber = positiveInteger(rawArgs.issueNumber, 'issueNumber');
    const issue = await GitHubAppService.closeIssue({
      owner: connection.owner,
      repo: connection.repo,
      installationId: connection.installationId,
      app: connection.app,
      repositoryId: connection.repositoryId,
      forceApp: true,
      issueNumber,
    });
    return issueView(issue as unknown as Record<string, unknown>);
  },
};

const mergePullRequest: GithubToolDefinition = {
  name: 'github.merge_pull_request',
  description: 'Merge a pull request in this instance\'s GitHub repository.',
  requiredWriteMode: 'write-with-confirm',
  connectionType: 'github-app',
  irreversible: true,
  inputSchema: {
    type: 'object',
    properties: {
      pullNumber: { type: 'integer', minimum: 1 },
      mergeMethod: { type: 'string', enum: ['merge', 'squash', 'rebase'] },
      commitTitle: { type: 'string' },
      commitMessage: { type: 'string' },
    },
    required: ['pullNumber'],
    additionalProperties: false,
  },
  async prepareApproval(rawArgs, connection) {
    assertNoAttributionTrailer([rawArgs.commitTitle, rawArgs.commitMessage], MERGE_MESSAGE_TRAILER);
    const pullNumber = positiveInteger(rawArgs.pullNumber, 'pullNumber');
    const pull = await GitHubAppService.getPullRequest({
      owner: connection.owner,
      repo: connection.repo,
      installationId: connection.installationId,
      app: connection.app,
      repositoryId: connection.repositoryId,
      forceApp: true,
      pullNumber,
    }) as Record<string, unknown>;
    const head = pull?.head && typeof pull.head === 'object'
      ? pull.head as Record<string, unknown>
      : undefined;
    const headSha = typeof head?.sha === 'string' ? head.sha.trim() : '';
    if (!headSha) {
      throw new RoomGrantError('merge_head_unavailable', 'pull request head SHA is unavailable', 409);
    }
    return pinConnectionRepository({ ...rawArgs, pullNumber, headSha }, connection);
  },
  async call(rawArgs, connection) {
    assertNoUnknown(rawArgs, ['pullNumber', 'mergeMethod', 'commitTitle', 'commitMessage', 'headSha']);
    const mergeMethod = rawArgs.mergeMethod;
    if (mergeMethod !== undefined && !['merge', 'squash', 'rebase'].includes(String(mergeMethod))) {
      throw new RoomGrantError('invalid_tool_args', 'mergeMethod must be merge, squash, or rebase', 400);
    }
    for (const field of ['commitTitle', 'commitMessage']) {
      if (rawArgs[field] !== undefined && typeof rawArgs[field] !== 'string') {
        throw new RoomGrantError('invalid_tool_args', `${field} must be a string`, 400);
      }
    }
    assertNoAttributionTrailer([rawArgs.commitTitle, rawArgs.commitMessage], MERGE_MESSAGE_TRAILER);
    const headSha = nonEmptyString(rawArgs.headSha, 'headSha');
    let merged: unknown;
    try {
      merged = await GitHubAppService.mergePullRequest({
        owner: connection.owner,
        repo: connection.repo,
        installationId: connection.installationId,
        app: connection.app,
        repositoryId: connection.repositoryId,
        forceApp: true,
        pullNumber: positiveInteger(rawArgs.pullNumber, 'pullNumber'),
        mergeMethod: mergeMethod as 'merge' | 'squash' | 'rebase' | undefined,
        commitTitle: rawArgs.commitTitle as string | undefined,
        commitMessage: rawArgs.commitMessage as string | undefined,
        sha: headSha,
      });
    } catch (error) {
      const status = (error as { response?: { status?: unknown }; statusCode?: unknown }).response?.status
        || (error as { statusCode?: unknown }).statusCode;
      if (Number(status) === 409) {
        throw new RoomGrantError('merge_head_mismatch', 'pull request head changed since approval', 409);
      }
      throw error;
    }
    const result = (merged && typeof merged === 'object') ? merged as Record<string, unknown> : {};
    return {
      merged: result.merged,
      sha: result.sha,
      message: result.message,
    };
  },
};

export const TOOL_DEFINITIONS: Record<string, ToolDefinition> = {
  [listIssues.name]: listIssues,
  [getIssue.name]: getIssue,
  [getPullRequest.name]: getPullRequest,
  [createPullRequest.name]: createPullRequest,
  [commitFilesDefinition.name]: commitFilesDefinition,
  [pushSeatBranchDefinition.name]: pushSeatBranchDefinition,
  [commentPullRequest.name]: commentPullRequest,
  [reviewPullRequestComment.name]: reviewPullRequestComment,
  [listPullRequestFiles.name]: listPullRequestFiles,
  [createIssue.name]: createIssue,
  [commentIssue.name]: commentIssue,
  [closeIssue.name]: closeIssue,
  [mergePullRequest.name]: mergePullRequest,
};

/**
 * The seat push tool lands dark. Until the server sets
 * SEAT_GITHUB_PUSH_ENABLED=true it is not offered and cannot be called, even
 * on a grant that already names it (an attenuated child inherits stored tool
 * names). The supervised staging walk (#2546) runs before any instance turns
 * it on. Exactly 'true'; any other value leaves it off.
 */
const SEAT_PUSH_TOOL = pushSeatBranchDefinition.name;
export const seatGithubPushEnabled = (): boolean => process.env.SEAT_GITHUB_PUSH_ENABLED === 'true';
const toolEnabled = (name: string): boolean => name !== SEAT_PUSH_TOOL || seatGithubPushEnabled();

/**
 * The tools that ship with the broker, and only those. Named for what it is
 * rather than what it returns: `toolInstallables` validates a GitHub grant's
 * tools against this list, and a hosted name must not make that gate pass.
 */
export const getToolDefinitions = (): ToolDefinition[] => Object.values(TOOL_DEFINITIONS)
  .filter((definition) => toolEnabled(definition.name));

/**
 * Every definition a seat can be offered or call: the seeded GitHub record plus
 * every hosted catalogue entry's projection. The two surfaces that answer "what
 * may this seat do" (`listToolsForGrant`, and the runtime projection) read this
 * one, so a hosted grant cannot be visible on one and invisible on the other.
 */
export const allToolDefinitions = (): ToolDefinition[] => [
  ...getToolDefinitions(),
  ...hostedToolDefinitions(),
];

const currentMemberIds = async (grant: IRoomGrant | Record<string, unknown>): Promise<string[]> => {
  const target = (grant as Record<string, unknown>).target as { kind?: string; id?: string } | undefined;
  if (!target?.kind || !target.id) throw new RoomGrantError('invalid_target', 'grant target is invalid', 403);
  if (target.kind === 'seat') {
    // A seat grant can authorize exactly its target seat. Do not treat a
    // malformed audience list as a live-membership source for another agent.
    return [String(target.id)];
  }
  const pod = await Pod.findById(target.id).select('members').lean();
  if (!pod) throw new RoomGrantError('target_not_found', 'target pod not found', 404);
  return (pod.members || []).map((member) => String(member));
};

/**
 * Milliseconds for a document's `createdAt`, or null when the value cannot be
 * read as a timestamp. Both models declare `timestamps: true`, so a missing or
 * unreadable value means the row was written outside the model — the one case
 * an `a && b && c` comparison would wave through.
 */
const createdAtMs = (value: unknown): number | null => {
  const time = value instanceof Date ? value.getTime() : NaN;
  return Number.isFinite(time) ? time : null;
};

/**
 * The `hosted-mcp` half of `resolveConnection`, kept beside it so the two
 * branches are read together: both end in a connection a tool can run against,
 * or a refusal with the same codes.
 *
 * A hosted grant's connection id is the Connection row's `_id` — the row has
 * neither of the GitHub installation-id slots — so the lookup is by `_id` and
 * never by an external id a later row could reuse.
 */
const resolveHostedConnection = async (
  grant: IRoomGrant | Record<string, unknown>,
  definition: HostedToolDefinition,
  connectionId: string,
): Promise<HostedToolConnection> => {
  if (!/^[a-f\d]{24}$/i.test(connectionId)) {
    throw new RoomGrantError('connection_mismatch', 'grant connection is not a hosted-MCP Connection', 403);
  }
  const row = await Integration.findById(connectionId).lean() as unknown as {
    type?: string;
    status?: string;
    revokedAt?: Date | null;
    createdBy?: unknown;
    createdAt?: unknown;
    config?: { entryId?: unknown; agentId?: unknown; intake?: unknown };
  } | null;
  if (!row || row.type !== 'hosted-mcp' || row.status !== 'connected' || row.revokedAt) {
    throw new RoomGrantError(
      'connection_mismatch',
      'grant connection is not a connected hosted-MCP Connection',
      403,
    );
  }
  // The tool list a definition carries comes from ONE entry, so a connection
  // whose row names another entry cannot pay for this call. `resolveBrokerFor`
  // keyed the mint on the row's entry for the same reason (§7).
  const entryId = String(row.config?.entryId || '');
  if (!entryId || entryId !== definition.entryId) {
    throw new RoomGrantError(
      'connection_mismatch',
      'grant connection does not belong to this tool\'s entry',
      403,
    );
  }
  // An operator-key row is ONE agent's bearer (TASK-330). The mint holds its
  // grants to exactly that agent; this holds every grant whatever made it, so a
  // stray or older grant can never spend the key on another agent's turn. The
  // caller is already inside the grant's audience (`assertGrantUsable`), so an
  // audience of only the bound agent means the caller is that agent.
  const boundAgentId = row.config?.agentId ? String(row.config.agentId) : '';
  if (boundAgentId || row.config?.intake === 'operator_key') {
    const audience = ((grant as { audience?: unknown }).audience || []) as unknown[];
    if (!boundAgentId || audience.length === 0 || audience.some((id) => String(id) !== boundAgentId)) {
      throw new RoomGrantError(
        'connection_mismatch',
        'this connection\'s key belongs to one agent, and the grant names another',
        403,
      );
    }
  }
  const grantCreatedAt = createdAtMs((grant as { createdAt?: unknown }).createdAt);
  const rowCreatedAt = createdAtMs(row.createdAt);
  if (grantCreatedAt === null || rowCreatedAt === null) {
    throw new RoomGrantError(
      'connection_untracked',
      'grant or connection row has no creation timestamp',
      403,
    );
  }
  if (grantCreatedAt < rowCreatedAt) {
    throw new RoomGrantError(
      'connection_superseded',
      'grant predates the connection row it resolves to',
      403,
    );
  }
  const ownerUserId = row.createdBy ? String(row.createdBy) : undefined;
  await assertHostedOwnerUsable(ownerUserId);
  return {
    type: 'hosted-mcp',
    entryId,
    connectionId,
    // The member who connected the row, so a parked call can open the approval
    // room for a seat-targeted grant (`resolveApprovalPodId`).
    ownerUserId,
  };
};

/**
 * A hosted row is authorised by the PERSON who connected it, so a ban has to
 * reach the credential and not only the sign-in (TASK-181). A suspended person
 * cannot sign in (`middleware/auth.ts`), but an agent acting on their connection
 * never signs in as them: it presents its own runtime token and the broker spends
 * the owner's stored credential, so the ban stopped nothing at all. Both broker
 * paths — the MCP endpoint and the in-process native runtime — funnel through
 * `resolveHostedConnection`, so the check lives here rather than in a driver.
 *
 * The predicate is read through `sessionAccountService`, the one live-row read
 * every session verifier shares (`loadSessionAccount` + `sessionRefusal`). That
 * is not a style preference: a verifier that recomputes the predicate reads
 * `undefined` for a field it forgot to project and refuses NOTHING, which is
 * exactly how a bot-owned row would slip through a `select('banned')` check.
 *
 * HOSTED ONLY. A `github-app` row's token belongs to the app installation, not
 * to the admin who created the row, so suspending that admin must not disable the
 * app connector for every pod holding a grant on it (§7).
 *
 * The id-shape test is not the predicate: it keeps a value that cannot name an
 * account away from `findById`, whose CastError would otherwise reach the caller
 * as a 500. A row with no owner at all is `missing` — it has no person behind it,
 * and the remedy (remove the row) is the one that code names.
 */
const HOSTED_OWNER_REFUSALS: Record<SessionAccountRefusal, string> = HOSTED_OWNER_REFUSAL_CODES;

const HOSTED_OWNER_MESSAGES: Record<SessionAccountRefusal, string> = {
  banned: 'the person who connected this connection is suspended',
  missing: 'the person who connected this connection no longer exists',
  bot: 'this connection is owned by a bot account, which cannot be its granter',
  restricted: 'the person who connected this connection is no longer allowed on this instance',
  deleting: 'the person who connected this connection is deleting their account',
};

const assertHostedOwnerUsable = async (ownerUserId?: string): Promise<void> => {
  const ownerId = String(ownerUserId ?? '').trim();
  // Only a value that names an account is carried onto the ledger: a malformed
  // one names nobody, and the column is read as an owner id.
  const accountId = /^[a-f\d]{24}$/i.test(ownerId) ? ownerId : undefined;
  const refusal = accountId
    ? sessionRefusal(await loadSessionAccount(accountId))
    : 'missing';
  if (!refusal) return;
  throw new RoomGrantError(
    HOSTED_OWNER_REFUSALS[refusal],
    HOSTED_OWNER_MESSAGES[refusal],
    403,
    undefined,
    accountId,
  );
};

const resolveConnection = async (
  grant: IRoomGrant | Record<string, unknown>,
  definition: ToolDefinition,
): Promise<ToolConnection> => {
  const connectionId = String((grant as Record<string, unknown>).connectionId || '').trim();
  if (!connectionId) throw new RoomGrantError('connection_mismatch', 'grant connection is missing', 403);
  if (definition.connectionType === 'hosted-mcp') {
    return resolveHostedConnection(grant, definition, connectionId);
  }
  let connection = await Integration.findOne({ type: definition.connectionType, installationId: connectionId });
  // Grants commonly retain the Mongo connection _id. Avoid putting an
  // untrusted string into a BSON _id selector when it is not an ObjectId.
  if (!connection && /^[a-f\d]{24}$/i.test(connectionId)) {
    connection = await Integration.findById(connectionId);
  }
  const row = connection as unknown as {
    type?: string;
    status?: string;
    revokedAt?: Date | null;
    createdBy?: unknown;
    createdAt?: unknown;
    _id?: unknown;
    config?: { installationId?: string; owner?: string; repo?: string; app?: unknown; repositoryId?: unknown };
  } | null;
  const config = row?.config;
  if (
    !row
    || row.type !== definition.connectionType
    || row.status !== 'connected'
    || row.revokedAt
    || !config?.installationId
    || !config.owner
    || !config.repo
  ) {
    throw new RoomGrantError('connection_mismatch', 'grant connection is not a connected GitHub App installation', 403);
  }

  // A grant outlives the row it was minted for as soon as that row is deleted
  // and the same installation is added again: `connectionId` holds the
  // installation id, so the re-added row resolves the old grant (TASK-148,
  // #1922's C9 gap). Compare creation times instead of trusting the match —
  // the row a grant belongs to always predates the grant.
  //
  // Both sides are required. The population this guard exists for IS the
  // anomalous row, so an `a && b && c` test would pass exactly the rows it is
  // meant to refuse; refusal is the only safe reading of an absent timestamp.
  const grantCreatedAt = createdAtMs((grant as { createdAt?: unknown }).createdAt);
  const rowCreatedAt = createdAtMs(row.createdAt);
  if (grantCreatedAt === null || rowCreatedAt === null) {
    throw new RoomGrantError(
      'connection_untracked',
      'grant or connection row has no creation timestamp',
      403,
    );
  }
  if (grantCreatedAt < rowCreatedAt) {
    throw new RoomGrantError(
      'connection_superseded',
      'grant predates the connection row it resolves to',
      403,
    );
  }

  // The App that signs is the row's, never the grant's or the caller's. A row
  // naming no App predates F172 and is the tools App's; a value that names no
  // App at all is refused rather than signed with either key.
  const app = githubAppOfConfig(config.app);
  if (!app) {
    throw new RoomGrantError('connection_mismatch', 'grant connection names an unknown GitHub App', 403);
  }
  if (app === 'connect' && !isGithubAppConfigured('connect')) {
    throw new RoomGrantError(
      'github_app_not_configured',
      'the Commonly Connect GitHub App is not configured on this instance',
      503,
    );
  }
  // A Connect row can change owner (a takeover of a dead row, F173). A grant
  // runs only for the owner who minted it, whatever order the takeover's
  // revoke and update land in (F174).
  if (app === 'connect') {
    const grantOwner = String((grant as { ownerId?: unknown }).ownerId || '');
    if (!grantOwner || grantOwner !== String(row.createdBy || '')) {
      throw new RoomGrantError(
        'connection_owner_changed',
        'this GitHub connection now belongs to someone else; this grant no longer works on it',
        403,
      );
    }
  }

  return {
    type: 'github-app',
    installationId: String(config.installationId),
    app,
    owner: String(config.owner),
    repo: String(config.repo),
    ownerUserId: row.createdBy ? String(row.createdBy) : undefined,
    rowId: row._id ? String(row._id) : undefined,
    ...(app === 'connect' && config.repositoryId ? { repositoryId: String(config.repositoryId) } : {}),
  };
};

/**
 * The grant-load preamble every broker path needs: the grant is read fresh, so
 * revocation and membership are never cached. Membership is deliberately NOT
 * part of this load — `currentMemberIds` can refuse (`invalid_target`,
 * `target_not_found`) and each caller must run its own cheap checks first, in
 * the order it already had.
 */
const loadGrantForAgent = async (input: {
  grantId: string;
  agentUserId: string;
}): Promise<IRoomGrant | Record<string, unknown>> => {
  if (!input.agentUserId) throw new RoomGrantError('agent_identity_required', 'agent identity is required', 403);
  const grant = (await RoomGrant.findOne({ grantId: input.grantId })) || undefined;
  if (!grant) throw new RoomGrantError('grant_not_found', 'grant not found', 404);
  return grant;
};

const assertOutsiderGrantPodEligible = async (grant: IRoomGrant | Record<string, unknown>): Promise<void> => {
  const target = (grant as Record<string, unknown>).target as { kind?: string; id?: unknown } | undefined;
  const refusal = await outsiderGrantPodRefusal(target || {}, (grant as Record<string, unknown>).writeMode, {
    exemptAgentIds: await byoPodExemptAgentIds(grant),
  });
  if (refusal) {
    throw new RoomGrantError(
      `outsider_grant_${refusal}`,
      outsiderGrantRefusalMessage(refusal),
      403,
    );
  }
};

/**
 * TASK-783's write rule for GitHub tools, one predicate for list and call.
 *
 *  - A PR-write tool needs `prWrite` on every grant in the lineage. Attenuation
 *    already keeps a child from adding it; reading the lineage here means a
 *    row written around that rule still refuses.
 *  - Any other GitHub write is refused to a seat a grant names (F94), on a
 *    grant that names one, and on a `prWrite` grant: for those, opening a
 *    pull request is the only GitHub write there is.
 *
 * A hosted turn on any other grant keeps the path it had (TASK-512): a write
 * parks for the credential owner like any other, and its projection offers the
 * ones that do (F215).
 *
 * Hosted-MCP tools answer to their own rules and pass through untouched.
 */
const prWriteRefusal = (
  lineage: Array<IRoomGrant | Record<string, unknown>>,
  definition: ToolDefinition,
  narrowedCaller: boolean,
): RoomGrantError | null => {
  if (definition.connectionType !== 'github-app') return null;
  if (isPrWriteTool(definition.name)) {
    return lineage.length > 0 && lineage.every(grantHoldsPrWrite) ? null : new RoomGrantError(
      'pr_write_not_granted',
      'this grant does not include pull-request access; the repository owner can grant it',
      403,
    );
  }
  if (definition.requiredWriteMode === 'read') return null;
  const grant = lineage[0] as { byoConsent?: unknown } | undefined;
  if (narrowedCaller || Boolean(grant?.byoConsent) || grantHoldsPrWrite(grant)) {
    return new RoomGrantError(
      'write_tool_not_permitted',
      'opening a pull request is the only GitHub write this grant allows',
      403,
    );
  }
  return null;
};

const assertPrWriteRule = async (
  grant: IRoomGrant | Record<string, unknown>,
  definition: ToolDefinition,
  narrowedCaller: boolean,
): Promise<void> => {
  if (definition.connectionType !== 'github-app') return;
  const refusal = prWriteRefusal(await getGrantLineage(grant), definition, narrowedCaller);
  if (refusal) throw refusal;
};

/** A seat that uses the grant only because the grant names it (F94). */
const isNarrowedCaller = (confinement: CallerConfinement | undefined): boolean => (
  confinement === 'named_unconfined'
);

/**
 * The definitions a grant may actually call, for the MCP `tools/list` surface.
 * Listing runs the same authority checks as `callTool`: the grant-level
 * checks through `assertGrantUsable` (existence, revocation, expiry, lineage,
 * audience), then the per-tool rule through the same `assertGrantToolAllowed`
 * that function delegates to. Names are matched raw — the sanitized spelling
 * `grantBrokerProjectionService` uses exists for LiteLLM function names, and
 * this surface calls tools by definition name.
 *
 * A grant whose connection no longer resolves refuses here too. Drifted pins
 * are omitted; a failed vendor tools/list leaves pins visible under §3 so the
 * eventual call can report the provider failure instead of hiding the tool.
 *
 * Deliberate boundary: the list reflects the grant and its connection, not
 * per-call spend state (`budget_exhausted`). Spend is re-checked on every call
 * and is not a property of the grant.
 */
export const listToolsForGrant = async (input: {
  grantId: string;
  agentUserId: string;
  agentName?: string;
  instanceId?: string;
}): Promise<ToolDefinition[]> => {
  const grant = await loadGrantForAgent(input);
  await assertGrantUsable({
    grant,
    agentUserId: input.agentUserId,
    currentMemberIds: await currentMemberIds(grant),
  });
  // A list is a capability disclosure, and the refusal covers the list as well
  // as the call: a seat that may not use the grant must not be handed its tool
  // definitions (TASK-146's rule, now for the seat's own confinement).
  const confinement = await assertSeatCanConfine(input, grant);
  await assertOutsiderGrantPodEligible(grant);
  const lineage = await getGrantLineage(grant);

  const allowed = allToolDefinitions().filter((definition) => {
    try {
      assertGrantToolAllowed(grant, {
        tool: definition.name,
        requiredWriteMode: definition.requiredWriteMode,
      });
    } catch {
      return false;
    }
    return !prWriteRefusal(lineage, definition, isNarrowedCaller(confinement));
  });

  // One resolution per connection type: the row is a property of the grant, not
  // of the individual tool, and the refusal code (`connection_superseded`, ...)
  // is the same for every tool on it.
  const byConnectionType = new Map<string, ToolDefinition>();
  for (const definition of allowed) {
    if (!byConnectionType.has(definition.connectionType)) byConnectionType.set(definition.connectionType, definition);
  }
  const connections = new Map<string, ToolConnection>();
  for (const definition of byConnectionType.values()) {
    connections.set(definition.connectionType, await resolveConnection(grant, definition));
  }

  const offered: ToolDefinition[] = [];
  let hostedListFailed = false;
  for (const definition of allowed) {
    // A Connect row cannot write issues (F174): never offered, so never tried.
    if (connectCannotUse(definition, connections.get(definition.connectionType)!)) continue;
    if (definition.connectionType === 'hosted-mcp' && !hostedListFailed) {
      try {
        await definition.assess(asHostedConnection(connections.get('hosted-mcp')!));
      } catch (error) {
        // Drift and withdrawal hide that pin, and so does a write the row
        // never consented to (F102). A failed vendor list is not a
        // comparison (§3): leave the pins visible and let a call name the
        // provider failure. Do not retry once per pin during one listing.
        if (error instanceof RoomGrantError
          && (error.code === 'tool_drift' || error.code === 'tool_unavailable'
            || error.code === 'write_scope_required')) continue;
        if (error instanceof HostedMcpCredentialError
          || (error instanceof RoomGrantError
            && (error.code === 'provider_error'
              || error.code === 'provider_unreachable'
              || error.code === 'credential_rejected'))) {
          hostedListFailed = true;
        } else {
          throw error;
        }
      }
    }
    offered.push(definition);
  }
  return offered;
};

/**
 * Refuse the call when the CALLING SEAT's own declaration cannot confine a
 * broker (TASK-175). The same predicate the grant read reports and the server
 * projection applies, resolved through the same projection, so the endpoint
 * cannot judge a seat differently from the way the daemon delivers it.
 *
 * It runs before any tool work — before the connection is resolved, the
 * approval parked, or a budget line spent — because a refusal is not a
 * spendable call; the shared catch trails it `refused`.
 *
 * F94: an agent the grant names (the granter's own, with consent recorded at
 * mint) uses it unconfined. The unconfined-host refusal (native Windows) is
 * never lifted. Returns what the call record stores as the caller's state.
 */
const assertSeatCanConfine = async (input: {
  agentName?: string;
  instanceId?: string;
  agentUserId: string;
  hostedTurn?: boolean;
}, grant?: IRoomGrant | Record<string, unknown>): Promise<CallerConfinement> => {
  if (input.hostedTurn) return 'hosted';
  const judgement = await judgeSeatConfinement({
    agentName: input.agentName,
    instanceId: input.instanceId,
    agentUserId: input.agentUserId,
  });
  if (!judgement.refusal) return judgement.scope === 'seat' ? 'confined' : 'unjudged';
  if (!judgement.hostUnconfined && namingLiftsRefusal(judgement.refusal)
    && await namingLiftsFor(grant, input.agentUserId)) {
    return 'named_unconfined';
  }
  throw new RoomGrantError(
    GRANT_BROKER_REFUSAL_CODE,
    judgement.refusal.detail,
    403,
    { reason: judgement.refusal.reason, decidedBy: judgement.refusal.decidedBy },
  );
};

/**
 * Approval cards share the grant's target audience. A pod grant can post to
 * that pod directly; a seat grant must use the private room between the
 * granter and the seat so no third party can observe its credentials or
 * approval arguments.
 */
const resolveApprovalPodId = async (
  grant: IRoomGrant | Record<string, unknown>,
  connection: ToolConnection,
  agentName?: string,
  instanceId?: string,
): Promise<string> => {
  const target = (grant as Record<string, unknown>).target as { kind?: string; id?: string } | undefined;
  if (!target?.kind || !target.id) {
    throw new RoomGrantError('invalid_target', 'grant target is invalid', 403);
  }
  if (target.kind !== 'seat') return String(target.id);
  if (!connection.ownerUserId) {
    throw new RoomGrantError('connection_mismatch', 'grant connection owner is missing', 403);
  }
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const DMService = require('./dmService');
  const room = await DMService.getOrCreateAgentRoom(
    String(target.id),
    connection.ownerUserId,
    { agentName: agentName || 'grant-broker', instanceId: instanceId || 'default' },
  ).catch((error: unknown) => {
    if (isHostedRoomRefusal(error)) throw new RoomGrantError(error.code, error.message, error.status);
    throw error;
  });
  if (!room?._id) {
    throw new RoomGrantError('approval_unavailable', 'approval room could not be created', 503);
  }
  return String(room._id);
};

/**
 * The connection as a provider sees it: enough to run against, and not the
 * connecting member's user id. Both members are rebuilt field by field rather
 * than spread, so a field added to a connection later cannot reach a provider
 * without this line being read.
 */
const providerConnection = (connection: ToolConnection): ToolConnection => (connection.type === 'hosted-mcp'
  ? { type: 'hosted-mcp', entryId: connection.entryId, connectionId: connection.connectionId }
  : {
    type: 'github-app',
    installationId: connection.installationId,
    app: connection.app,
    ...(connection.repositoryId ? { repositoryId: connection.repositoryId } : {}),
    owner: connection.owner,
    repo: connection.repo,
  });

const asGithubConnection = (connection: ToolConnection): GithubToolConnection => {
  if (connection.type !== 'github-app') {
    throw new RoomGrantError('connection_mismatch', 'grant connection is not a GitHub App installation', 403);
  }
  return connection;
};

/**
 * Every call on a Connect connection, read or write, re-proves the owner's
 * access with their current GitHub user token (F172 HOLD 1, F173). `fresh`
 * skips the 60s per-row cache: an approved call at execute, and a write that
 * runs with no parked approval. Tools rows are never re-proved.
 */
const assertConnectProven = async (
  definition: ToolDefinition,
  connection: ToolConnection,
  options: { fresh?: boolean } = {},
): Promise<void> => {
  if (definition.connectionType !== 'github-app' || connection.type !== 'github-app') return;
  if (connection.app !== 'connect') return;
  await assertConnectStillProven(connection, options);
};

/**
 * Commonly Connect is installed with `issues: read` only, by decision (F174).
 * The issue writes would fail at GitHub after an owner approved them, so they
 * refuse here, before anything parks, in words an agent cannot read as a
 * transient failure or a partial success. Tools rows are unchanged.
 */
export const CONNECT_UNSUPPORTED_TOOLS: ReadonlySet<string> = new Set([
  'github.create_issue',
  'github.close_issue',
  'github.comment_on_issue',
]);
const CONNECT_CANNOT_WRITE_ISSUES_MESSAGE = 'This GitHub connection can read issues but can\'t create, '
  + 'close or comment on them. Nothing was changed on GitHub.';

const connectCannotUse = (definition: ToolDefinition, connection: ToolConnection): boolean => (
  connection.type === 'github-app' && connection.app === 'connect'
  && CONNECT_UNSUPPORTED_TOOLS.has(definition.name)
);

/**
 * For a surface that offers a grant's tools without resolving its connection
 * per tool: drops the tools a Connect row can never run (F174, never offered,
 * so never tried). A connection that will not resolve drops them too; every
 * call on it refuses anyway, and this is an offer, not the gate.
 */
export const withoutToolsConnectionCannotRun = async (
  grant: object,
  definitions: ToolDefinition[],
): Promise<ToolDefinition[]> => {
  const probe = definitions.find((definition) => CONNECT_UNSUPPORTED_TOOLS.has(definition.name));
  if (!probe) return definitions;
  let connection: ToolConnection;
  try {
    connection = await resolveConnection(grant as Record<string, unknown>, probe);
  } catch (error) {
    if (!(error instanceof RoomGrantError)) throw error;
    return definitions.filter((definition) => !CONNECT_UNSUPPORTED_TOOLS.has(definition.name));
  }
  return definitions.filter((definition) => !connectCannotUse(definition, connection));
};

const assertConnectCanUse = (definition: ToolDefinition, connection: ToolConnection): void => {
  if (!connectCannotUse(definition, connection)) return;
  throw new RoomGrantError('connection_cannot_write_issues', CONNECT_CANNOT_WRITE_ISSUES_MESSAGE, 403, {
    retryable: false,
  });
};

const asHostedConnection = (connection: ToolConnection): HostedToolConnection => {
  if (connection.type !== 'hosted-mcp') {
    throw new RoomGrantError('connection_mismatch', 'grant connection is not a hosted-MCP Connection', 403);
  }
  return connection;
};

/**
 * Run a definition against a resolved connection. The pair is discriminated
 * here so a definition can only receive its own connection shape: a hosted tool
 * handed a GitHub connection (or the reverse) refuses with the code
 * `resolveConnection` uses, instead of reading fields that are not there.
 */
const runDefinition = (
  definition: ToolDefinition,
  args: Record<string, unknown>,
  connection: ToolConnection,
  agentUserId: string,
): Promise<unknown> => {
  const provider = providerConnection(connection);
  return definition.connectionType === 'hosted-mcp'
    ? definition.call(args, asHostedConnection(provider))
    : definition.call(args, asGithubConnection(provider), agentUserId);
};

/**
 * The canonical arguments an approval envelope should be judged on. GitHub's
 * envelope carries server-owned repository fields that the executor re-validates
 * and strips; a hosted tool has no such fields, so its arguments are the
 * member's own and pass through untouched.
 */
const prepareApprovalFor = (
  definition: ToolDefinition,
  args: Record<string, unknown>,
  connection: ToolConnection,
  agentUserId: string,
): Promise<Record<string, unknown>> => {
  if (definition.connectionType === 'hosted-mcp') return Promise.resolve(args);
  if (!definition.prepareApproval) return Promise.resolve(args);
  return definition.prepareApproval(args, asGithubConnection(providerConnection(connection)), agentUserId);
};

/** The definition a tool name resolves to: the seeded GitHub record, or a hosted catalogue entry. */
const lookupToolDefinition = (name: string): ToolDefinition | undefined => (
  (toolEnabled(name) ? TOOL_DEFINITIONS[name] : undefined) || findHostedToolDefinition(name)
);

/**
 * The catalogue-owned name an agent is told untrusted content came from. GitHub's
 * text is as outsider-writable as a catalogue vendor's: anyone can file an issue
 * or comment on a public repository.
 */
const untrustedSourceTitleOf = (definition: ToolDefinition): string => (
  definition.connectionType === 'hosted-mcp' ? definition.entryTitle : 'GitHub'
);

const safeReason = (error: unknown): string => {
  if (error instanceof RoomGrantError) return error.code;
  const code = (error as { code?: unknown })?.code;
  if (typeof code === 'string' && code.length <= 255) return code;
  return 'broker_error';
};

/** Vendor diagnostics belong only in the restricted ToolCall trail. */
const stripVendorDiagnostics = (error: unknown): void => {
  if (!(error instanceof RoomGrantError) || !error.details) return;
  const publicDetails = { ...error.details };
  delete publicDetails.vendorStatus;
  delete publicDetails.vendorError;
  delete publicDetails.rpcCode;
  Object.assign(error, { details: publicDetails });
};

export const executionErrorOutcome = (error: unknown): 'refused' | 'failed' | 'pending_approval' => {
  if (error instanceof SeatPushError) return error.statusCode < 500 ? 'refused' : 'failed';
  if (error instanceof HostedMcpCredentialError) {
    // Only the owner-fixable refusals are refused; `client_unavailable` (an
    // instance config fault, F688) and the vendor-side codes are failures.
    return error.code === 'reconnect_required' || error.code === 'connection_mismatch' ? 'refused' : 'failed';
  }
  if (!(error instanceof RoomGrantError)) return 'failed';
  if (error.code === 'approval_required') return 'pending_approval';
  if (error.code === 'provider_error' || error.code === 'provider_unreachable') return 'failed';
  return 'refused';
};

/**
 * Whose credential a refused call would have spent (scope §8, TASK-181).
 *
 * Both catches below record `credentialOwnerId` from a local that is filled the
 * moment `resolveConnection` returns — but the owner refusals happen INSIDE that
 * call, so without this the one trail row whose REASON names the owner is the
 * one row that does not say who they were, and "which suspended person's
 * connection was this" is unanswerable from the ledger. The guard knows the id
 * at the moment it refuses, so it carries it on the error and the catch prefers
 * it. It runs only after the row is proven the grant's own, so the proof-failing
 * refusals carry nothing and still record nobody; a refusal that happens before
 * anything resolves (`tool_not_found`, a grant that does not load) has nothing
 * to name either.
 */
const refusedCredentialOwner = (
  error: unknown,
  resolved: string | undefined,
): string | undefined => (
  error instanceof RoomGrantError && error.credentialOwnerId ? error.credentialOwnerId : resolved
);

/** The grant's and call's facts on a trail row. The ref is shape-checked, so it can't be a URL: it's the seat's own branch name. */
const trailFacts = (
  input: BrokerCallInput,
  grant: IRoomGrant | Record<string, unknown> | undefined,
  startedAt: number,
): Omit<UnwrittenTrailRow, 'credentialOwnerId'> => ({
  podId: grant ? String(((grant as Record<string, unknown>).target as { id?: string })?.id || '') : undefined,
  installationId: grant ? String((grant as Record<string, unknown>).installationId || '') : undefined,
  providerRef: input.tool === 'github.push_branch'
    && typeof (input.args as { ref?: unknown })?.ref === 'string'
    && /^refs\/heads\/[A-Za-z0-9._/-]{1,220}$/.test((input.args as { ref: string }).ref)
    ? (input.args as { ref: string }).ref : undefined,
  durationMs: Math.max(0, Date.now() - startedAt),
});

const recordCall = async (
  input: BrokerCallInput,
  grant: IRoomGrant | Record<string, unknown> | undefined,
  outcome: 'ok' | 'refused' | 'failed' | 'pending_approval',
  startedAt: number,
  reason?: string,
  overrides?: {
    callId?: string;
    approvalId?: string;
    args?: unknown;
    /**
     * The Connection's owner, supplied by the BROKER from the row it resolved
     * (`connection.ownerUserId`) — never by the caller, which is why it sits
     * here rather than in `BrokerCallInput`. A record names the owner only once
     * the row is PROVEN the grant's own: the proof-failing refusals
     * (`connection_mismatch`, `connection_untracked`, `connection_superseded`)
     * name nobody — a superseded row is the re-added one, whose `createdBy`
     * never made the grant — and neither does a refusal that never reached a
     * connection at all. The owner refusals run AFTER that proof, so they carry
     * their id on the error (see `refusedCredentialOwner`).
     */
    credentialOwnerId?: string;
    providerRepo?: string;
    vendorStatus?: number;
    vendorError?: string;
    callerConfinement?: CallerConfinement;
    /**
     * F658: a second person's park on a card that is already waiting. The
     * trail keeps their row, but the record keeps one call per card: the
     * card's resolution closes only the first call's lines, so a second call
     * mirrored here would read as open forever.
     */
    reusedPark?: boolean;
  },
): Promise<string> => {
  const callId = overrides?.callId || `tool_call_${randomUUID()}`;
  await ToolCall.create({
    callId,
    ...trailFacts(input, grant, startedAt),
    grantId: input.grantId,
    agentUserId: input.agentUserId,
    credentialOwnerId: overrides?.credentialOwnerId,
    tool: input.tool,
    argsDigest: digestArgs(overrides?.args === undefined ? input.args : overrides.args),
    at: new Date(startedAt),
    outcome,
    reason,
    vendorStatus: overrides?.vendorStatus,
    vendorError: overrides?.vendorError?.split(/[\r\n]/, 1)[0].slice(0, 200),
    providerRepo: overrides?.providerRepo,
    approvalId: overrides?.approvalId,
    callerConfinement: overrides?.callerConfinement,
    onBehalfOfUserId: input.onBehalfOfUserId,
  });
  // The trail row has committed; the record mirrors it (ADR-033 B1, B2, B5).
  if (!overrides?.reusedPark) recordBrokerCall({
    grant: grant as Record<string, unknown> | undefined,
    callId,
    grantId: input.grantId,
    agentUserId: input.agentUserId,
    tool: input.tool,
    outcome,
    approvalId: overrides?.approvalId,
    credentialOwnerId: overrides?.credentialOwnerId,
    onBehalfOfUserId: input.onBehalfOfUserId,
  });
  return callId;
};

/** A resolved MCP tool error is an executed call that failed at the provider. */
const isToolErrorResult = (result: unknown): boolean => (
  Boolean(result)
  && typeof result === 'object'
  && !Array.isArray(result)
  && (result as { isError?: unknown }).isError === true
);

/** Only definition-declared, shape-checked values may leave an approved write as a receipt. */
const approvedCallReceipt = (
  definition: ToolDefinition,
  result: unknown,
): Record<string, number> | undefined => {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return undefined;
  const values = result as Record<string, unknown>;
  const receipt: Record<string, number> = {};
  for (const field of definition.receipt || []) {
    const value = values[field.field];
    if (field.kind === 'positive-integer' && typeof value === 'number'
      && Number.isSafeInteger(value) && value > 0) receipt[field.field] = value;
  }
  return Object.keys(receipt).length ? receipt : undefined;
};

/** Keep both execution paths' trail semantics in one place. */
const recordExecutionResult = async (
  input: BrokerCallInput,
  grant: IRoomGrant | Record<string, unknown> | undefined,
  result: unknown,
  startedAt: number,
  overrides?: {
    callId?: string;
    approvalId?: string;
    args?: unknown;
    credentialOwnerId?: string;
    providerRepo?: string;
    callerConfinement?: CallerConfinement;
  },
): Promise<{ callId: string; outcome: 'ok' | 'failed' }> => {
  const upstreamToolError = isToolErrorResult(result);
  const outcome = upstreamToolError ? 'failed' : 'ok';
  const callId = await recordCall(
    input,
    grant,
    outcome,
    startedAt,
    upstreamToolError ? 'upstream_tool_error' : undefined,
    overrides,
  );
  return { callId, outcome };
};

const budgetEntriesFor = async (
  grant: IRoomGrant | Record<string, unknown>,
): Promise<Array<{ grantId: string; calls: number; windowMs?: number }>> => {
  const lineage = await getGrantLineage(grant);
  return lineage.reverse().flatMap((item) => {
    const budget = (item as Record<string, unknown>).budget as { calls?: number; windowMs?: number } | undefined;
    if (budget?.calls === undefined) return [];
    return [{
      grantId: String((item as Record<string, unknown>).grantId),
      calls: budget.calls,
      windowMs: budget.windowMs,
    }];
  });
};

/** Mandatory push budget shared by HTTP, MCP, and approved execution. */
const seatPushBudgetEntries = (input: Pick<BrokerCallInput, 'grantId' | 'agentUserId' | 'agentTokenHash'>) => {
  const digest = (value: string) => createHash('sha256').update(value).digest('hex');
  const entry = (key: string) => ({ grantId: `host-gh:push:${key}`, calls: 2, windowMs: 60_000 });
  return [
    entry(`seat:${digest(input.agentUserId)}`),
    entry(`grant:${digest(input.grantId)}`),
    ...(input.agentTokenHash && /^[a-f0-9]{64}$/.test(input.agentTokenHash)
      ? [entry(`token:${input.agentTokenHash}`)] : []),
  ];
};

/**
 * Execute one brokered tool call. The only identity accepted here is the
 * middleware-derived agentUserId; a request argument with that name is never
 * consulted. Membership is loaded for every call so leavers lose access.
 */
export const callTool = async (input: BrokerCallInput): Promise<BrokerCallResult> => {
  if (isLimitedUseTool(input.tool) && input.limitedUse !== true) {
    throw new RoomGrantError(
      'limited_use_native_only',
      'This connector is used only by Commonly-hosted agents on the no-training model.',
      403,
    );
  }
  const startedAt = Date.now();
  const definition = lookupToolDefinition(input.tool);
  let grant: IRoomGrant | Record<string, unknown> | undefined;
  // Whose credential ran (scope §8). Filled the moment the connection resolves,
  // so the refusals and failures below record it too. A refusal that happens
  // before anything resolves leaves it unset — except an owner refusal, which
  // names the owner on the error and is preferred by the catch.
  let credentialOwnerId: string | undefined;
  let providerRepo: string | undefined;
  let callerConfinement: CallerConfinement | undefined;
  // True while the provider call runs: a failure thrown from it may carry the
  // provider's own words (a JSON-RPC error message), so it is marked like a result.
  let inProviderCall = false;

  try {
    grant = await loadGrantForAgent({ grantId: input.grantId, agentUserId: input.agentUserId });
    if (!definition) throw new RoomGrantError('tool_not_found', 'tool is not registered', 404);

    const members = await currentMemberIds(grant);
    await assertGrantUsable({
      grant,
      agentUserId: input.agentUserId,
      currentMemberIds: members,
      tool: definition.name,
      // Required mode comes only from this server-side definition map.
      requiredWriteMode: definition.requiredWriteMode,
    });
    callerConfinement = await assertSeatCanConfine(input, grant);
    await assertOutsiderGrantPodEligible(grant);
    await assertPrWriteRule(grant, definition, isNarrowedCaller(callerConfinement));
    // The call-time half of hostedBrokerToolsForRun's rule: a hosted turn uses a
    // task-bound grant only from inside its task's pod.
    const binding = (grant as { binding?: { podId?: unknown } }).binding;
    if (input.hostedTurn && binding && String(binding.podId) !== String(input.runPodId || '')) {
      throw new RoomGrantError('task_pod_mismatch', 'a task-bound grant is usable only in its task pod', 403);
    }

    const connection = await resolveConnection(grant, definition);
    credentialOwnerId = connection.ownerUserId;
    assertConnectCanUse(definition, connection);
    if (input.tool === 'github.push_branch' && connection.type === 'github-app') {
      providerRepo = `${connection.owner}/${connection.repo}`;
    }
    if (definition.connectionType === 'hosted-mcp') {
      await definition.assess(asHostedConnection(connection));
    }

    // Validate the shape before reserving a budget slot; malformed requests
    // are refusals, not spendable calls.
    const parsedArgs = objectArgs(input.args);
    if (input.tool === 'github.push_branch') parseSeatPushArgs(parsedArgs, input.agentUserId);
    if (definition.connectionType === 'hosted-mcp') {
      // The pinned schema is the authority for top-level argument names. A
      // vendor may accept new parameters before the catalogue is reviewed;
      // do not let a seat send those parameters through an older pin.
      const properties = definition.inputSchema.properties;
      const allowed = properties && typeof properties === 'object' && !Array.isArray(properties)
        ? Object.keys(properties) : [];
      assertNoUnknown(parsedArgs, allowed);
      // And for a read pin, the values (F100): a read runs unapproved.
      assertPinnedArgValues(definition, parsedArgs);
    }

    const irreversible = typeof definition.irreversible === 'function'
      ? definition.irreversible(parsedArgs)
      : definition.irreversible === true;
    // Confirmation is a floor set by the tool: every irreversible operation
    // parks for a human, including when the grant is otherwise full `write`.
    // A `write-with-confirm` grant also confirms every write; full `write`
    // alone is the tier that permits reversible writes to run unattended.
    const requiresConfirmation = irreversible
      || definition.requiresApproval === true
      || (grant.writeMode === 'write-with-confirm' && definition.requiredWriteMode !== 'read');

    // F172 HOLD 1 / F173: a Connect call runs on the owner's CURRENT access,
    // proved before it parks or runs. Reads and parks may use the short
    // per-row cache; a write that runs now, with no approval to re-prove at
    // execute, proves fresh.
    await assertConnectProven(definition, connection, {
      fresh: !requiresConfirmation && definition.requiredWriteMode !== 'read',
    });
    if (requiresConfirmation) {
      const callId = `tool_call_${randomUUID()}`;
      // No guard on `prepareApproval`: the helper answers for both members, and
      // a hosted tool's arguments are simply its own.
      const canonicalArgs = await prepareApprovalFor(definition, parsedArgs, connection, input.agentUserId);
      if (!isPrWriteTool(definition.name)
        && Buffer.byteLength(JSON.stringify(canonicalArgs), 'utf8') > APPROVAL_CARD_ARGS_MAX_BYTES) {
        throw new RoomGrantError(
          'args_too_long_for_card',
          'These arguments are too long for the owner to read on an approval card, so nothing was parked or sent. '
            + 'Make a smaller change.',
          413,
          { retryable: false },
        );
      }
      let proposal: {
        ok: boolean; approvalId?: string; code?: string; reason?: string;
        reused?: boolean; callId?: string; pending?: number; error?: string; onBehalfOfUserId?: string;
      } | undefined;
      try {
        const approvalPodId = await resolveApprovalPodId(
          grant,
          connection,
          input.agentName,
          input.instanceId,
        );
        // The card lives in this pod, so an owner who left would never see it.
        if (!await Pod.exists({ _id: approvalPodId, members: connection.ownerUserId })) {
          throw new RoomGrantError(
            'approver_not_in_pod',
            'The connection\'s owner decides this call and is no longer in this pod, so nothing was parked or sent.',
            403,
            { retryable: false },
          );
        }
        // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
        const approvalService = require('./approvalActionService');
        proposal = await approvalService.proposeAction({
          podId: approvalPodId,
          agentName: input.agentName || 'grant-broker',
          instanceId: input.instanceId || 'default',
          actionType: 'tool_call',
          params: {},
          summary: `${definition.description} (approval required)`,
          ownerUserId: connection.ownerUserId,
          agentUserId: input.agentUserId,
          noOutboundRelay: input.noOutboundRelay,
          runId: input.runId,
          runPodId: input.runPodId,
          approvalExpiresAt: new Date((grant as IRoomGrant).expiresAt),
          toolCall: {
            grantId: String((grant as Record<string, unknown>).grantId || input.grantId),
            callId,
            tool: definition.name,
            canonicalArgs,
            argsDigest: digestArgs(canonicalArgs),
            ...(definition.connectionType === 'hosted-mcp'
              ? { definitionDigest: definition.definitionDigest } : {}),
            // The parked envelope carries the credential owner so the record the
            // DECISION writes (approvalActionService) keeps naming it, even if
            // the Connection row is gone by then (§8).
            credentialOwnerId: connection.ownerUserId,
            // How this caller was judged, so the approved call is judged
            // again against it (TASK-783).
            callerConfinement,
            // F658: who asked, so the rows the decision writes name them too.
            ...(input.onBehalfOfUserId ? { onBehalfOfUserId: input.onBehalfOfUserId } : {}),
          },
        });
      } catch (error) {
        // A proposal failure must never leave a pending ledger row with no
        // approval id. Record the refusal immediately, then surface the same
        // fail-closed error as the explicit `{ ok: false }` branch below.
        //
        // A cause that is already a `RoomGrantError` keeps its own code and
        // status. `resolveApprovalPodId` refuses with `connection_mismatch` or
        // `invalid_target` — both permanent 403s — and relabelling them
        // `approval_unavailable` told the caller to retry something that can
        // never succeed while the ledger recorded a reason that was not the
        // cause. Only an unclassified failure, such as the approval store
        // being unavailable, is `approval_unavailable`.
        const cause = error instanceof RoomGrantError
          ? error
          : new RoomGrantError('approval_unavailable', 'approval card could not be created', 503);
        const refusedCallId = await recordCall(input, grant, 'refused', startedAt, cause.code, {
          callId,
          args: canonicalArgs,
          credentialOwnerId,
          callerConfinement,
        });
        throw new RoomGrantError(cause.code, cause.message, cause.statusCode, {
          recorded: true,
          callId: refusedCallId,
        });
      }
      if (proposal && !proposal.ok && proposal.code === 'approval_queue_full') {
        // F180: the owner already has this seat's cards waiting here. Asking
        // again will not help until they act, so it is not retryable.
        await recordCall(input, grant, 'refused', startedAt, 'approval_queue_full', {
          callId,
          args: canonicalArgs,
          credentialOwnerId,
          callerConfinement,
        });
        throw new RoomGrantError(
          'approval_queue_full',
          proposal.error || 'too many approvals are waiting for the owner',
          429,
          { recorded: true, callId, retryable: false, pending: proposal.pending },
        );
      }
      if (proposal?.ok && proposal.reused && proposal.callId) {
        // F180: the same call is already waiting on the owner. Park again on
        // that approval and its call id; no new card, because there is still
        // only one call to decide.
        // F658: a second person asking for it still gets a parked row of their
        // own, naming them, under this ask's id and that approval's id. The
        // approval id is the join: the row that resolves the card supersedes
        // this one, as it does the first person's. A repeat by the person the
        // card was asked for, or by a run nobody asked for, adds no row.
        if (input.onBehalfOfUserId && String(input.onBehalfOfUserId) !== String(proposal.onBehalfOfUserId || '')) {
          await recordCall(input, grant, 'pending_approval', startedAt, 'approval_required', {
            callId,
            approvalId: proposal.approvalId,
            args: canonicalArgs,
            credentialOwnerId,
            callerConfinement,
            reusedPark: true,
          });
        }
        throw new RoomGrantError('approval_required', 'tool call requires approval', 403, {
          approvalId: proposal.approvalId,
          callId: proposal.callId,
          recorded: true,
        });
      }
      if (proposal && !proposal.ok) {
        // A card the message service refused will be refused again (F180):
        // say so plainly, as a non-retryable refusal. Only a store failure
        // stays the retryable `approval_unavailable`.
        const refusedCard = proposal.code === 'approval_card_refused';
        const code = refusedCard ? 'approval_card_refused' : 'approval_unavailable';
        await recordCall(input, grant, 'refused', startedAt, code, {
          callId,
          args: canonicalArgs,
          credentialOwnerId,
          callerConfinement,
        });
        if (refusedCard) {
          throw new RoomGrantError(
            'approval_card_refused',
            'The approval request for this call could not be posted in the pod'
              + `${proposal.reason ? ` (${proposal.reason})` : ''}, so the call was not parked and nothing ran. `
              + 'Retrying the same call will not help.',
            409,
            { recorded: true, callId, retryable: false, ...(proposal.reason ? { reason: proposal.reason } : {}) },
          );
        }
        throw new RoomGrantError('approval_unavailable', 'approval card could not be created', 503, {
          recorded: true,
          callId,
        });
      }
      await recordCall(input, grant, 'pending_approval', startedAt, 'approval_required', {
        callId,
        approvalId: proposal?.approvalId,
        args: canonicalArgs,
        credentialOwnerId,
        callerConfinement,
      });
      const approvalError = new RoomGrantError(
        'approval_required',
        'tool call requires approval',
        403,
        {
          approvalId: proposal?.approvalId,
          callId,
          recorded: true,
        },
      );
      throw approvalError;
    }

    const budgetEntries = await budgetEntriesFor(grant);
    if (input.tool === 'github.push_branch') budgetEntries.push(...seatPushBudgetEntries(input));
    if (budgetEntries.length > 0) {
      const reserved = await reserveBudgetLineage(budgetEntries);
      if (!reserved) throw new RoomGrantError(
        input.tool === 'github.push_branch' ? 'host_github_push_rate_limited' : 'budget_exhausted',
        'grant call budget is exhausted', input.tool === 'github.push_branch' ? 429 : 403,
      );
    }

    inProviderCall = true;
    const result = await runDefinition(definition, parsedArgs, connection, input.agentUserId);
    inProviderCall = false;
    const recorded = await recordExecutionResult(
      input,
      grant,
      result,
      startedAt,
      { credentialOwnerId, providerRepo, callerConfinement },
    );
    return { ...recorded, result, untrustedSourceTitle: untrustedSourceTitleOf(definition) };
  } catch (error) {
    const reason = safeReason(error);
    // Audit refusals and failures with the token-derived identity. If the
    // audit store itself is unavailable, surface that failure rather than
    // claiming a call happened without a durable trail.
    const outcome = executionErrorOutcome(error);
    const alreadyRecorded = error instanceof RoomGrantError && Boolean(error.details?.recorded);
    const callId = alreadyRecorded
      ? String(error.details?.callId || '')
      : await recordCall(input, grant, outcome, startedAt, reason, {
        credentialOwnerId: refusedCredentialOwner(error, credentialOwnerId),
        callerConfinement,
        providerRepo,
        vendorStatus: error instanceof RoomGrantError && typeof error.details?.vendorStatus === 'number'
          ? error.details.vendorStatus : undefined,
        vendorError: error instanceof RoomGrantError && typeof error.details?.vendorError === 'string'
          ? error.details.vendorError : undefined,
      });
    if (error instanceof RoomGrantError) {
      Object.assign(error, { details: { ...(error.details || {}), ...(callId ? { callId } : {}) } });
    }
    stripVendorDiagnostics(error);
    if (inProviderCall && definition && outcome === 'failed' && error && typeof error === 'object') {
      Object.assign(error, { untrustedSourceTitle: untrustedSourceTitleOf(definition) });
    }
    throw error;
  }
};

interface ApprovedToolCallInput {
  grantId: string;
  agentUserId: string;
  tool: string;
  args: Record<string, unknown>;
  expectedArgsDigest: string;
  expectedDefinitionDigest?: string;
  approvalId: string;
  /** Server-written at park time (the envelope's `callerConfinement`); never a request field. */
  callerConfinement?: CallerConfinement;
  /** The parked row's runtime identity, for judging the seat again. */
  agentName?: string;
  instanceId?: string;
  /** F658: the envelope's `onBehalfOfUserId`, server-written at park time; recorded only. */
  onBehalfOfUserId?: string;
}

/**
 * TASK-783: an approved call is judged again before it runs, because the
 * person decided on a call made earlier and the grant and the seat may both
 * have changed since. One function, so the whole judgement can be read (and
 * bypassed in a reverse check) as one thing:
 *  - the grant is still live, unexpired, in audience, and allows the tool;
 *  - its pod still passes the outsider gate;
 *  - a PR write still has `prWrite` across the lineage;
 *  - for a PR write, or any write a hosted turn parked (F215), the caller is
 *    judged as it was at park: a hosted turn has nothing to confine; a seat
 *    must still be confinable now, or still be named with a naming that lifts
 *    its refusal. Anything else, including a missing record of how it was
 *    judged, refuses `confinement_changed`.
 */
const assertApprovedCallStillPermitted = async (
  grant: IRoomGrant | Record<string, unknown>,
  definition: ToolDefinition,
  input: ApprovedToolCallInput,
): Promise<void> => {
  await assertGrantUsable({
    grant,
    agentUserId: input.agentUserId,
    currentMemberIds: await currentMemberIds(grant),
    tool: definition.name,
    requiredWriteMode: definition.requiredWriteMode,
  });
  await assertOutsiderGrantPodEligible(grant);
  // The caller's half of the write rule is the confinement check below.
  await assertPrWriteRule(grant, definition, false);
  // The park record decides which judgement applies; the agent is judged live.
  const parkedAs = input.callerConfinement;
  if (parkedAs !== 'hosted'
    && (definition.connectionType !== 'github-app' || !isPrWriteTool(definition.name))) return;
  const changed = new RoomGrantError(
    'confinement_changed',
    'the agent\'s sandbox or naming changed since this call was parked; ask again',
    403,
  );
  if (parkedAs === 'hosted') {
    // A hosted turn has nothing to confine only while Commonly runs it.
    if (await hostedCallerStillCommonlyRun({
      agentName: input.agentName, instanceId: input.instanceId, agentUserId: input.agentUserId,
    })) return;
    throw changed;
  }
  if (parkedAs !== 'confined' && parkedAs !== 'unjudged' && parkedAs !== 'named_unconfined') throw changed;
  const judgement = await judgeSeatConfinement({
    agentName: input.agentName,
    instanceId: input.instanceId,
    agentUserId: input.agentUserId,
  });
  if (!judgement.refusal) return;
  if (!judgement.hostUnconfined && namingLiftsRefusal(judgement.refusal)
    && await namingLiftsFor(grant, input.agentUserId)) return;
  throw changed;
};

/** Execute the exact envelope captured by an approval winner. This path never
 * consults request arguments and never re-parks; all normal grant, audience,
 * connection and budget checks still run immediately before the provider. */
export const executeApprovedToolCall = async (
  input: ApprovedToolCallInput,
): Promise<BrokerCallResult> => {
  const startedAt = Date.now();
  const definition = lookupToolDefinition(input.tool);
  let grant: IRoomGrant | Record<string, unknown> | undefined;
  const callId = `tool_call_${randomUUID()}`;
  // Whose credential ran (scope §8), filled when the connection resolves — the
  // parked envelope carries the same value, so a decision after the row's
  // deletion still names the owner. An owner refusal happens inside that
  // resolution and carries its id on the error; the catch prefers it.
  let credentialOwnerId: string | undefined;
  try {
    if (input.expectedDefinitionDigest && !definition) {
      throw new RoomGrantError('definition_digest_mismatch', 'hosted tool changed since approval; ask again', 409);
    }
    if (!definition) throw new RoomGrantError('tool_not_found', 'tool is not registered', 404);
    if (digestArgs(input.args) !== input.expectedArgsDigest) {
      throw new RoomGrantError('args_digest_mismatch', 'approved tool arguments no longer match', 409);
    }
    if (definition.connectionType === 'hosted-mcp'
      && (!input.expectedDefinitionDigest || definition.definitionDigest !== input.expectedDefinitionDigest)) {
      throw new RoomGrantError('definition_digest_mismatch', 'hosted tool changed since approval; ask again', 409);
    }
    grant = (await RoomGrant.findOne({ grantId: input.grantId })) || undefined;
    if (!grant) throw new RoomGrantError('grant_not_found', 'grant not found', 404);
    await assertApprovedCallStillPermitted(grant, definition, input);
    const connection = await resolveConnection(grant, definition);
    credentialOwnerId = connection.ownerUserId;
    assertConnectCanUse(definition, connection);
    if (definition.connectionType === 'hosted-mcp') {
      await definition.assess(asHostedConnection(connection));
    }
    const executionArgs = definition.connectionType === 'github-app'
      ? providerArgsFromApprovedEnvelope(input.args, asGithubConnection(connection))
      : input.args;
    if (input.tool === 'github.push_branch') parseSeatPushArgs(executionArgs, input.agentUserId);
    // Proved again at the moment of the write, never from the cache: an
    // approval can land long after the park.
    await assertConnectProven(definition, connection, { fresh: true });
    const budgetEntries = await budgetEntriesFor(grant);
    if (input.tool === 'github.push_branch') budgetEntries.push(...seatPushBudgetEntries(input));
    if (budgetEntries.length > 0 && !await reserveBudgetLineage(budgetEntries)) {
      throw new RoomGrantError(
        input.tool === 'github.push_branch' ? 'host_github_push_rate_limited' : 'budget_exhausted',
        'grant call budget is exhausted', input.tool === 'github.push_branch' ? 429 : 403,
      );
    }
    const result = await runDefinition(definition, executionArgs, connection, input.agentUserId);
    // From here the provider has acted, so nothing below may report the call as
    // not run: a failed trail write must not reach the catch, which would
    // record this call as failed.
    let recorded: { callId: string; outcome: 'ok' | 'failed'; trailUnwritten?: UnwrittenTrailRow };
    try {
      recorded = await recordExecutionResult(
        { grantId: input.grantId, agentUserId: input.agentUserId, tool: input.tool, args: input.args,
          onBehalfOfUserId: input.onBehalfOfUserId },
        grant,
        result,
        startedAt,
        { callId, approvalId: input.approvalId, args: input.args, credentialOwnerId },
      );
    } catch (trailError) {
      console.error(`[broker] approved call ran but its trail row failed approval=${input.approvalId}:`,
        (trailError as Error).name);
      const facts = trailFacts(
        { grantId: input.grantId, agentUserId: input.agentUserId, tool: input.tool, args: input.args,
          onBehalfOfUserId: input.onBehalfOfUserId },
        grant,
        startedAt,
      );
      recorded = {
        callId,
        outcome: isToolErrorResult(result) ? 'failed' : 'ok',
        trailUnwritten: { ...facts, credentialOwnerId },
      };
    }
    const receipt = recorded.outcome === 'ok' ? approvedCallReceipt(definition, result) : undefined;
    return {
      ...recorded,
      result,
      ...(receipt ? { receipt } : {}),
      ...(definition.connectionType === 'hosted-mcp'
        ? { untrustedSourceTitle: definition.entryTitle } : {}),
    };
  } catch (error) {
    const known = error instanceof RoomGrantError || error instanceof HostedMcpCredentialError
      ? safeReason(error) : 'broker_error';
    // A write whose deadline fired may have landed, so it ends under the code
    // the approval path reads as unknown.
    const unknown = isWriteUnknown(error) && definition?.requiredWriteMode !== 'read';
    const reason = unknown ? APPROVAL_OUTCOME_UNKNOWN : known;
    const outcome = executionErrorOutcome(error);
    try {
      await recordCall(
        { grantId: input.grantId, agentUserId: input.agentUserId, tool: input.tool, args: input.args,
          onBehalfOfUserId: input.onBehalfOfUserId },
        grant,
        outcome,
        startedAt,
        reason,
        {
          callId,
          approvalId: input.approvalId,
          args: input.args,
          credentialOwnerId: refusedCredentialOwner(error, credentialOwnerId),
          vendorStatus: error instanceof RoomGrantError && typeof error.details?.vendorStatus === 'number'
            ? error.details.vendorStatus : undefined,
          vendorError: error instanceof RoomGrantError && typeof error.details?.vendorError === 'string'
            ? error.details.vendorError : undefined,
        },
      );
    } catch (trailError) {
      if (!unknown) throw trailError;
      // The store error must not replace the unknown code. The approval writes
      // the trail row itself.
      console.error(`[broker] unknown-outcome trail not written call=${callId}:`, (trailError as Error).message);
      throw new RoomGrantError(reason, 'approved tool call did not run', 502, { callId, outcome, recorded: false });
    }
    // The caller needs the trail identity and classification, never the
    // provider's message. This is the approved path only; its resolver turns
    // these facts into the card and the seat's event.
    throw new RoomGrantError(reason, 'approved tool call did not run',
      error instanceof RoomGrantError ? error.statusCode : 502,
      { callId, outcome, recorded: true });
  }
};

// Exported for route tests and for the MCP catalogue projection.
export default {
  callTool,
  executeApprovedToolCall,
  allToolDefinitions,
  getToolDefinitions,
  listToolsForGrant,
  TOOL_DEFINITIONS,
};

// CJS compat: let require() return the default export directly.
// eslint-disable-next-line @typescript-eslint/no-require-imports
module.exports = exports["default"];
Object.assign(module.exports, exports);
