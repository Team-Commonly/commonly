import { listeningIntroFrom } from './installIntroCopy';
import { recordFirstListen } from './byoTelemetry';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const MongoMessage = require('../models/Message');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const User = require('../models/User');

/**
 * F576: the install intro of a seat nothing runs yet says so, "As I post this,
 * nothing is running me yet ... it never updates". On a BYO seat the agent
 * connects a minute later, and its first turn read that sentence in the pod
 * and opened by correcting it. So the first time the seat listens, its
 * state-scoped intro in each of its pods is rewritten, in place, to the
 * composer's listening arm, and every open client gets the new text over
 * `messageUpdated`.
 *
 * Ordering: the caller awaits this before the check-in that is the seat's
 * first listen returns (the events poll, a renew, or the WebSocket connect),
 * so the first event the seat can claim is delivered after the rewrite and
 * its turn reads the new text. A plain MCP seat never polls, so its intro
 * stays as posted, which is true for it.
 *
 * Best-effort and bounded: a failure or a slow database logs and lets the
 * check-in through. A listen is never refused over its intro.
 */

export const INTRO_SETTLE_TIMEOUT_MS = 2000;
const INTRO_KIND = 'install-intro';
const LISTENING = 'listening';
// One intro per install, so a seat has about as many as it has pods.
const INTRO_SCAN_LIMIT = 200;

type TokenRecord = { tokenHash?: unknown; lastListenedAt?: unknown };

/**
 * Whether this check-in is the token's first listen, read from the records
 * already loaded to authenticate it: the token is on file and no copy of it
 * has a `lastListenedAt`. A token on no list (a spawn child) is never first,
 * and once the stamp lands every later check-in answers false for free.
 */
export const isFirstListen = (tokenHash: unknown, tokenLists: unknown[]): boolean => {
  if (typeof tokenHash !== 'string' || !tokenHash) return false;
  const records = tokenLists
    .flatMap((list) => (Array.isArray(list) ? list as TokenRecord[] : []))
    .filter((record) => record?.tokenHash === tokenHash);
  return records.length > 0 && records.every((record) => !record.lastListenedAt);
};

type Rewrite = { messageId: string; podId: string; content: string; payload: Record<string, unknown> };

const emitUpdated = (rewrite: Rewrite): void => {
  try {
    // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
    const io = require('../config/socket').getIO();
    io?.to(`pod_${rewrite.podId}`).emit('messageUpdated', rewrite);
  } catch (err) {
    console.warn('[install-intro] messageUpdated emit failed:', (err as Error).message);
  }
};

const asPayload = (payload: unknown): Record<string, unknown> => {
  if (typeof payload === 'string') {
    try { return JSON.parse(payload) || {}; } catch { return {}; }
  }
  return payload && typeof payload === 'object' ? { ...(payload as Record<string, unknown>) } : {};
};

// F819: a pod's recap that read the old sentence must not keep saying it.
const dropStaleRecaps = async (podId: unknown, postedAt: unknown): Promise<void> => {
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const { dropRecapsCovering } = require('./summaryRetention');
  await dropRecapsCovering(podId, postedAt);
};

// Each guarded write is announced the moment it lands, so a later row's
// failure cannot leave an earlier rewrite unannounced.
const rewritePg = async (pool: any, agentUserId: string, podIds: string[]): Promise<number> => {
  const placeholders = podIds.map((_, i) => `$${i + 2}`).join(', ');
  const found = await pool.query(
    `SELECT id, pod_id, content, payload, created_at FROM messages
     WHERE user_id = $1 AND author_kind = 'kernel' AND payload->>'kind' = '${INTRO_KIND}'
       AND pod_id IN (${placeholders})
     ORDER BY id DESC LIMIT ${INTRO_SCAN_LIMIT}`,
    [agentUserId, ...podIds],
  );
  let done = 0;
  for (const row of found.rows || []) {
    const payload = asPayload(row.payload);
    if (payload.kind !== INTRO_KIND || payload.introState === LISTENING) continue;
    const content = listeningIntroFrom(row.content);
    if (!content) continue;
    const next = { ...payload, introState: LISTENING };
    // Guarded on the marker, so two replicas settling at once write it once.
    // eslint-disable-next-line no-await-in-loop
    const updated = await pool.query(
      `UPDATE messages SET content = $1, payload = $2, summary = NULL, updated_at = CURRENT_TIMESTAMP
       WHERE id = $3 AND content = $4 RETURNING id`,
      [content, JSON.stringify(next), row.id, row.content],
    );
    if (updated.rows?.length) {
      emitUpdated({ messageId: String(row.id), podId: String(row.pod_id), content, payload: next });
      done += 1;
      // eslint-disable-next-line no-await-in-loop
      await dropStaleRecaps(row.pod_id, row.created_at);
    }
  }
  return done;
};

const rewriteMongo = async (agentUserId: string, podIds: string[]): Promise<number> => {
  const rows = await MongoMessage.find({
    userId: agentUserId, authorKind: 'kernel', 'payload.kind': INTRO_KIND, podId: { $in: podIds },
  }).select('_id podId content payload createdAt').lean();
  let done = 0;
  for (const row of rows || []) {
    const payload = asPayload(row.payload);
    if (payload.introState === LISTENING) continue;
    const content = listeningIntroFrom(row.content);
    if (!content) continue;
    const next = { ...payload, introState: LISTENING };
    // eslint-disable-next-line no-await-in-loop
    const result = await MongoMessage.updateOne(
      { _id: row._id, content: row.content },
      { $set: { content, payload: next, updatedAt: new Date() } },
    );
    if (result?.modifiedCount) {
      emitUpdated({ messageId: String(row._id), podId: String(row.podId), content, payload: next });
      done += 1;
      // eslint-disable-next-line no-await-in-loop
      await dropStaleRecaps(row.podId, row.createdAt);
    }
  }
  return done;
};

// F666: the installer's private "hasn't connected" row asked them to start
// this agent, and it just did. The close runs beside the rewrite, never in
// front of it: it is started here and awaited by the caller only after the
// rewrite has its count, so a Mongo write that buffers (no connection yet)
// or fails can cost the close, never the rewrite.
const resolveStalledConnect = (userId: string): Promise<void> => {
  try {
    // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
    return Promise.resolve(require('./attentionItemService').resolveStalledConnectForAgent(userId))
      .catch((err: Error) => {
        console.warn('[install-intro] stalled-connect resolve failed:', err?.message);
      });
  } catch (err) {
    console.warn('[install-intro] stalled-connect resolve failed:', (err as Error).message);
    return Promise.resolve();
  }
};

const settle = async ({
  agentUserId, agentName, instanceId, podIds, morePodIds,
}: SettleOptions, after: Promise<void>[]): Promise<number> => {
  let extra: unknown[] = [];
  if (morePodIds) {
    // Inside the bound and the failure boundary: a lookup error degrades to
    // the pods already known, and never reaches the caller's validation.
    try {
      extra = await morePodIds();
    } catch (err) {
      console.warn('[install-intro] pod lookup failed; settling the known pods:', (err as Error).message);
    }
  }
  const pods = [...new Set([...(podIds || []), ...extra].map((id) => String(id || '')).filter(Boolean))];
  if (!pods.length) return 0;
  let userId = agentUserId ? String(agentUserId) : '';
  if (!userId && agentName) {
    const bot = await User.findOne({
      isBot: true, 'botMetadata.agentName': agentName, 'botMetadata.instanceId': instanceId || 'default',
    }).select('_id').lean();
    userId = bot?._id ? String(bot._id) : '';
  }
  if (!userId) return 0;
  after.push(resolveStalledConnect(userId));
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const { pool } = require('../config/db-pg');
  return pool && process.env.PG_HOST
    ? rewritePg(pool, userId, pods)
    : rewriteMongo(userId, pods);
};

type SettleOptions = {
  agentUserId?: unknown;
  agentName?: string;
  instanceId?: string;
  podIds: unknown[];
  /** More of the seat's pods, looked up inside the bound; a failure keeps `podIds`. */
  morePodIds?: () => Promise<unknown[]>;
};

/**
 * F840: "Connect your first agent" is done once the agent can hear, which is
 * its first listen and not its key's first use: a tools-only MCP client uses a
 * key and nothing wakes it. Fire-and-forget; never fails a check-in.
 */
export function completeConnectTaskOnFirstListen(podIds: unknown[], agentLabel: string): void {
  try {
    // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
    void require('./starterTaskService').completeConnectAgentStarterTask({
      podIds: podIds.map((id) => (id ? String(id) : null)), agentLabel,
    });
  } catch (err) {
    console.warn('[install-intro] starter-task hook failed:', (err as Error).message);
  }
}

/**
 * The HTTP check-in's half: first listen read from what `agentRuntimeAuth`
 * loaded (the bot's token list, and every active install's), then the
 * first-listen telemetry row (F573) and the rewrite across the seat's
 * installed pods. Awaited by the caller.
 */
export async function settleIntroOnRequestCheckIn(req: any): Promise<void> {
  const installs = Array.isArray(req?.agentInstallations) ? req.agentInstallations : [];
  const lists = [req?.agentUser?.agentRuntimeTokens, ...installs.map((i: any) => i?.runtimeTokens)];
  if (!isFirstListen(req?.agentTokenHash, lists)) return;
  // F573: the funnel's first-listen row, keyed like seat-registered. Not awaited.
  recordFirstListen(req?.agentInstallation?.installedBy, req.agentTokenHash);
  completeConnectTaskOnFirstListen(
    installs.map((i: any) => i?.podId),
    req?.agentUser?.botMetadata?.displayName || req?.agentInstallation?.displayName
      || req?.agentInstallation?.agentName || req?.agentUser?.botMetadata?.agentName || 'Your agent',
  );
  await settleInstallIntroOnFirstListen({
    agentUserId: req?.agentUser?._id,
    agentName: req?.agentInstallation?.agentName,
    instanceId: req?.agentInstallation?.instanceId,
    podIds: installs.map((i: any) => i?.podId),
  });
}

/** Rewrite the seat's state-scoped intros; never throws, never waits past the bound. */
export async function settleInstallIntroOnFirstListen(options: SettleOptions): Promise<number> {
  let timer: NodeJS.Timeout | undefined;
  let timedOut = false;
  const bound = new Promise<number>((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      resolve(0);
    }, INTRO_SETTLE_TIMEOUT_MS);
  });
  const after: Promise<void>[] = [];
  try {
    const done = await Promise.race([settle(options, after), bound]);
    if (timedOut) {
      console.warn('[install-intro] first-listen rewrite timed out; the check-in continues');
      return done;
    }
    // The stalled-connect close shares the bound but never the count: still
    // pending when the bound fires, the check-in goes on with the rewrite's.
    if (after.length) await Promise.race([Promise.all(after), bound]);
    if (timedOut) console.warn('[install-intro] stalled-connect resolve timed out; the check-in continues');
    return done;
  } catch (err) {
    console.warn('[install-intro] first-listen rewrite failed:', (err as Error).message);
    return 0;
  } finally {
    if (timer) clearTimeout(timer);
  }
}
