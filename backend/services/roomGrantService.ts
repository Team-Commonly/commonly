import { randomUUID } from 'crypto';
import { recordGrantExpired, recordGrantsRevoked } from './brokerRecordService';
import { noteRevokedGrants } from './grantRemovalCueService';
import { Types } from 'mongoose';
import Task from '../models/Task';
import Pod from '../models/Pod';
import User from '../models/User';
import RoomGrant, {
  IRoomGrant,
  IRoomGrantByoConsent,
  IRoomGrantBudget,
  RoomGrantRevocationReason,
  RoomGrantTargetKind,
  RoomGrantTaskBinding,
  RoomGrantWriteMode,
} from '../models/RoomGrant';
import { BOARD_ACTOR, emitRecord, SERVER_ACTOR, type RecordActor } from './recordService';
import { describeError } from '../utils/safeErrorLog';

export interface RoomGrantCreateInput {
  grantId?: string;
  binding?: RoomGrantTaskBinding;
  connectionId: string;
  installationId: string;
  target: { kind: RoomGrantTargetKind; id: string };
  tools: string[];
  writeMode: RoomGrantWriteMode;
  budget?: IRoomGrantBudget;
  audience: string[];
  /** F94: set by the mint route after its checks, never copied from the body. */
  byoAgents?: string[];
  byoConsent?: IRoomGrantByoConsent;
  /** TASK-783: set by the mint route after its checks, or inherited by a child; never copied from the body. */
  prWrite?: boolean;
  expiresAt: Date | string | number;
  brokerId: string;
  parentGrantId?: string;
  /** The Integration row `_id` the route resolved; set by the mint, never the body. */
  connectionRowId?: string;
  /** The row's owner at mint; set by the mint, never the body. */
  ownerId?: string;
  /** Who issued it, from authentication; set by the route, never the body. */
  issuer?: RecordActor | null;
}

interface RoomGrantAttenuationInput {
  binding?: RoomGrantTaskBinding | null;
  parentGrantId: string;
  tools?: string[];
  writeMode?: RoomGrantWriteMode;
  budget?: IRoomGrantBudget;
  audience?: string[];
  expiresAt?: Date | string | number;
  /** TASK-783: only `false` is meaningful (drop the scope); a child can never add it. */
  prWrite?: boolean;
  /** Accepted for API compatibility but never copied into the row. */
  grantId?: string;
  /** The delegating agent, from authentication; set by the route, never the body. */
  issuer?: RecordActor | null;
}

interface GrantUsabilityOptions {
  grant?: IRoomGrant | Record<string, unknown>;
  grantId?: string;
  agentUserId?: string;
  currentMemberIds?: string[];
  tool?: string;
  requiredWriteMode?: RoomGrantWriteMode;
}

export class RoomGrantError extends Error {
  readonly code: string;
  readonly statusCode: number;
  readonly details?: Record<string, unknown>;
  // For the restricted ToolCall trail. Every route serializes `details`, so this
  // stays off it.
  readonly credentialOwnerId?: string;

  constructor(
    code: string, message: string, statusCode = 400, details?: Record<string, unknown>, credentialOwnerId?: string,
  ) {
    super(message);
    this.name = 'RoomGrantError';
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
    this.credentialOwnerId = credentialOwnerId;
  }
}

const WRITE_MODE_RANK: Record<RoomGrantWriteMode, number> = {
  read: 0,
  'write-with-confirm': 1,
  write: 2,
};

const asId = (value: unknown, field: string): string => {
  const id = String(value ?? '').trim();
  if (!id) throw new RoomGrantError('invalid_grant', `${field} is required`);
  return id;
};

const uniqueStrings = (values: unknown, field: string): string[] => {
  if (!Array.isArray(values)) throw new RoomGrantError('invalid_grant', `${field} must be an array`);
  return Array.from(new Set(values.map((value) => asId(value, field))));
};

const asDate = (value: unknown, field: string): Date => {
  const date = value instanceof Date ? new Date(value.getTime()) : new Date(value as string | number);
  if (Number.isNaN(date.getTime())) throw new RoomGrantError('invalid_grant', `${field} must be a valid date`);
  return date;
};

const validateWriteMode = (value: unknown): RoomGrantWriteMode => {
  if (value !== 'read' && value !== 'write' && value !== 'write-with-confirm') {
    throw new RoomGrantError('invalid_write_mode', 'writeMode must be read, write, or write-with-confirm');
  }
  return value;
};

const validateTargetKind = (value: unknown): RoomGrantTargetKind => {
  if (value !== 'pod' && value !== 'seat') {
    throw new RoomGrantError('invalid_target', 'target.kind must be pod or seat');
  }
  return value;
};

const normalizeBudget = (budget: IRoomGrantBudget | undefined): IRoomGrantBudget | undefined => {
  if (budget === undefined || budget === null) return undefined;
  if (typeof budget !== 'object') throw new RoomGrantError('invalid_budget', 'budget must be an object');
  const result: IRoomGrantBudget = {};
  if (budget.calls !== undefined) {
    if (!Number.isInteger(budget.calls) || budget.calls < 0) {
      throw new RoomGrantError('invalid_budget', 'budget.calls must be a non-negative integer');
    }
    result.calls = budget.calls;
  }
  if (budget.windowMs !== undefined) {
    if (!Number.isInteger(budget.windowMs) || budget.windowMs < 1) {
      throw new RoomGrantError('invalid_budget', 'budget.windowMs must be a positive integer');
    }
    result.windowMs = budget.windowMs;
  }
  return result;
};

const budgetFieldIsNarrower = (
  child: number | undefined,
  parent: number | undefined,
  field: string,
): boolean => {
  // An omitted parent limit is unlimited. A child may introduce a limit, but
  // may not turn a finite parent limit into an unlimited one.
  if (parent === undefined) return true;
  if (child === undefined) {
    throw new RoomGrantError('grant_not_attenuated', `child budget.${field} cannot be wider than its parent`);
  }
  return child <= parent;
};

const assertBudgetAttenuated = (
  child: IRoomGrantBudget | undefined,
  parent: IRoomGrantBudget | undefined,
): void => {
  if (!parent && !child) return;
  if (!budgetFieldIsNarrower(child?.calls, parent?.calls, 'calls')) {
    throw new RoomGrantError('grant_not_attenuated', 'child budget.calls cannot exceed its parent');
  }

  // A calls-only parent is a lifetime cap. Adding a window would reset that
  // cap repeatedly and therefore widen it, even if the child keeps the same
  // calls value (for example, 10-ever -> 10-per-millisecond).
  if (
    parent?.calls !== undefined
    && parent.windowMs === undefined
    && child?.windowMs !== undefined
  ) {
    throw new RoomGrantError('grant_not_attenuated', 'child budget.windowMs cannot be added to a lifetime cap');
  }

  // A window is not independently narrower when it changes: the capability
  // is a call rate. A shorter window at the same call count is wider, while a
  // longer window is narrower. Compare the two rates after the per-field
  // unbounded checks above, rather than comparing windowMs in isolation.
  if (
    child?.calls !== undefined
    && child.windowMs !== undefined
    && parent?.calls !== undefined
    && parent.windowMs !== undefined
    && child.calls / child.windowMs > parent.calls / parent.windowMs
  ) {
    throw new RoomGrantError('grant_not_attenuated', 'child budget call rate cannot exceed its parent');
  }
};

const mergeBudget = (
  parent: IRoomGrantBudget | undefined,
  requested: IRoomGrantBudget | undefined,
): IRoomGrantBudget | undefined => {
  if (requested === undefined) {
    if (!parent) return undefined;
    return normalizeBudget({ calls: parent.calls, windowMs: parent.windowMs });
  }
  return normalizeBudget({
    calls: requested.calls === undefined ? parent?.calls : requested.calls,
    windowMs: requested.windowMs === undefined ? parent?.windowMs : requested.windowMs,
  });
};

const readGrantValue = <T>(grant: IRoomGrant | Record<string, unknown>, key: string): T =>
  (grant as Record<string, unknown>)[key] as T;

const grantIsRevoked = (grant: IRoomGrant | Record<string, unknown>): boolean => {
  const revokedAt = readGrantValue<unknown>(grant, 'revokedAt');
  return revokedAt !== undefined && revokedAt !== null;
};

const grantIsExpired = (grant: IRoomGrant | Record<string, unknown>, now = new Date()): boolean => {
  const expiresAt = readGrantValue<unknown>(grant, 'expiresAt');
  return !expiresAt || asDate(expiresAt, 'expiresAt').getTime() <= now.getTime();
};

const loadGrantLineage = async (
  grant: IRoomGrant | Record<string, unknown>,
): Promise<Array<IRoomGrant | Record<string, unknown>>> => {
  const lineage: Array<IRoomGrant | Record<string, unknown>> = [grant];
  const seen = new Set<string>();
  let current: IRoomGrant | Record<string, unknown> = grant;
  let parentGrantId = readGrantValue<unknown>(current, 'parentGrantId');
  while (parentGrantId) {
    const parentId = String(parentGrantId);
    if (seen.has(parentId)) {
      throw new RoomGrantError('grant_invalid_lineage', 'grant lineage contains a cycle', 403);
    }
    seen.add(parentId);
    const parent = await RoomGrant.findOne({ grantId: parentId });
    if (!parent) throw new RoomGrantError('grant_not_found', 'grant parent not found', 404);
    lineage.push(parent);
    current = parent;
    parentGrantId = readGrantValue<unknown>(current, 'parentGrantId');
  }
  return lineage;
};

/** Return the grant and its parents, ordered child-first for callers that
 * need to inspect lineage. Usability still performs the active/revoked checks
 * separately so this helper does not weaken the broker guard. */
export const getGrantLineage = loadGrantLineage;

const assertGrantLineageActive = async (
  grant: IRoomGrant | Record<string, unknown>,
  now = new Date(),
): Promise<Array<IRoomGrant | Record<string, unknown>>> => {
  const lineage = await loadGrantLineage(grant);
  for (const item of lineage) {
    if (grantIsRevoked(item)) throw new RoomGrantError('grant_revoked', 'grant lineage is revoked', 403);
    if (grantIsExpired(item, now)) {
      recordGrantExpired(item);
      throw new RoomGrantError('grant_expired', 'grant lineage is expired', 403);
    }
  }
  return lineage;
};

// Guarded on `revokedAt: null`: a close that already revoked this grant keeps
// its own timestamp and reason, so the close's record line still names it.
const markMintedGrantRejected = async (grantId: string, error: RoomGrantError): Promise<never> => {
  await RoomGrant.updateOne({ grantId, revokedAt: null }, { $set: { revokedAt: new Date(),
    ...(error.code === 'task_closed' ? { revocationReason: 'task.done' } : {}),
  } });
  throw error;
};

/**
 * Runs after the close write commits. That write already moved the task's
 * grantEpoch, so every bound grant is refused at use from that instant; this
 * write records the revocation. A failure is logged, not thrown: a 500 after a
 * committed close would skip the caller's remaining close work, and a retry
 * finds the task done and never reaches this hook again.
 */
export const onTaskClosed = async (task: {
  podId?: unknown; taskId?: string; status?: string; grantEpoch?: number;
}): Promise<void> => {
  if (task.status !== 'done' || !task.podId || !task.taskId) return;
  try {
    await revokeTaskGrants({ podId: String(task.podId), taskId: task.taskId, closedEpoch: task.grantEpoch || 1 });
  } catch (error) {
    console.error('[grants] task.done revocation write failed for %s/%s; the epoch fence still refuses its grants',
      String(task.podId), task.taskId, error);
  }
};

export const effectiveAudience = (
  grant: Pick<IRoomGrant, 'audience'> | { audience?: string[] },
  currentMemberIds: string[],
): string[] => {
  const current = new Set(currentMemberIds.map((id) => String(id)));
  return Array.from(new Set((grant.audience || []).map(String))).filter((id) => current.has(id));
};

/** Task IDs are pod-local: always resolve the complete board tuple. */
export const normalizeTaskBinding = (value: unknown): RoomGrantTaskBinding | undefined => {
  if (value === undefined) return undefined;
  const binding = value as Partial<Record<keyof RoomGrantTaskBinding, unknown>> | null;
  if (!binding || typeof binding.taskId !== 'string' || !binding.taskId.trim()
    || typeof binding.podId !== 'string' || !Types.ObjectId.isValid(binding.podId)) {
    throw new RoomGrantError('invalid_task_binding', 'binding requires taskId and podId');
  }
  if (binding.endsOn !== undefined && binding.endsOn !== 'task.done') {
    throw new RoomGrantError(
      'invalid_task_binding',
      "binding.endsOn must be 'task.done': a task-bound grant ends when its task closes",
    );
  }
  return { taskId: binding.taskId.trim(), podId: new Types.ObjectId(binding.podId).toHexString(), endsOn: 'task.done' };
};

const loadOpenBoundTask = async (binding: RoomGrantTaskBinding) => {
  const task = await Task.findOne({ taskId: binding.taskId, podId: binding.podId })
    .select('status grantEpoch claimedBy claimedByUserId claimedAt claimExpiresAt').lean();
  if (!task) throw new RoomGrantError('task_not_found', 'bound task not found', 404);
  if (task.status === 'done') throw new RoomGrantError('task_closed', 'bound task is closed', 403);
  return task;
};

const assertTaskBindingTarget = async (binding: RoomGrantTaskBinding, target: RoomGrantCreateInput['target']) => {
  if (target.kind === 'pod') {
    if (String(target.id) !== binding.podId) {
      throw new RoomGrantError('invalid_task_binding', 'bound task must be in the target pod');
    }
  } else {
    const pod = await Pod.findById(binding.podId).select('members').lean();
    if (!pod || !(pod.members || []).some((id) => String(id) === String(target.id))) {
      throw new RoomGrantError('invalid_task_binding', 'target seat must belong to the bound task pod');
    }
  }
};

const assertBoundTaskOpen = async (grant: IRoomGrant | Record<string, unknown>) => {
  const binding = normalizeTaskBinding(readGrantValue(grant, 'binding'));
  if (!binding) return;
  const task = await loadOpenBoundTask(binding);
  if ((task.grantEpoch || 0) !== readGrantValue<number>(grant, 'taskEpoch')) {
    throw new RoomGrantError('task_closed', 'bound task has closed since this grant was issued', 403);
  }
};

/** A selector is not authority: the authenticated caller must hold the board's live lease. */
const assertTaskContext = async (grant: IRoomGrant | Record<string, unknown>, options: GrantUsabilityOptions) => {
  const binding = normalizeTaskBinding(readGrantValue(grant, 'binding'));
  if (!binding) return;
  const task = await loadOpenBoundTask(binding);
  const expiresAt = task.claimExpiresAt;
  if (task.status !== 'claimed' || !expiresAt || new Date(expiresAt).getTime() <= Date.now()) {
    throw new RoomGrantError('task_claim_required', 'bound task requires a live claim', 403);
  }
  // Older runtime-token claims already stored the User ID. Name-only legacy
  // claims need a fresh claim: instance names are not globally unique identities.
  const claimant = task.claimedByUserId === undefined
    ? (Types.ObjectId.isValid(String(task.claimedBy || '')) ? task.claimedBy : null)
    : task.claimedByUserId;
  if (!claimant || claimant !== options.agentUserId) {
    throw new RoomGrantError('task_claim_required', 'claim the bound task as this agent before using its grant', 403);
  }
  const pod = await Pod.findById(binding.podId).select('members').lean();
  if (!pod || !(pod.members || []).some((id) => String(id) === options.agentUserId)) {
    throw new RoomGrantError('not_in_audience', 'agent is no longer in the bound task pod', 403);
  }
};

/**
 * Hook successful close transitions. An old close never revokes new grants issued after reopen.
 * Each grant is revoked by its own guarded write, and the record line names
 * exactly the grants those writes matched. Reading back by `revokedAt` instead
 * would also name a grant a refused mint revoked in the same millisecond with
 * the same reason. A grant an earlier close or another writer revoked keeps its
 * own timestamp and is not named again.
 */
export const revokeTaskGrants = async ({ taskId, podId, closedEpoch }: Pick<RoomGrantTaskBinding, 'taskId' | 'podId'>
  & { closedEpoch: number }): Promise<number> => {
  const filter = {
    'binding.taskId': taskId, 'binding.podId': podId,
    taskEpoch: { $lt: closedEpoch }, revokedAt: null,
  };
  const candidates = await RoomGrant.find(filter).select('grantId').lean();
  const revokedAt = new Date();
  // allSettled, not all: a write that committed stays revoked even when a
  // sibling write fails, and no later close can name it (its filter needs
  // `revokedAt: null`), so the line is written for every match before the
  // failure is rethrown to the caller's log.
  const settled = await Promise.allSettled(candidates.map(({ grantId }) => RoomGrant.findOneAndUpdate(
    { ...filter, grantId },
    { $set: { revokedAt, revocationReason: 'task.done' } },
    { projection: { grantId: 1 }, lean: true },
  )));
  const grantIds = Array.from(new Set(settled.flatMap((result) => (
    result.status === 'fulfilled' && result.value ? [String(result.value.grantId)] : []))));
  // ADR-033 §4: the close's own task.done line is queued first, by the caller.
  if (grantIds.length) {
    emitRecord({ podId, taskId }, `grant.revoked/task.done/${closedEpoch}`, [
      { kind: 'grant.revoked', actor: BOARD_ACTOR, data: { grantIds, reason: 'task.done' } },
    ]);
  }
  const failure = settled.find((result): result is PromiseRejectedResult => result.status === 'rejected');
  if (failure) throw failure.reason;
  return grantIds.length;
};

/**
 * The record's grant.issued line, for a task-bound grant only: a record chain
 * is one task's, and the line's binding must name that chain's task. Unbound
 * issuance has no task chain to land on and belongs to the grant writers
 * (TASK-513). Never throws, and runs only after every post-insert check passed.
 */
const recordGrantIssued = (grant: IRoomGrant, issuer: RecordActor | null | undefined): void => {
  const binding = normalizeTaskBinding(grant.binding);
  if (!binding) return;
  const calls = grant.budget?.calls;
  const windowMs = grant.budget?.windowMs;
  const budget = typeof calls === 'number' || typeof windowMs === 'number'
    ? { ...(typeof calls === 'number' ? { calls } : {}), ...(typeof windowMs === 'number' ? { windowMs } : {}) }
    : undefined;
  emitRecord({ podId: binding.podId, taskId: binding.taskId }, `grant.issued/${grant.grantId}`, [{
    kind: 'grant.issued',
    // Explicit, because the format's default reads issuedBy as a human: an
    // agent delegating a child is named as the agent it is.
    actor: issuer ?? null,
    connectionOwner: grant.ownerId,
    data: {
      grantId: grant.grantId,
      ...(grant.parentGrantId ? { parentGrantId: grant.parentGrantId } : {}),
      scope: {
        connectionId: grant.connectionId,
        tools: [...grant.tools],
        writeMode: grant.writeMode,
        ...(budget ? { budget } : {}),
        audience: (grant.audience || []).map(String),
      },
      target: { kind: grant.target.kind, id: String(grant.target.id) },
      ...(issuer?.id ? { issuedBy: issuer.id } : {}),
      expiresAt: new Date(grant.expiresAt).toISOString(),
      binding,
    },
  }]);
};

export const mintGrant = async (input: RoomGrantCreateInput): Promise<IRoomGrant> => {
  if (input.expiresAt === undefined || input.expiresAt === null || input.expiresAt === '') {
    throw new RoomGrantError('missing_expiry', 'expiresAt is required');
  }
  const grantId = input.grantId ? asId(input.grantId, 'grantId') : `grant_${randomUUID()}`;
  const parentGrantId = input.parentGrantId ? asId(input.parentGrantId, 'parentGrantId') : undefined;
  let rootGrantId = grantId;
  let inheritedBinding: RoomGrantTaskBinding | undefined;
  if (parentGrantId) {
    const parent = await RoomGrant.findOne({ grantId: parentGrantId });
    if (!parent) throw new RoomGrantError('grant_not_found', 'parent grant not found', 404);
    const lineage = await assertGrantLineageActive(parent);
    await assertBoundTaskOpen(parent);
    inheritedBinding = normalizeTaskBinding(parent.binding);
    const root = lineage[lineage.length - 1];
    rootGrantId = String(readGrantValue<string>(root, 'rootGrantId') || readGrantValue<string>(root, 'grantId'));
  }
  const expiresAt = asDate(input.expiresAt, 'expiresAt');
  if (expiresAt.getTime() <= Date.now()) {
    throw new RoomGrantError('invalid_expiry', 'expiresAt must be in the future');
  }
  const budget = normalizeBudget(input.budget);
  const suppliedBinding = normalizeTaskBinding(input.binding);
  if (inheritedBinding && suppliedBinding && JSON.stringify(suppliedBinding) !== JSON.stringify(inheritedBinding)) {
    throw new RoomGrantError('grant_not_attenuated', 'a child cannot change its task binding');
  }
  const binding = suppliedBinding || inheritedBinding;
  if (binding) await assertTaskBindingTarget(binding, input.target);
  const taskEpoch = binding ? (await loadOpenBoundTask(binding)).grantEpoch || 0 : undefined;
  const grant = await RoomGrant.create({
    grantId,
    binding,
    taskEpoch,
    connectionId: asId(input.connectionId, 'connectionId'),
    installationId: asId(input.installationId, 'installationId'),
    target: {
      kind: validateTargetKind(input.target?.kind),
      id: asId(input.target?.id, 'target.id'),
    },
    tools: uniqueStrings(input.tools, 'tools'),
    writeMode: validateWriteMode(input.writeMode),
    budget,
    audience: uniqueStrings(input.audience, 'audience'),
    // The consent is kept whenever there is one, even for a child that names
    // nobody: the pod gate exempts by it (F94). The mint route only builds one
    // with named agents.
    ...(input.byoConsent
      ? { byoAgents: uniqueStrings(input.byoAgents || [], 'byoAgents'), byoConsent: input.byoConsent } : {}),
    // Stored only when exactly true, so a read of the field cannot meet a
    // truthy non-boolean.
    ...(input.prWrite === true ? { prWrite: true } : {}),
    expiresAt,
    parentGrantId,
    rootGrantId,
    brokerId: asId(input.brokerId, 'brokerId'),
    connectionRowId: input.connectionRowId ? asId(input.connectionRowId, 'connectionRowId') : null,
    ownerId: input.ownerId ? asId(input.ownerId, 'ownerId') : null,
  });

  // Re-read the root after insertion. A revoke can race the pre-insert check;
  // in that case the cascade cannot see this child yet, so mark it revoked
  // here and refuse to hand out a live descendant.
  if (parentGrantId) {
    const root = await RoomGrant.findOne({ grantId: rootGrantId }).select('revokedAt expiresAt').lean();
    if (!root) {
      return markMintedGrantRejected(
        grantId,
        new RoomGrantError('grant_not_found', 'grant root not found', 404),
      );
    }
    if (grantIsRevoked(root)) {
      return markMintedGrantRejected(
        grantId,
        new RoomGrantError('grant_revoked', 'grant root is revoked', 403),
      );
    }
    if (grantIsExpired(root)) {
      return markMintedGrantRejected(
        grantId,
        new RoomGrantError('grant_expired', 'grant root is expired', 403),
      );
    }

    // The root check closes the common race, while this second lineage read
    // also covers a revoked intermediate parent in a deeper delegation tree.
    const persistedParent = await RoomGrant.findOne({ grantId: parentGrantId });
    if (!persistedParent) {
      return markMintedGrantRejected(
        grantId,
        new RoomGrantError('grant_not_found', 'grant parent not found', 404),
      );
    }
    try {
      await assertGrantLineageActive(persistedParent);
      await assertBoundTaskOpen(persistedParent);
    } catch (error) {
      if (error instanceof RoomGrantError) return markMintedGrantRejected(grantId, error);
      throw error;
    }
  }
  // Close can commit between the first task read and the grant insertion.
  if (binding) {
    try { await assertBoundTaskOpen(grant); } catch (error) {
      if (error instanceof RoomGrantError) return markMintedGrantRejected(grantId, error);
      throw error;
    }
  }
  recordGrantIssued(grant, input.issuer);
  return grant;
};

// The public name mirrors the ADR and makes the route's intent explicit.
export const createGrant = mintGrant;

export const attenuateGrant = async (input: RoomGrantAttenuationInput): Promise<IRoomGrant> => {
  const parentGrantId = asId(input.parentGrantId, 'parentGrantId');
  // Load the parent by its server-side id. No parent capabilities are accepted
  // from the request body, which is the critical attenuation boundary.
  const parent = await RoomGrant.findOne({ grantId: parentGrantId });
  if (!parent) throw new RoomGrantError('grant_not_found', 'parent grant not found', 404);
  await assertGrantLineageActive(parent);
  await assertBoundTaskOpen(parent);
  const parentBinding = normalizeTaskBinding(parent.binding);
  const binding = input.binding === undefined ? parentBinding
    : input.binding === null ? undefined : normalizeTaskBinding(input.binding);
  if (parentBinding && JSON.stringify(binding) !== JSON.stringify(parentBinding)) {
    throw new RoomGrantError('grant_not_attenuated', 'a child cannot remove or change its task binding');
  }
  const parentExpiry = asDate(parent.expiresAt, 'expiresAt');

  const tools = input.tools === undefined ? [...parent.tools] : uniqueStrings(input.tools, 'tools');
  const parentTools = new Set(parent.tools.map(String));
  const outsideTools = tools.filter((tool) => !parentTools.has(tool));
  if (outsideTools.length) {
    throw new RoomGrantError(
      'grant_not_attenuated',
      `child tools must be a subset of parent tools: ${outsideTools.join(', ')}`,
      400,
      { tools: outsideTools },
    );
  }

  const writeMode = input.writeMode === undefined ? parent.writeMode : validateWriteMode(input.writeMode);
  if (WRITE_MODE_RANK[writeMode] > WRITE_MODE_RANK[parent.writeMode]) {
    throw new RoomGrantError('grant_not_attenuated', 'child writeMode cannot be stronger than its parent');
  }

  // TASK-783: a child keeps the parent's PR access unless it drops it, and
  // never gains it. A read child holds no write, so it holds no PR access.
  if (input.prWrite !== undefined && typeof input.prWrite !== 'boolean') {
    throw new RoomGrantError('invalid_grant', 'prWrite must be a boolean');
  }
  if (input.prWrite === true && parent.prWrite !== true) {
    throw new RoomGrantError('grant_not_attenuated', 'a child cannot add pull-request access');
  }
  const prWrite = parent.prWrite === true && input.prWrite !== false && writeMode !== 'read';

  const requestedBudget = normalizeBudget(input.budget);
  const budget = mergeBudget(parent.budget, requestedBudget);
  assertBudgetAttenuated(budget, parent.budget);

  const audience = input.audience === undefined
    ? [...parent.audience]
    : uniqueStrings(input.audience, 'audience');
  const parentAudience = new Set(parent.audience.map(String));
  const outsideAudience = audience.filter((id) => !parentAudience.has(id));
  if (outsideAudience.length) {
    throw new RoomGrantError('grant_not_attenuated', 'child audience must be a subset of parent audience', 400, {
      audience: outsideAudience,
    });
  }

  const requestedExpiry = input.expiresAt === undefined
    ? new Date(parentExpiry)
    : asDate(input.expiresAt, 'expiresAt');
  // The plan deliberately clamps a later child expiry rather than rejecting it.
  const expiresAt = requestedExpiry.getTime() > parentExpiry.getTime()
    ? new Date(parentExpiry)
    : requestedExpiry;
  if (expiresAt.getTime() <= Date.now()) {
    throw new RoomGrantError('invalid_expiry', 'expiresAt must be in the future');
  }

  return mintGrant({
    binding,
    connectionId: parent.connectionId,
    installationId: parent.installationId,
    target: { kind: parent.target.kind, id: parent.target.id },
    tools,
    writeMode,
    budget,
    audience,
    // A child names only the parent's BYO agents it still reaches, under the
    // parent's consent; it can never name a new one. The consent rides even
    // when the child names nobody: the pod gate exempts by it, so a grandchild
    // of a child scoped away from the agent still works in the shared pod.
    ...(parent.byoConsent ? {
      byoAgents: (parent.byoAgents || []).map(String).filter((id) => audience.includes(id)),
      byoConsent: parent.byoConsent,
    } : {}),
    ...(prWrite ? { prWrite: true } : {}),
    expiresAt,
    parentGrantId,
    brokerId: parent.brokerId,
    // A child inherits the parent's binding, bound or unbound, so attenuation
    // can never re-bind a grant to whoever holds the connection now.
    connectionRowId: parent.connectionRowId || undefined,
    ownerId: parent.ownerId || undefined,
    issuer: input.issuer,
  });
};

/**
 * The `revokedBy` of a revocation no person asked for (F174: a takeover ending
 * the previous owner's grants). It is the record format's server actor id, so
 * the grant.revoked line names the system rather than a user.
 */
export const SYSTEM_REVOKER = SERVER_ACTOR.id;

interface RevokeGrantOptions {
  /**
   * F181: false when the owner is reconnecting (an OAuth account change, a
   * re-pasted key), so the agents are not told the owner removed the connector.
   */
  cue?: boolean;
  /** Stored on each moved row when the revoke has a cause other than a person's revoke (F660). */
  reason?: RoomGrantRevocationReason;
}

export const revokeGrant = async (
  grantId: string,
  revokedBy: string,
  options: RevokeGrantOptions = {},
): Promise<number> => {
  const id = asId(grantId, 'grantId');
  const actor = asId(revokedBy, 'revokedBy');
  const root = await RoomGrant.findOne({ grantId: id }).select('grantId').lean();
  if (!root) throw new RoomGrantError('grant_not_found', 'grant not found', 404);
  const moved = await RoomGrant.revokeCascadeMoved(id, actor, ...(options.reason ? [options.reason] : []));
  recordGrantsRevoked(id, moved, actor);
  // F181: every agent that held one of these grants is told on its next
  // mention that the connector was taken away. The revoke has already
  // committed, so a failure here costs the cue, never the revoke.
  if (options.cue === false) return moved.length;
  await noteRevokedGrants(moved.map((grant) => grant.grantId), actor).catch((error: Error) => {
    console.error('[room-grant] removal cue not recorded:', error.message);
  });
  return moved.length;
};

/**
 * The per-tool half of `assertGrantUsable`, split out so a surface that has to
 * answer "what would this grant be allowed to call" can ask the same question
 * per candidate without re-running the grant-level checks or a lineage query
 * per tool (TASK-146). `assertGrantUsable` delegates here, so the call path and
 * the list path cannot drift into two definitions of the same rule.
 */
export const assertGrantToolAllowed = (
  grant: IRoomGrant | Record<string, unknown>,
  options: Pick<GrantUsabilityOptions, 'tool' | 'requiredWriteMode'>,
): void => {
  if (options.tool !== undefined) {
    const tools = (readGrantValue<string[]>(grant, 'tools') || []).map(String);
    if (!tools.includes(options.tool)) {
      throw new RoomGrantError('tool_not_allowed', `tool is not allowed by this grant: ${options.tool}`, 403);
    }
  }
  if (options.requiredWriteMode !== undefined) {
    const actualMode = readGrantValue<RoomGrantWriteMode>(grant, 'writeMode');
    if (WRITE_MODE_RANK[options.requiredWriteMode] > WRITE_MODE_RANK[actualMode]) {
      throw new RoomGrantError('write_mode_not_allowed', 'tool requires a stronger write mode than this grant', 403);
    }
  }
};

const OBJECT_ID_PATTERN = /^[a-f\d]{24}$/i;

/** The owner a grant is judged by, of any target kind, or null when it records no owner. */
const grantOwnerId = (grant: IRoomGrant | Record<string, unknown>): string | null => {
  const ownerId = readGrantValue<unknown>(grant, 'ownerId');
  return ownerId ? String(ownerId) : null;
};

/**
 * F664: which of these owner ids still name a live account. One `_id` lookup
 * for any number of grants, so the list path and the call path read the same
 * answer. An account with a deletion request (`accountDeletionRequestedAt`) is
 * not live: it covers the window before the row is removed. A value that
 * cannot name an account is never looked up, and counts as gone.
 */
export const existingGrantOwnerIds = async (ownerIds: unknown[]): Promise<Set<string>> => {
  const ids = Array.from(new Set(ownerIds.map(String).filter((value) => OBJECT_ID_PATTERN.test(value))));
  if (!ids.length) return new Set();
  const rows = await User.find({ _id: { $in: ids }, accountDeletionRequestedAt: null })
    .select('_id').lean() as Array<{ _id: unknown }>;
  return new Set(rows.map((row) => String(row._id)));
};

/** The owner ids among `grants`, any target kind, for `existingGrantOwnerIds`. */
export const grantOwnerIds = (grants: Array<IRoomGrant | Record<string, unknown>>): string[] => (
  grants.map(grantOwnerId).filter((ownerId): ownerId is string => Boolean(ownerId))
);

/**
 * The owner half of grant use, shared by the call (`assertGrantUsable`) and
 * the list a run is offered (`grantBrokerProjectionService`), so the two cannot
 * disagree about a grant.
 *
 * - Any grant whose owner's account is gone, or has a deletion request, is
 *   refused (F664). Account deletion revokes these (`endOwnerGrants`); this
 *   refuses any row that missed it. It is checked first, because deletion
 *   keeps the person in their DM rooms, so a member check alone would pass.
 * - A pod grant shares its owner's connection with the pod, so it also holds
 *   only while the owner is a member there (F660). The membership-ending
 *   paths revoke it (`endMemberPodGrants`); this refuses any row they missed.
 * - A seat grant's census is its one seat (`toolBrokerService.currentMemberIds`),
 *   which never lists the owner, so the account check is its only owner check.
 *
 * An unbound grant (`ownerId` null, see `grantOwnerBinding`) has no proven
 * owner to look for, so neither applies. A child carries its parent's owner and
 * target, so checking the grant itself covers its lineage.
 */
export const grantOwnerRefusal = (
  grant: IRoomGrant | Record<string, unknown>,
  context: { currentMemberIds: string[]; existingOwnerIds: Set<string> },
): 'grant_owner_not_member' | 'grant_owner_deleted' | null => {
  const target = readGrantValue<{ kind?: unknown } | undefined>(grant, 'target');
  const ownerId = readGrantValue<unknown>(grant, 'ownerId');
  if (!ownerId) return null;
  if (!context.existingOwnerIds.has(String(ownerId))) return 'grant_owner_deleted';
  if (target?.kind === 'pod') {
    return context.currentMemberIds.some((memberId) => String(memberId) === String(ownerId))
      ? null : 'grant_owner_not_member';
  }
  return null;
};

const GRANT_OWNER_MESSAGES = {
  grant_owner_not_member: 'the person who shared this grant is no longer in the pod',
  grant_owner_deleted: 'the person who shared this grant no longer has an account',
} as const;

const assertGrantOwnerUsable = async (
  grant: IRoomGrant | Record<string, unknown>,
  currentMemberIds: string[],
): Promise<void> => {
  const refusal = grantOwnerRefusal(grant, {
    currentMemberIds,
    existingOwnerIds: await existingGrantOwnerIds(grantOwnerIds([grant])),
  });
  if (refusal) throw new RoomGrantError(refusal, GRANT_OWNER_MESSAGES[refusal], 403);
};

export const assertGrantUsable = async (
  options: GrantUsabilityOptions,
): Promise<IRoomGrant | Record<string, unknown>> => {
  const grant = options.grant || (options.grantId
    ? await RoomGrant.findOne({ grantId: asId(options.grantId, 'grantId') })
    : null);
  if (!grant) throw new RoomGrantError('grant_not_found', 'grant not found', 404);
  if (grantIsRevoked(grant)) throw new RoomGrantError('grant_revoked', 'grant is revoked', 403);
  if (grantIsExpired(grant)) {
    recordGrantExpired(grant);
    throw new RoomGrantError('grant_expired', 'grant is expired', 403);
  }
  const lineage = await assertGrantLineageActive(grant);
  for (const item of lineage) await assertBoundTaskOpen(item);

  if (!options.agentUserId) {
    throw new RoomGrantError('agent_identity_required', 'agent identity is required for grant use', 403);
  }
  if (!options.currentMemberIds) {
    throw new RoomGrantError('audience_context_required', 'current member list is required for audience checks', 403);
  }
  await assertGrantOwnerUsable(grant, options.currentMemberIds);
  const audience = effectiveAudience(grant as Pick<IRoomGrant, 'audience'>, options.currentMemberIds);
  if (!audience.includes(String(options.agentUserId))) {
    throw new RoomGrantError('not_in_audience', 'agent is not in the grant audience', 403);
  }

  for (const item of lineage) await assertTaskContext(item, options);
  assertGrantToolAllowed(grant, options);
  return grant;
};

/**
 * Removal's grants step (tools plan §10.5), the one place a connection's own
 * grants are ended. It runs while the connection row still exists, so the
 * grants are ended against the row they were minted for. Revoke takes the
 * owner from each grant's binding, not from the row, so this ordering no longer
 * decides who may revoke (TASK-145).
 *
 * A connection is addressed in three ways and a grant stores whichever
 * identifier it was minted with, so all three are matched: the row's `_id`,
 * its top-level `installationId` (GitHub's installation id, Linear's
 * organization id) and `config.installationId`. Other connections' grants are
 * untouched.
 */
export const revokeConnectionGrants = async (options: {
  connection?: {
    _id?: unknown;
    type?: unknown;
    installationId?: unknown;
    config?: { installationId?: unknown };
  } | null;
  revokedBy: string;
  /**
   * Only grants this person minted, plus grants minted before grants carried
   * an owner (F174: an old owner's sweep never reaches a new owner's grants).
   * An unowned grant predates every takeover, and each takeover ends all the
   * grants older than it, so one still live belongs to the current owner's era
   * (F176: a per-repository delete left them live).
   */
  ownerId?: string;
  /** Only grants minted before this moment (F174: a takeover never sweeps the new owner's grants). */
  createdBefore?: Date;
  /** F181: false on a reconnect revoke; see `RevokeGrantOptions.cue`. */
  cue?: boolean;
}): Promise<number> => {
  const connection = options.connection;
  const rowId = connection?._id ? String(connection._id) : '';
  // A per-repository GitHub App row (F172) carries its installation only in
  // `config` and shares it with every other repository on that installation.
  // Its grants name the row `_id` (the only id that finds it), so removing
  // one repository must not reach a sibling's grants through the shared id.
  const perRepositoryRow = connection?.type === 'github-app' && !connection?.installationId;
  // Both slots independently: they are written together on legacy rows, but the
  // top-level one is request-supplied on some rows and the config one is
  // server-owned, so a grant may have been minted against either (Vera 74451).
  const installationIds = new Set<string>();
  if (!perRepositoryRow) {
    if (connection?.installationId) installationIds.add(String(connection.installationId));
    if (connection?.config?.installationId) installationIds.add(String(connection.config.installationId));
  }
  if (!rowId && installationIds.size === 0) return 0;

  const clauses: Array<Record<string, unknown>> = [];
  if (rowId) clauses.push({ connectionId: rowId }, { connectionRowId: rowId });
  if (installationIds.size > 0) {
    const addressed = [...installationIds];
    // L1: a grant reached through the installation id belongs to THIS row only
    // when it is bound to no row (minted before binding existed) or to this
    // one. A grant bound to a newer per-repository row on the same
    // installation also stores the installation id, and is not this row's.
    clauses.push({
      $and: [
        { $or: [{ connectionId: { $in: addressed } }, { installationId: { $in: addressed } }] },
        { $or: [{ connectionRowId: null }, ...(rowId ? [{ connectionRowId: rowId }] : [])] },
      ],
    });
  }
  const grants = await RoomGrant.find({
    $or: clauses,
    // `null` in `$in` also matches a grant with no `ownerId` field at all.
    ...(options.ownerId ? { ownerId: { $in: [options.ownerId, null] } } : {}),
    ...(options.createdBefore ? { createdAt: { $lt: options.createdBefore } } : {}),
  }).select('grantId').lean() as Array<{ grantId?: string }>;

  let revoked = 0;
  for (const grant of grants) {
    if (!grant?.grantId) continue;
    try {
      // revokeGrant cascades the lineage and counts only the rows it moved, so
      // a child reached twice or already revoked contributes nothing.
      revoked += await revokeGrant(String(grant.grantId), options.revokedBy, { cue: options.cue });
    } catch (error) {
      // A grant deleted between this read and that write is already gone;
      // removal must not fail on it. Anything else is real.
      if ((error as { code?: string })?.code !== 'grant_not_found') throw error;
    }
  }
  return revoked;
};

/**
 * Revoke every live grant matching `query` through `revokeGrant`, so task-bound
 * and attenuated children go with each and the record gets its line.
 * Idempotent: an already revoked grant is not matched, and one revoked between
 * the read and the write moves nothing. Every grant gets its attempt; the first
 * failure other than "already gone" is thrown afterwards.
 */
const revokeOwnedGrants = async (
  query: Record<string, unknown>,
  reason: RoomGrantRevocationReason,
): Promise<number> => {
  const grants = await RoomGrant.find({ ...query, revokedAt: null })
    .select('grantId').lean() as Array<{ grantId?: string }>;
  let revoked = 0;
  let failure: unknown = null;
  for (const grant of grants) {
    if (!grant?.grantId) continue;
    try {
      // eslint-disable-next-line no-await-in-loop
      revoked += await revokeGrant(String(grant.grantId), SYSTEM_REVOKER, { reason });
    } catch (error) {
      if ((error as { code?: string })?.code !== 'grant_not_found') failure = failure ?? error;
    }
  }
  if (failure) throw failure;
  return revoked;
};

/**
 * F660: revoke the pod-target grants `ownerId` owns, in one pod or (no `podId`)
 * in every pod. Seat grants are not touched.
 */
export const revokeOwnerPodGrants = async (options: { ownerId: string; podId?: string }): Promise<number> => {
  const ownerId = asId(options.ownerId, 'ownerId');
  return revokeOwnedGrants({
    'target.kind': 'pod',
    ...(options.podId ? { 'target.id': asId(options.podId, 'podId') } : {}),
    ownerId,
  }, 'owner_left_pod');
};

/**
 * F664: revoke every grant `ownerId` owns, of any target kind, seat grants
 * included, with the reason `owner_deleted`. For account deletion. Grants with
 * no recorded owner are not matched.
 */
export const revokeOwnerGrants = async (options: { ownerId: string }): Promise<number> => {
  const ownerId = asId(options.ownerId, 'ownerId');
  return revokeOwnedGrants({ ownerId }, 'owner_deleted');
};

/**
 * F660: a membership ended (leave, removal). Ends the person's pod grants
 * there and never throws, so the leave itself never fails on it: a miss is
 * logged, and `assertGrantUsable` refuses the grant at use. Without `podId` it
 * covers every pod.
 */
export const endMemberPodGrants = async (options: { userId: string; podId?: string }): Promise<number> => {
  try {
    return await revokeOwnerPodGrants({ ownerId: options.userId, podId: options.podId });
  } catch (error) {
    console.error('[grants] membership-end revoke failed for pod=%s user=%s; use is still refused',
      String(options.podId ?? '*'), String(options.userId), describeError(error));
    return 0;
  }
};

/**
 * F664: an account is being deleted. Ends every grant the person owns and
 * never throws, so the deletion step is not failed by it: a miss is logged,
 * every sweep round runs it again, and `assertGrantUsable` refuses the grant at
 * use once the account has a deletion request or is gone, in every room.
 */
export const endOwnerGrants = async (options: { userId: string }): Promise<number> => {
  try {
    return await revokeOwnerGrants({ ownerId: options.userId });
  } catch (error) {
    console.error('[grants] account-deletion revoke failed for user=%s; use is still refused',
      String(options.userId), describeError(error));
    return 0;
  }
};

/**
 * F659: an agent changed owner. The grants its old owner made it hold spend
 * that person's connections, so they end: every grant `ownerId` owns whose
 * audience names the agent, of any target kind. Grants other people made it
 * hold stay. Throws, so the transfer reports a miss; use is still refused
 * once the grant is gone.
 */
export const endOwnerGrantsToAgent = async (options: { ownerId: string; agentUserId: string }): Promise<number> => {
  const ownerId = asId(options.ownerId, 'ownerId');
  const agentUserId = asId(options.agentUserId, 'agentUserId');
  return revokeOwnedGrants({ ownerId, audience: agentUserId }, 'ownership_transferred');
};

/**
 * F818: an owner deleted their agent. Ends the grants they made for it alone.
 * One that names other agents too stays for them: the deleted agent has no key
 * to use it with and has left the pod. Throws, so the delete reports a miss.
 */
export const endOwnerGrantsToDeletedAgent = async (
  options: { ownerId: string; agentUserId: string },
): Promise<number> => {
  const ownerId = asId(options.ownerId, 'ownerId');
  const agentUserId = asId(options.agentUserId, 'agentUserId');
  return revokeOwnedGrants({
    ownerId, $and: [{ audience: agentUserId }, { audience: { $size: 1 } }],
  }, 'agent_deleted');
};

export const getEffectiveAudience = effectiveAudience;

export default {
  mintGrant,
  createGrant,
  attenuateGrant,
  revokeGrant,
  revokeConnectionGrants,
  revokeTaskGrants,
  revokeOwnerPodGrants,
  revokeOwnerGrants,
  endMemberPodGrants,
  endOwnerGrants,
  grantOwnerRefusal,
  existingGrantOwnerIds,
  grantOwnerIds,
  onTaskClosed,
  assertGrantUsable,
  getGrantLineage,
  effectiveAudience,
  getEffectiveAudience,
  RoomGrantError,
};

// CJS compat: let require() return the default export directly
// eslint-disable-next-line @typescript-eslint/no-require-imports
module.exports = exports["default"];
Object.assign(module.exports, exports);
