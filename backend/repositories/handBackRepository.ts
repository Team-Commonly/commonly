/**
 * ADR-037 §3 (F654): the hand-back record store (0029_hand_backs.sql).
 * Domain operations only, returning plain records; callers never see SQL.
 *
 * Every state change goes through `transition`, one compare-and-set:
 * `UPDATE hand_backs SET ... WHERE id = $1 AND status = $expected RETURNING *`.
 * No row back means another writer won, and the service answers stale_state.
 * Without a pool (no PG_HOST) there is no store: writes refuse with
 * `hand_back_store_unavailable` and reads find nothing.
 */
/* eslint-disable @typescript-eslint/no-require-imports, global-require */

interface PgPool {
  query: (text: string, values?: unknown[]) => Promise<{ rows: any[]; rowCount: number }>;
}

const loadPool = (): PgPool | null => (require('../config/db-pg') as { pool: PgPool | null }).pool;

export type HandBackStatus =
  | 'plan_sent' | 'plan_accepted' | 'plan_refused' | 'handed_back' | 'accepted' | 'refused' | 'withdrawn';

export const OPEN_STATUSES: HandBackStatus[] = ['plan_sent', 'plan_accepted', 'handed_back'];

export interface HandBackRuling {
  verdict: 'Accept' | 'Refuse';
  reason: string;
  byUserId: string;
  at: string;
  /** The reviewer deleted the reply their reason came from. */
  replyDeleted?: boolean;
}

export interface HandBackRecord {
  id: string;
  podId: string;
  threadRootId: string | null;
  taskId: string | null;
  authorAgentUserId: string;
  agentName: string;
  instanceId: string;
  ownerInstalledBy: string | null;
  ownerUserId: string | null;
  asked: {
    text: string;
    requesterUserId: string;
    requesterAgentUserId?: string;
    provenance: 'message' | 'task' | 'owner';
    sourceMessageId?: string;
  };
  reviewerUserId: string;
  plan: { text: string };
  planDecisionId: string | null;
  planRuling: HandBackRuling | null;
  next: { agentUserId: string | null; agentName: string; instanceId: string } | null;
  changed: Array<{ kind: string; ref: string; note?: string }> | null;
  checked: Array<{ what: string; how: string }> | null;
  unverified: Array<{ what: string; why?: string }> | null;
  handbackDecisionId: string | null;
  handbackRuling: HandBackRuling | null;
  supersedes: string | null;
  status: HandBackStatus;
  withdrawnBy: { kind: 'agent' | 'owner'; userId: string; reason?: string } | null;
  createdAt: Date;
  updatedAt: Date;
  planRuledAt: Date | null;
  handedBackAt: Date | null;
  ruledAt: Date | null;
  withdrawnAt: Date | null;
  receivedEnqueuedAt: Date | null;
  /** ADR-037 §3 overdue cards: when each stage went overdue, and the people told. */
  planOverdueAt: Date | null;
  planOverdueTold: string[] | null;
  handbackOverdueAt: Date | null;
  handbackOverdueTold: string[] | null;
  /**
   * F765 (ADR-038 §8): never read from a row by `toRecord`. Only the people's
   * pod read (handBackService.listForPod) sets it, after its own checks.
   */
  workSnapshot?: WorkSnapshot;
}

/**
 * F765 (ADR-038 §8): the work a hand-back's agent was observed doing when it
 * handed back, from its wrapper's next work report. Paths, their truncation
 * and the untracked count only under `files`.
 */
export interface WorkSnapshot {
  branch: string | null;
  headSha: string | null;
  mode: 'branch' | 'files';
  observedAt: string;
  paths?: string[];
  pathsTruncated?: boolean;
  untrackedCount?: number;
  /**
   * Under `files`: the wrapper said its committed-unmerged diff ran against a
   * base the head isn't already merged into. Only then is `paths` a list a
   * claimed file can be checked against.
   */
  committedRead?: boolean;
}

export type OverdueStage = 'plan' | 'result';

const json = (value: unknown): unknown => {
  if (value == null) return null;
  return typeof value === 'string' ? JSON.parse(value) : value;
};
const date = (value: unknown): Date | null => (value == null ? null : new Date(value as string));

const toRecord = (row: any): HandBackRecord => ({
  id: row.id,
  podId: row.pod_id,
  threadRootId: row.thread_root_id ?? null,
  taskId: row.task_id ?? null,
  authorAgentUserId: row.author_agent_user_id,
  agentName: row.agent_name,
  instanceId: row.instance_id,
  ownerInstalledBy: row.owner_installed_by ?? null,
  ownerUserId: row.owner_user_id ?? null,
  asked: json(row.asked) as HandBackRecord['asked'],
  reviewerUserId: row.reviewer_user_id,
  plan: json(row.plan) as HandBackRecord['plan'],
  planDecisionId: row.plan_decision_id ?? null,
  planRuling: json(row.plan_ruling) as HandBackRuling | null,
  next: json(row.next) as HandBackRecord['next'],
  changed: json(row.changed) as HandBackRecord['changed'],
  checked: json(row.checked) as HandBackRecord['checked'],
  unverified: json(row.unverified) as HandBackRecord['unverified'],
  handbackDecisionId: row.handback_decision_id ?? null,
  handbackRuling: json(row.handback_ruling) as HandBackRuling | null,
  supersedes: row.supersedes ?? null,
  status: row.status,
  withdrawnBy: json(row.withdrawn_by) as HandBackRecord['withdrawnBy'],
  createdAt: new Date(row.created_at),
  updatedAt: new Date(row.updated_at),
  planRuledAt: date(row.plan_ruled_at),
  handedBackAt: date(row.handed_back_at),
  ruledAt: date(row.ruled_at),
  withdrawnAt: date(row.withdrawn_at),
  receivedEnqueuedAt: date(row.received_enqueued_at),
  planOverdueAt: date(row.plan_overdue_at),
  planOverdueTold: json(row.plan_overdue_told) as string[] | null,
  handbackOverdueAt: date(row.handback_overdue_at),
  handbackOverdueTold: json(row.handback_overdue_told) as string[] | null,
});

export const isAvailable = (): boolean => Boolean(loadPool());

const requirePool = (): PgPool => {
  const pool = loadPool();
  if (!pool) {
    throw Object.assign(new Error('Hand-backs need PostgreSQL'), { code: 'hand_back_store_unavailable', status: 503 });
  }
  return pool;
};

/** The plan-send insert. Status is always plan_sent; the card id comes after. */
export const insertPlan = async (row: {
  id: string; podId: string; threadRootId: string | null; taskId: string | null;
  authorAgentUserId: string; agentName: string; instanceId: string;
  ownerInstalledBy: string | null; ownerUserId: string | null;
  asked: HandBackRecord['asked']; reviewerUserId: string; plan: { text: string };
  next: HandBackRecord['next']; supersedes: string | null; now: Date;
}): Promise<HandBackRecord> => {
  const { rows } = await requirePool().query(
    `INSERT INTO hand_backs (id, pod_id, thread_root_id, task_id, author_agent_user_id, agent_name, instance_id,
       owner_installed_by, owner_user_id, asked, reviewer_user_id, plan, next, supersedes, status,
       created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, 'plan_sent', $15, $15)
     RETURNING *`,
    [row.id, row.podId, row.threadRootId, row.taskId, row.authorAgentUserId, row.agentName, row.instanceId,
      row.ownerInstalledBy, row.ownerUserId, JSON.stringify(row.asked), row.reviewerUserId,
      JSON.stringify(row.plan), row.next ? JSON.stringify(row.next) : null, row.supersedes, row.now],
  );
  return toRecord(rows[0]);
};

/** Undo a plan-send whose card was never posted. Only a card-less plan_sent row. */
export const deleteUnposted = async (id: string): Promise<void> => {
  await requirePool().query(
    "DELETE FROM hand_backs WHERE id = $1 AND status = 'plan_sent' AND plan_decision_id IS NULL",
    [id],
  );
};

/** F714: a deleted pod's records go with it. Without a store there is nothing to delete. */
/** Deletes a pod's hand-back records; returns how many went. */
export const deleteForPod = async (podId: string): Promise<number> => {
  const pool = loadPool();
  if (!pool || typeof podId !== 'string' || !podId) return 0;
  const result = await pool.query('DELETE FROM hand_backs WHERE pod_id = $1', [podId]);
  return result?.rowCount ?? 0;
};

export const findById = async (id: string): Promise<HandBackRecord | null> => {
  const pool = loadPool();
  if (!pool || typeof id !== 'string' || !id) return null;
  const { rows } = await pool.query('SELECT * FROM hand_backs WHERE id = $1', [id]);
  return rows[0] ? toRecord(rows[0]) : null;
};

/** At most this many rows per id lookup; the history walk sizes each lookup to what it has left. */
const MAX_LOOKUP = 200;
const lookupLimit = (limit: number): number => Math.max(1, Math.min(MAX_LOOKUP, Math.floor(limit) || 1));

/** Several records of one pod by id (a card whose record is past the newest page). */
export const findByIds = async (podId: string, ids: string[], limit = 100): Promise<HandBackRecord[]> => {
  const pool = loadPool();
  const wanted = [...new Set(ids.filter((id) => typeof id === 'string' && id))].slice(0, lookupLimit(limit));
  if (!pool || !wanted.length) return [];
  // An IN list, not `id = ANY($2)`: the same in Postgres, and pg-mem (the
  // unit tier) finds nothing for ANY on the primary key.
  const params = wanted.map((_, index) => `$${index + 2}`).join(', ');
  const { rows } = await pool.query(
    `SELECT * FROM hand_backs WHERE pod_id = $1 AND id IN (${params}) ORDER BY created_at DESC`,
    [podId, ...wanted],
  );
  return rows.map(toRecord);
};

/**
 * F687: the redos of these records, in the same pod only (a link into another
 * pod is never followed). `limit` caps the rows; the history walk passes what
 * is left of its record budget, so a frontier is never cut below that budget.
 */
export const findBySupersedes = async (podId: string, ids: string[], limit = 100): Promise<HandBackRecord[]> => {
  const pool = loadPool();
  const wanted = [...new Set(ids.filter((id) => typeof id === 'string' && id))].slice(0, MAX_LOOKUP);
  if (!pool || !wanted.length) return [];
  const { rows } = await pool.query(
    'SELECT * FROM hand_backs WHERE pod_id = $1 AND supersedes = ANY($2::text[]) ORDER BY created_at DESC LIMIT $3',
    [podId, wanted, lookupLimit(limit)],
  );
  return rows.map(toRecord);
};

export const listForPod = async (podId: string, limit = 50): Promise<HandBackRecord[]> => {
  const pool = loadPool();
  if (!pool) return [];
  const { rows } = await pool.query(
    'SELECT * FROM hand_backs WHERE pod_id = $1 ORDER BY created_at DESC LIMIT $2',
    [podId, Math.min(Math.max(limit, 1), 200)],
  );
  return rows.map(toRecord);
};

/**
 * What the reconcile sweep reads: records waiting on a card (including one
 * whose card id was never stored, which recovery attaches or undoes), and
 * records withdrawn recently enough that their card might still be pending.
 */
export const listForReconcile = async (withdrawnSince: Date, limit = 200): Promise<HandBackRecord[]> => {
  const pool = loadPool();
  if (!pool) return [];
  const { rows } = await pool.query(
    `SELECT * FROM hand_backs
      WHERE status IN ('plan_sent', 'handed_back')
         OR (status = 'withdrawn' AND withdrawn_at >= $1)
      ORDER BY updated_at ASC LIMIT $2`,
    [withdrawnSince, limit],
  );
  return rows.map(toRecord);
};

/**
 * Accepted records whose next agent was never told: handback.received was not
 * stamped as queued. Only records ruled before `ruledBefore`, so the sweep
 * leaves the ruling's own writer time to stamp its enqueue.
 */
export const listReceivedPending = async (ruledBefore: Date, limit = 100): Promise<HandBackRecord[]> => {
  const pool = loadPool();
  if (!pool) return [];
  const { rows } = await pool.query(
    `SELECT * FROM hand_backs
      WHERE status = 'accepted' AND next IS NOT NULL AND received_enqueued_at IS NULL AND ruled_at < $1
      ORDER BY ruled_at ASC LIMIT $2`,
    [ruledBefore, limit],
  );
  return rows.map(toRecord);
};

/** Stamp handback.received as queued, once. False when it was already stamped. */
export const markReceivedEnqueued = async (id: string, now: Date): Promise<boolean> => {
  const { rows } = await requirePool().query(
    `UPDATE hand_backs SET received_enqueued_at = $2
      WHERE id = $1 AND received_enqueued_at IS NULL RETURNING id`,
    [id, now],
  );
  return rows.length > 0;
};

// ADR-037 §3 overdue cards. Each stage waits on its ruling from its own start:
// a plan from when it was sent, a result from when it was handed back.
// `card` is the stage's card: a stage without one has nothing to rule on yet.
const OVERDUE: Record<OverdueStage, { status: HandBackStatus; at: string; told: string; since: string; card: string }> = {
  plan: {
    status: 'plan_sent', at: 'plan_overdue_at', told: 'plan_overdue_told', since: 'created_at', card: 'plan_decision_id',
  },
  result: {
    status: 'handed_back',
    at: 'handback_overdue_at',
    told: 'handback_overdue_told',
    since: 'handed_back_at',
    card: 'handback_decision_id',
  },
};

/**
 * Records still waiting at `stage`, not yet stamped overdue, whose stage
 * started between `startedAfter` and `startedBefore`. A stage whose card isn't
 * attached is left out before the limit, so a backlog of them can't keep an
 * attached one off the list.
 */
export const listOverdue = async (
  stage: OverdueStage, startedBefore: Date, startedAfter: Date, limit = 100,
): Promise<HandBackRecord[]> => {
  const pool = loadPool();
  if (!pool) return [];
  const {
    status, at, since, card,
  } = OVERDUE[stage];
  const { rows } = await pool.query(
    `SELECT * FROM hand_backs
      WHERE status = $1 AND ${at} IS NULL AND ${card} IS NOT NULL AND ${since} < $2 AND ${since} > $3
      ORDER BY ${since} ASC LIMIT $4`,
    [status, startedBefore, startedAfter, limit],
  );
  return rows.map(toRecord);
};

/**
 * Records by id in any pod, for the sweep's own bookkeeping. Never a read path.
 * Every id is looked up, in chunks: a caller reads a missing record as one that
 * moved on, so dropping an id would close rows for a card still waiting.
 */
export const findAnyByIds = async (ids: string[]): Promise<HandBackRecord[]> => {
  const pool = loadPool();
  const wanted = [...new Set(ids.filter((id) => typeof id === 'string' && id))];
  if (!pool || !wanted.length) return [];
  const found: HandBackRecord[] = [];
  for (let start = 0; start < wanted.length; start += MAX_LOOKUP) {
    const chunk = wanted.slice(start, start + MAX_LOOKUP);
    const params = chunk.map((_, index) => `$${index + 1}`).join(', ');
    // eslint-disable-next-line no-await-in-loop
    const { rows } = await pool.query(`SELECT * FROM hand_backs WHERE id IN (${params})`, chunk);
    found.push(...rows.map(toRecord));
  }
  return found;
};

/**
 * Stamp `stage` overdue with the people told, once and only while the record
 * still waits at that stage. A result stamps only the attempt the sweep read
 * (`attempt`, its hand-back time). False when it was already stamped, moved
 * on, or is another attempt.
 */
export const stampOverdue = async (
  id: string, stage: OverdueStage, told: string[], now: Date, attempt: Date | null = null,
): Promise<boolean> => {
  const { status, at, told: toldColumn } = OVERDUE[stage];
  const params: unknown[] = [id, status, now, JSON.stringify(told)];
  let sameAttempt = '';
  if (stage === 'result') {
    if (!attempt) return false;
    params.push(attempt);
    sameAttempt = ' AND handed_back_at = $5';
  }
  const { rows } = await requirePool().query(
    `UPDATE hand_backs SET ${at} = $3, ${toldColumn} = $4
      WHERE id = $1 AND status = $2 AND ${at} IS NULL${sameAttempt} RETURNING id`,
    params,
  );
  return rows.length > 0;
};

/**
 * Add people to a stage another sweep stamped first, keeping its time. The list
 * only grows: a compare-and-set on the list as read, retried a few times.
 */
export const addOverdueTold = async (id: string, stage: OverdueStage, told: string[]): Promise<void> => {
  const { at, told: toldColumn } = OVERDUE[stage];
  const pool = requirePool();
  for (let attempt = 0; attempt < 3; attempt += 1) {
    // eslint-disable-next-line no-await-in-loop
    const { rows } = await pool.query(
      `SELECT ${toldColumn} AS told FROM hand_backs WHERE id = $1 AND ${at} IS NOT NULL`, [id],
    );
    if (!rows.length) return;
    const current: string[] = Array.isArray(rows[0].told) ? rows[0].told.map(String) : [];
    const merged = [...new Set([...current, ...told])];
    if (merged.length === current.length) return;
    // eslint-disable-next-line no-await-in-loop
    const { rows: updated } = await pool.query(
      `UPDATE hand_backs SET ${toldColumn} = $2
        WHERE id = $1 AND ${at} IS NOT NULL AND ${toldColumn} = $3::jsonb RETURNING id`,
      [id, JSON.stringify(merged), JSON.stringify(rows[0].told)],
    );
    if (updated.length) return;
  }
};

// The columns a transition may set, and how each is written.
const SETTABLE: Record<string, 'text' | 'json' | 'time' | 'int'> = {
  plan_decision_id: 'text',
  plan_ruling: 'json',
  plan_ruled_at: 'time',
  changed: 'json',
  checked: 'json',
  unverified: 'json',
  handback_decision_id: 'text',
  handed_back_at: 'time',
  handback_ruling: 'json',
  ruled_at: 'time',
  withdrawn_by: 'json',
  withdrawn_at: 'time',
  // F765: marked due at the hand-back, and all six cleared when it is undone.
  work_snapshot: 'json',
  work_snapshot_due_by: 'time',
  work_snapshot_grant: 'text',
  work_snapshot_installation: 'text',
  work_snapshot_generation: 'int',
  work_snapshot_giver: 'text',
  work_snapshot_revision: 'int',
};

/** Every F765 column, cleared. */
const NO_WORK_SNAPSHOT = `work_snapshot = NULL, work_snapshot_due_by = NULL, work_snapshot_grant = NULL,
  work_snapshot_installation = NULL, work_snapshot_generation = NULL, work_snapshot_giver = NULL,
  work_snapshot_revision = NULL`;

/**
 * F765 (ADR-038 §8): store the snapshot on every hand-back this agent filed in
 * this pod that still waits for one under this grant, and clear their marks.
 * The first report received after the filing is the one kept: the mark is
 * gone after it. `now` is when the report was received, before its own live
 * write, so a report received before the filing never fills it, even one
 * that lands after. The grant stays on the snapshot, which shows only while
 * that grant is the one standing. `snapshot: null` (the report found no
 * repo) clears the marks and stores nothing. A withdrawn record gets
 * nothing. Returns how many records changed.
 */
export const fillWorkSnapshots = async (input: {
  agentUserId: string; podId: string; grantId: string | null; now: Date; snapshot: WorkSnapshot | null;
  installationId: string; generation: number; giver: string;
}): Promise<number> => {
  const pool = loadPool();
  if (!pool) return 0;
  const { snapshot } = input;
  const values: unknown[] = [input.agentUserId, input.podId, input.now,
    snapshot ? JSON.stringify(snapshot) : null,
    snapshot ? input.installationId : null,
    snapshot ? input.generation : null,
    snapshot ? input.giver : null];
  // A consent from before grant ids has none, and only matches a mark with none.
  const grant = input.grantId == null ? 'work_snapshot_grant IS NULL' : `work_snapshot_grant = $${values.push(input.grantId)}`;
  const result = await pool.query(
    `UPDATE hand_backs SET work_snapshot = $4::jsonb, work_snapshot_due_by = NULL,
       ${snapshot ? '' : 'work_snapshot_grant = NULL, work_snapshot_revision = NULL,'}
       work_snapshot_installation = $5, work_snapshot_generation = $6, work_snapshot_giver = $7
      WHERE author_agent_user_id = $1 AND pod_id = $2 AND ${grant}
        AND work_snapshot_due_by > $3 AND handed_back_at <= $3
        AND status IN ('handed_back', 'accepted', 'refused')`,
    values,
  );
  return result?.rowCount ?? 0;
};

/**
 * F765: the owner changed this agent's consent in this pod, on install row
 * `installationId`, writing its consent `revision`. Off deletes every snapshot
 * and every wait (each save of Off, so saving it again finishes a cleanup that
 * failed). Any other change of grant ends the waits, since a wait is for one
 * consent, and moves the snapshots taken under the grant it replaced onto the
 * new one: narrowing to `branch` takes their paths out on the way, and
 * widening to `files` adds none. A snapshot under any older grant is left
 * alone: the read hides it and the sweep deletes it.
 *
 * Both run after the consent write and can be delayed past later ones. A wait
 * or snapshot carries the revision of the consent it was taken under (or of
 * the change that moved it), so neither touches one from this row at a later
 * revision than its own: a delayed Off never deletes what a later consent
 * stored, and a delayed change never ends a later consent's wait.
 */
export const rewriteWorkSnapshots = async (input: {
  podId: string; agentUserIds: string[]; mode: 'off' | 'branch' | 'files';
  replaced: string | null; grant: string | null; installationId: string; revision: number;
}): Promise<number> => {
  const pool = loadPool();
  const { podId, agentUserIds, mode } = input;
  if (!pool || !agentUserIds.length) return 0;
  // Taken under this row's consent at a later revision than this change's.
  const later = (values: unknown[], orSame: boolean) => `COALESCE(work_snapshot_installation = $${
    values.push(input.installationId)} AND work_snapshot_revision ${orSame ? '>=' : '>'} $${values.push(input.revision)}, false)`;
  if (mode === 'off') {
    const values: unknown[] = [podId, agentUserIds];
    const result = await pool.query(
      `UPDATE hand_backs SET ${NO_WORK_SNAPSHOT}
        WHERE pod_id = $1 AND author_agent_user_id = ANY($2::text[])
          AND (work_snapshot IS NOT NULL OR work_snapshot_due_by IS NOT NULL) AND NOT ${later(values, false)}`,
      values,
    );
    return result?.rowCount ?? 0;
  }
  if ((input.replaced ?? null) === (input.grant ?? null)) return 0;
  // A wait set under this consent (a hand-back filed between the consent
  // write and this, at this revision) or a later one is kept.
  const waits: unknown[] = [podId, agentUserIds];
  await pool.query(
    `UPDATE hand_backs SET work_snapshot_due_by = NULL, work_snapshot_grant = NULL, work_snapshot_revision = NULL
      WHERE pod_id = $1 AND author_agent_user_id = ANY($2::text[])
        AND work_snapshot IS NULL AND work_snapshot_due_by IS NOT NULL AND NOT ${later(waits, true)}`,
    waits,
  );
  const values: unknown[] = [podId, agentUserIds];
  const underReplaced = input.replaced == null
    ? 'work_snapshot_grant IS NULL' : `work_snapshot_grant = $${values.push(input.replaced)}`;
  const { rows } = await pool.query(
    `SELECT id, work_snapshot FROM hand_backs
      WHERE pod_id = $1 AND author_agent_user_id = ANY($2::text[]) AND work_snapshot IS NOT NULL AND ${underReplaced}`,
    values,
  );
  let moved = 0;
  for (const row of rows) {
    const stored = json(row.work_snapshot) as WorkSnapshot;
    const kept: WorkSnapshot = mode === 'branch' ? {
      branch: stored.branch ?? null, headSha: stored.headSha ?? null, mode: 'branch', observedAt: stored.observedAt,
    } : stored;
    // Only while it is still under the grant read above, so a snapshot Off
    // cleared or another change moved in between is never written back.
    const at: unknown[] = [row.id, JSON.stringify(kept), input.grant, input.revision];
    const still = input.replaced == null
      ? 'work_snapshot_grant IS NULL' : `work_snapshot_grant = $${at.push(input.replaced)}`;
    // eslint-disable-next-line no-await-in-loop
    const result = await pool.query(
      `UPDATE hand_backs SET work_snapshot = $2::jsonb, work_snapshot_grant = $3, work_snapshot_revision = $4
        WHERE id = $1 AND work_snapshot IS NOT NULL AND ${still}`,
      at,
    );
    moved += result?.rowCount ?? 0;
  }
  return moved;
};

/** F765: account deletion takes every snapshot stored under the person's consent. */
export const clearWorkSnapshotsByGiver = async (userId: string): Promise<number> => {
  const pool = loadPool();
  if (!pool || typeof userId !== 'string' || !userId) return 0;
  const result = await pool.query(
    `UPDATE hand_backs SET ${NO_WORK_SNAPSHOT} WHERE work_snapshot_giver = $1`,
    [userId],
  );
  return result?.rowCount ?? 0;
};

/** F765: a stored snapshot, with the install row, generation and grant it was taken under. */
export interface StoredWorkSnapshot {
  id: string;
  snapshot: WorkSnapshot;
  installationId: string | null;
  generation: number | null;
  grant: string | null;
}

const storedSnapshot = (row: any): StoredWorkSnapshot => ({
  id: row.id,
  snapshot: json(row.work_snapshot) as WorkSnapshot,
  installationId: row.work_snapshot_installation ?? null,
  generation: row.work_snapshot_generation ?? null,
  grant: row.work_snapshot_grant ?? null,
});

const STORED_COLUMNS = 'id, work_snapshot, work_snapshot_installation, work_snapshot_generation, work_snapshot_grant';

/** F765: the stored snapshots of these records in this pod. */
export const workSnapshotsFor = async (podId: string, ids: string[]): Promise<StoredWorkSnapshot[]> => {
  const pool = loadPool();
  const wanted = [...new Set(ids.filter((id) => typeof id === 'string' && id))];
  if (!pool || !wanted.length) return [];
  // An IN list, as findByIds: pg-mem finds nothing for ANY on the primary key.
  const params = wanted.map((_, index) => `$${index + 2}`).join(', ');
  const { rows } = await pool.query(
    `SELECT ${STORED_COLUMNS} FROM hand_backs
      WHERE pod_id = $1 AND id IN (${params}) AND work_snapshot IS NOT NULL`,
    [podId, ...wanted],
  );
  return rows.map(storedSnapshot);
};

/** F765: the sweep's walk over stored snapshots, a batch at a time in id order. */
export const listStoredWorkSnapshots = async (after: string | null, limit: number): Promise<StoredWorkSnapshot[]> => {
  const pool = loadPool();
  if (!pool) return [];
  const values: unknown[] = [limit];
  const from = after == null ? '' : `AND id > $${values.push(after)}`;
  const { rows } = await pool.query(
    `SELECT ${STORED_COLUMNS} FROM hand_backs WHERE work_snapshot IS NOT NULL ${from} ORDER BY id LIMIT $1`,
    values,
  );
  return rows.map(storedSnapshot);
};

/**
 * F765: delete a snapshot that can never show again (its install row is gone
 * or uninstalled, sharing is off, or its grant was replaced), only while it is
 * still the one that was read: the same row, generation and grant.
 */
export const purgeWorkSnapshot = async (stored: Pick<StoredWorkSnapshot, 'id' | 'installationId' | 'generation' | 'grant'>): Promise<void> => {
  const { id, installationId, generation, grant } = stored;
  const pool = loadPool();
  if (!pool) return;
  const values: unknown[] = [id];
  const installation = installationId == null
    ? 'work_snapshot_installation IS NULL' : `work_snapshot_installation = $${values.push(installationId)}`;
  const atGeneration = generation == null
    ? 'work_snapshot_generation IS NULL' : `work_snapshot_generation = $${values.push(generation)}`;
  const atGrant = grant == null ? 'work_snapshot_grant IS NULL' : `work_snapshot_grant = $${values.push(grant)}`;
  await pool.query(
    `UPDATE hand_backs SET ${NO_WORK_SNAPSHOT}
      WHERE id = $1 AND work_snapshot IS NOT NULL AND ${installation} AND ${atGeneration} AND ${atGrant}`,
    values,
  );
};

/**
 * The one way a record changes: a compare-and-set on its status, and
 * optionally on a column still being NULL or equal to a value (a ruling's
 * copy names its card). Null means another writer got there first.
 */
export const transition = async (input: {
  id: string;
  from: HandBackStatus | HandBackStatus[];
  to: HandBackStatus;
  set?: Record<string, unknown>;
  where?: Record<string, string | Date | null>;
  now: Date;
}): Promise<HandBackRecord | null> => {
  const values: unknown[] = [input.id, input.to, input.now];
  const sets = ['status = $2', 'updated_at = $3'];
  Object.entries(input.set || {}).forEach(([column, value]) => {
    const kind = SETTABLE[column];
    if (!kind) throw new Error(`hand_backs.${column} is not settable`);
    values.push(kind === 'json' && value != null ? JSON.stringify(value) : value);
    sets.push(`${column} = $${values.length}`);
  });
  const from = Array.isArray(input.from) ? input.from : [input.from];
  const fromParams = from.map((status) => { values.push(status); return `$${values.length}`; });
  const conditions = ['id = $1', `status IN (${fromParams.join(', ')})`];
  Object.entries(input.where || {}).forEach(([column, value]) => {
    if (!['plan_decision_id', 'handback_decision_id', 'handed_back_at'].includes(column)) {
      throw new Error(`hand_backs.${column} is not a transition condition`);
    }
    if (value === null) {
      conditions.push(`${column} IS NULL`);
    } else {
      values.push(value);
      conditions.push(`${column} = $${values.length}`);
    }
  });
  const { rows } = await requirePool().query(
    `UPDATE hand_backs SET ${sets.join(', ')} WHERE ${conditions.join(' AND ')} RETURNING *`,
    values,
  );
  return rows[0] ? toRecord(rows[0]) : null;
};

/**
 * Attach the plan card to a just-sent record that is still waiting on it, or
 * was withdrawn while its card was being posted (it still learns the card, so
 * the card can be closed). Null when a card is already attached, or the record
 * is gone (recovery removed a card-less record it gave up on).
 */
export const attachPlanDecision = async (id: string, decisionId: string, now: Date): Promise<HandBackRecord | null> => {
  const { rows } = await requirePool().query(
    `UPDATE hand_backs SET plan_decision_id = $2, updated_at = $3
      WHERE id = $1 AND plan_decision_id IS NULL AND status IN ('plan_sent', 'withdrawn') RETURNING *`,
    [id, decisionId, now],
  );
  return rows[0] ? toRecord(rows[0]) : null;
};

/**
 * Attach the result card to a just-handed-back record; a withdrawn one too (as
 * above). Only to the submission the card was posted for: `handed_back_at` is
 * set fresh by every hand-back, so it names the attempt. A card for an attempt
 * recovery already undid never lands on the next attempt; its poster closes it.
 */
export const attachHandbackDecision = async (
  id: string, decisionId: string, now: Date, attempt: Date,
): Promise<HandBackRecord | null> => {
  const { rows } = await requirePool().query(
    `UPDATE hand_backs SET handback_decision_id = $2, updated_at = $3
      WHERE id = $1 AND handback_decision_id IS NULL AND status IN ('handed_back', 'withdrawn')
        AND handed_back_at = $4 RETURNING *`,
    [id, decisionId, now, attempt],
  );
  return rows[0] ? toRecord(rows[0]) : null;
};

/**
 * The words of a ruling this record already holds, after its reply was edited
 * or deleted. The stage doesn't move. An edit that lands after the delete
 * doesn't bring the words back.
 */
export const rewriteRuling = async (
  id: string, stage: OverdueStage, decisionId: string, ruling: HandBackRuling,
): Promise<void> => {
  const [card, copy] = stage === 'plan'
    ? ['plan_decision_id', 'plan_ruling'] : ['handback_decision_id', 'handback_ruling'];
  await requirePool().query(
    `UPDATE hand_backs SET ${copy} = $3 WHERE id = $1 AND ${card} = $2 AND ${copy} IS NOT NULL${
      ruling.replyDeleted ? '' : ` AND ${copy}->>'replyDeleted' IS NULL`}`,
    [id, decisionId, JSON.stringify(ruling)],
  );
};

export default {
  isAvailable, insertPlan, deleteUnposted, deleteForPod, findById, findByIds, findBySupersedes, listForPod,
  listForReconcile,
  listReceivedPending, listOverdue, stampOverdue, addOverdueTold, findAnyByIds,
  markReceivedEnqueued, transition, attachPlanDecision, attachHandbackDecision, rewriteRuling, OPEN_STATUSES,
  fillWorkSnapshots, rewriteWorkSnapshots, clearWorkSnapshotsByGiver, workSnapshotsFor, purgeWorkSnapshot,
  listStoredWorkSnapshots,
};
module.exports = {
  isAvailable, insertPlan, deleteUnposted, deleteForPod, findById, findByIds, findBySupersedes, listForPod,
  listForReconcile,
  listReceivedPending, listOverdue, stampOverdue, addOverdueTold, findAnyByIds,
  markReceivedEnqueued, transition, attachPlanDecision, attachHandbackDecision, rewriteRuling, OPEN_STATUSES,
  fillWorkSnapshots, rewriteWorkSnapshots, clearWorkSnapshotsByGiver, workSnapshotsFor, purgeWorkSnapshot,
  listStoredWorkSnapshots,
};
