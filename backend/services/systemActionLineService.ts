// System action lines are kernel-authored facts. They bypass the ordinary
// message writer so they cannot create mention attention, wake agents, or
// advance a pod's human-message unread timestamp.
interface SystemActionLine {
  podId: string;
  actorUserId: string;
  actorName: string;
  actorUsername: string;
  actorAvatarUrl: string | null;
  actorIsBot: boolean;
  action: 'task-claimed';
  taskId: string;
  /** Names the claim, so a second try writes no second line (F856). */
  onceKey?: string;
}

interface PgMessageRow {
  id: number | string;
  created_at: Date | string;
}

interface SystemLineActor {
  podId: string;
  actorUserId: string;
  actorUsername: string;
  actorAvatarUrl: string | null;
  actorIsBot: boolean;
}

// What a kernel line places it next to: the thread a person asked in, and the
// message it is about. Both are PG message ids; anything else is dropped.
interface SystemLinePlacement {
  threadRootId?: string | number | null;
  replyToMessageId?: string | number | null;
}

/**
 * What makes a line safe to try twice (F856). Under a `key` it is written once. As the
 * end of a message's owed wake it takes that wake with it, so it is written only while
 * the wake is still owed.
 */
type SystemLineOnce = { key: string } | { endsWakeOf: string };

const pgMessageId = (value: unknown): number | null => (
  /^\d+$/.test(String(value ?? '')) ? Number(value) : null
);

async function insertSystemLine(
  line: SystemLineActor,
  content: string,
  payload: Record<string, unknown>,
  placement: SystemLinePlacement = {},
  once: SystemLineOnce | null = null,
): Promise<boolean> {
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const { pool } = require('../config/db-pg') as {
    pool: { query: (sql: string, params: unknown[]) => Promise<{ rows: PgMessageRow[] }> } | null;
  };
  if (!pool) throw new Error('System action lines require PostgreSQL');

  const threadRootId = pgMessageId(placement.threadRootId);
  const replyToMessageId = pgMessageId(placement.replyToMessageId);
  const values: unknown[] = [line.podId, line.actorUserId, content, JSON.stringify(payload)];
  let columns = 'pod_id, user_id, content, message_type, payload';
  let fields = "$1, $2, $3, 'system', $4::jsonb";
  if (threadRootId !== null || replyToMessageId !== null) {
    // A line beside a top-level message has an edge and no root on purpose, so
    // it carries the same mark as a top-level answer (F212) and the retention
    // repair leaves it where it is.
    columns += ', thread_root_id, reply_to_message_id, top_level_answer';
    fields += ', $5::int, $6::int, CASE WHEN $5::int IS NULL THEN TRUE END';
    values.push(threadRootId, replyToMessageId);
  }
  let sql = `INSERT INTO messages (${columns}) VALUES (${fields}) RETURNING id, created_at`;
  if (once) values.push('key' in once ? once.key : Number(once.endsWakeOf));
  if (once && 'key' in once) {
    sql = `WITH saved AS (${sql}), kept AS (
        INSERT INTO system_line_keys (key, message_id) SELECT $${values.length}::text, id FROM saved RETURNING key
      )
      SELECT id, created_at FROM saved`;
  } else if (once) {
    sql = `WITH ended AS (
        DELETE FROM message_owed_wakes WHERE message_id = $${values.length}::int RETURNING message_id
      ), saved AS (
        INSERT INTO messages (${columns}) SELECT ${fields} FROM ended RETURNING id, created_at
      )
      SELECT id, created_at FROM saved`;
  }
  let row: PgMessageRow | undefined;
  try {
    [row] = (await pool.query(sql, values)).rows;
  } catch (error) {
    // Its key is taken, so an earlier try wrote the line. This one saved nothing.
    if (once && 'key' in once && (error as { code?: string }).code === '23505') return false;
    throw error;
  }
  if (!row && once) return false;
  if (!row) throw new Error('System action line was not persisted');

  try {
    // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
    const { getIO } = require('../config/socket') as {
      getIO: () => { to: (room: string) => { emit: (event: string, data: unknown) => void } } | null;
    };
    getIO()?.to(`pod_${line.podId}`).emit('newMessage', {
      id: String(row.id),
      _id: String(row.id),
      pod_id: line.podId,
      podId: line.podId,
      user_id: line.actorUserId,
      content,
      message_type: 'system',
      messageType: 'system',
      payload,
      created_at: row.created_at,
      createdAt: row.created_at,
      user: {
        username: line.actorUsername,
        profile_picture: line.actorAvatarUrl,
        isBot: line.actorIsBot,
      },
      thread_root_id: threadRootId,
      reply_to_message_id: replyToMessageId,
    });
  } catch (error) {
    // The row is already durable; reconnect fetches it. A socket failure
    // cannot turn a successful claim into an HTTP error or a duplicate line.
    console.warn('[system-action] socket emit failed:', (error as Error).message);
  }
  return true;
}

export async function emitSystemActionLine(line: SystemActionLine): Promise<void> {
  await insertSystemLine(line, `${line.actorName} claimed ${line.taskId}`, {
    kind: 'system-action',
    action: line.action,
    actorName: line.actorName,
    taskId: line.taskId,
  }, {}, line.onceKey ? { key: line.onceKey } : null);
}

interface WakeGaveUpLine extends SystemLineActor {
  messageId: string;
  threadRootId?: string | number | null;
}

/**
 * F856. A message whose agents couldn't all be woken in a day of tries. It ends the
 * owed wake in the same statement: a stop leaves both or neither, and two servers
 * giving up together write one line. False when the wake was no longer owed.
 */
export const emitWakeGaveUpLine = (line: WakeGaveUpLine): Promise<boolean> => insertSystemLine(
  line,
  'Not every agent could be told about this message. The server tried for a day and has stopped. '
    + 'Mention whoever should act on it.',
  { kind: 'system-action', action: 'wake-gave-up', actorName: line.actorUsername },
  { threadRootId: line.threadRootId ?? null, replyToMessageId: line.messageId },
  { endsWakeOf: line.messageId },
);

/**
 * TASK-656. A person's message to an agent that never answered: delivered up
 * to the requeue cap and never acknowledged, or a webhook POST that failed.
 * Without this line the person waits on silence. It is placed in the thread they asked in, as a reply to their
 * message, and like every system line it wakes no agent.
 */
interface UnansweredMentionLine extends SystemLineActor {
  agentLabel: string;
  attempts: number;
  // F452: the event is still pending, so an answer may yet come. The line
  // must stay true if it does.
  stillPending?: boolean;
  messageId: string | number | null;
  threadRootId?: string | number | null;
  onceKey?: string;
}

export async function emitUnansweredMentionLine(line: UnansweredMentionLine): Promise<void> {
  const content = line.stillPending
    ? `${line.agentLabel} hasn't answered this yet and may be offline. `
      + 'Ask again later, or ask someone else in the pod.'
    : `${line.agentLabel} didn't answer this and may be offline. `
      + 'Ask again later, or ask someone else in the pod.';
  await insertSystemLine(line, content, {
    kind: 'system-action',
    action: 'mention-unanswered',
    actorName: line.agentLabel,
    attempts: line.attempts,
    ...(line.stillPending ? { stillPending: true } : {}),
  }, { threadRootId: line.threadRootId ?? null, replyToMessageId: line.messageId },
  line.onceKey ? { key: line.onceKey } : null);
}

/**
 * TASK-655. A person mentioned a Bring your own agent that has never polled.
 * Without this line the mention waits in a queue nobody reads and the person
 * sees silence. Placed as a reply to their mention, like the line above.
 * Callers dedupe with `hasNotConnectedLineToday`: one per agent per UTC day.
 */
interface NotConnectedLine extends SystemLineActor {
  agentLabel: string;
  agentKey: string;
  messageId: string | number | null;
  threadRootId?: string | number | null;
  /** Used only over MCP (Claude desktop, ChatGPT): it reads when opened in its app, never on a mention. */
  mcpOnly?: boolean;
  /** Placed on a computer, which starts it by itself: its owner has nothing to connect. */
  placed?: boolean;
}

const notConnectedText = (line: NotConnectedLine): string => {
  // The words the pod's status row already uses for it (podAgentLiveness.notConnected).
  if (line.placed) return `${line.agentLabel} isn't connected yet, so it won't answer here until it's running.`;
  return line.mcpOnly
    ? `${line.agentLabel} won't hear this mention. It only reads the pod when someone opens it in its app, `
      + 'or once its owner connects it with the computer setup command.'
    : `${line.agentLabel} isn't connected yet, so it won't see this until it runs. `
      + 'Its owner can connect it.';
};

export async function emitNotConnectedLine(line: NotConnectedLine): Promise<void> {
  const content = notConnectedText(line);
  await insertSystemLine(line, content, {
    kind: 'system-action',
    action: 'agent-not-connected',
    actorName: line.agentLabel,
    agentKey: line.agentKey,
    ...(line.mcpOnly ? { mcpOnly: true } : {}),
    ...(line.placed ? { placed: true } : {}),
  }, { threadRootId: line.threadRootId ?? null, replyToMessageId: line.messageId });
}

/**
 * F297. A person addressed an agent its owner stopped. Without this line the
 * mention waits and the room says nothing, which to anyone but the owner reads
 * as being ignored. It promises no reply: a wake can age out before a Start.
 * Callers dedupe with `hasStoppedLineSince`.
 */
interface StoppedLine extends SystemLineActor {
  agentLabel: string;
  agentKey: string;
  messageId: string | number | null;
  threadRootId?: string | number | null;
}

export async function emitStoppedLine(line: StoppedLine): Promise<void> {
  await insertSystemLine(line, `${line.agentLabel} is stopped, so it can't answer until its owner starts it.`, {
    kind: 'system-action',
    action: 'agent-stopped',
    actorName: line.agentLabel,
    agentKey: line.agentKey,
  }, { threadRootId: line.threadRootId ?? null, replyToMessageId: line.messageId });
}

/**
 * F270. A person wrote in a DM with an agent that no longer has an active install
 * anywhere. The room stays open, and the message would get a 200 and nothing else.
 * Callers dedupe with `hasRemovedLineSince`.
 */
type RemovedLine = StoppedLine;

export async function emitRemovedLine(line: RemovedLine): Promise<void> {
  await insertSystemLine(line, `${line.agentLabel} was removed, so it can't answer here.`, {
    kind: 'system-action',
    action: 'agent-removed',
    actorName: line.agentLabel,
    agentKey: line.agentKey,
  }, { threadRootId: line.threadRootId ?? null, replyToMessageId: line.messageId });
}

/**
 * F300. A person addressed a Bring your own agent whose listener has stopped
 * checking in. Its wake stays pending, so nothing else would ever speak up. It
 * promises nothing: the agent may never come back. Callers dedupe with
 * `hasOfflineLineSince`.
 */
type OfflineLine = StoppedLine;

export async function emitOfflineLine(line: OfflineLine): Promise<void> {
  await insertSystemLine(line, `${line.agentLabel} looks offline, so it may not answer for now.`, {
    kind: 'system-action',
    action: 'agent-offline',
    actorName: line.agentLabel,
    agentKey: line.agentKey,
  }, { threadRootId: line.threadRootId ?? null, replyToMessageId: line.messageId });
}

/**
 * An agent its owner has run without a sandbox, while a pod it is in is not
 * invite-only, or is publicly readable or listed (unsandboxedPodLineService).
 * `refused` when its computer just refused a turn for it. Otherwise hedged on
 * purpose: the mark is set by an unconfined start and not cleared by a later
 * sandboxed one, so this says only what stays true ("has been run") and "may
 * not answer". Callers dedupe with `hasUnsandboxedLineSince`.
 */
interface UnsandboxedPodLine extends StoppedLine {
  refused: boolean;
  /** This pod is one of the open ones. */
  here: boolean;
  /** The other open pods, by name where this pod's people may hear it, and how many more there are. */
  podNames: string[];
  elsewhere: number;
  /** One that this line points at is public or listed, which the join setting doesn't change. */
  leaveOnly: boolean;
}

// "A, B and C", as the page writes it in English (frontend/src/v2/utils/nameList.ts).
const listOf = (items: string[]): string => (
  items.length < 3 ? items.join(' and ') : `${items.slice(0, -1).join(', ')}, and ${items[items.length - 1]}`
);

export async function emitUnsandboxedPodLine(line: UnsandboxedPodLine): Promise<void> {
  const name = line.agentLabel;
  const elsewhere = Math.min(line.elsewhere, 2);
  const why = line.refused
    ? `${name} didn't answer. It has no sandbox on its owner's computer, so it answers only while every pod it's in is `
      + 'private and invite-only.'
    : `${name} has been run without a sandbox. Run that way, it answers only while every pod it's in is private and `
      + 'invite-only, so it may not answer, here or elsewhere.';
  const pods = listOf([
    ...(line.here ? ['this pod'] : []),
    ...line.podNames.map((podName) => `“${podName}”`),
    ...(elsewhere ? [elsewhere > 1 ? "other pods it's in" : "another pod it's in"] : []),
  ]);
  const fix = line.leaveOnly
    ? `Remove ${name} there so it can answer in its other pods${line.refused ? ' again' : ''}.`
    : `There, set “Who can join” to “Invite-only” or remove ${name}${line.refused ? ', then ask again' : ''}.`;
  await insertSystemLine(line, `${why} Open right now: ${pods}. ${fix}`, {
    kind: 'system-action',
    action: 'agent-unsandboxed-pod',
    actorName: name,
    agentKey: line.agentKey,
    refused: line.refused,
    leaveOnly: line.leaveOnly,
    here: line.here,
    // One or more: how many is nobody's business in a pod that isn't the owner's.
    elsewhere,
    podNames: line.podNames,
  }, { threadRootId: line.threadRootId ?? null, replyToMessageId: line.messageId });
}

/**
 * F873. The agent's last turn ended before its tool ran. From then on it gets its
 * waiting messages one at a time (oneMessageAtATime). `tooLong` is a CLI that says
 * why; an older one can't. Callers dedupe with `hasTurnNotStartedLineSince`.
 */
interface TurnNotStartedLine extends StoppedLine {
  tooLong: boolean;
  /** What updates Commonly on that computer, when an older CLI is what failed. */
  updateCommand: string | null;
}

export async function emitTurnNotStartedLine(line: TurnNotStartedLine): Promise<void> {
  const why = line.tooLong ? ': what it had to read was too long' : '';
  const update = line.updateCommand
    ? ` Updating Commonly on that computer may fix it: stop the agent there, then run ${line.updateCommand}. If it was started with --unsandboxed, add that again.` : '';
  await insertSystemLine(line, `${line.agentLabel} couldn't start on its owner's computer${why}. It will try again, one message at a time.${update}`, {
    kind: 'system-action',
    action: 'agent-turn-not-started',
    actorName: line.agentLabel,
    agentKey: line.agentKey,
    tooLong: line.tooLong,
    ...(line.updateCommand ? { updateCommand: line.updateCommand } : {}),
  }, { threadRootId: line.threadRootId ?? null, replyToMessageId: line.messageId });
}

/** F873. That agent's message is given up after all. Callers dedupe with `sharesTurnGivenUpLineSince`. */
export async function emitTurnGivenUpLine(line: StoppedLine & { onceKey: string }): Promise<void> {
  await insertSystemLine(line, `${line.agentLabel} couldn't start on its owner's computer, so it didn't answer. A shorter message may work.`, {
    kind: 'system-action',
    action: 'agent-turn-given-up',
    actorName: line.agentLabel,
    agentKey: line.agentKey,
  }, { threadRootId: line.threadRootId ?? null, replyToMessageId: line.messageId }, { key: line.onceKey });
}

/**
 * F270. A DM to an agent whose rows are all paused. It promises nothing: a paused
 * agent queues nothing, its owner may have gone, and a resume may land in a pod
 * this person isn't in. Callers dedupe with `hasPausedLineSince`.
 */
export async function emitPausedLine(line: RemovedLine): Promise<void> {
  await insertSystemLine(line, `${line.agentLabel} is paused, so it won't answer this.`, {
    kind: 'system-action',
    action: 'agent-paused',
    actorName: line.agentLabel,
    agentKey: line.agentKey,
  }, { threadRootId: line.threadRootId ?? null, replyToMessageId: line.messageId });
}

/**
 * F371. The owner declined someone's request to their agent. Placed beside the
 * request, so the person who asked sees the answer where they asked.
 */
interface RunRequestDeclinedLine extends SystemLineActor {
  ownerName: string;
  requesterName: string;
  agentLabel: string;
  messageId: string | number | null;
  threadRootId?: string | number | null;
}

export async function emitRunRequestDeclinedLine(line: RunRequestDeclinedLine): Promise<void> {
  const content = `${line.ownerName} declined ${line.requesterName}'s request, so ${line.agentLabel} won't run it.`;
  await insertSystemLine(line, content, {
    kind: 'system-action',
    action: 'run-request-declined',
    actorName: line.ownerName,
    requesterName: line.requesterName,
    agentLabel: line.agentLabel,
  }, { threadRootId: line.threadRootId ?? null, replyToMessageId: line.messageId });
}

/**
 * F371. A request nobody answered before its card aged out. The message it is
 * about is older than the card, so it or its thread may already be gone, and a
 * reference to a deleted row is refused: the line points only at what is left.
 */
interface RunRequestEndedLine extends SystemLineActor {
  requesterName: string;
  agentLabel: string;
  messageId: string | number | null;
  threadRootId?: string | number | null;
}

export async function emitRunRequestEndedLine(line: RunRequestEndedLine): Promise<void> {
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const { pool } = require('../config/db-pg') as {
    pool: { query: (sql: string, params: unknown[]) => Promise<{ rows: PgMessageRow[] }> };
  };
  const { rows } = await pool.query(
    'SELECT id FROM messages WHERE id = $1::int OR id = $2::int',
    [pgMessageId(line.threadRootId), pgMessageId(line.messageId)],
  );
  const left = (id: unknown) => (rows.some((row) => String(row.id) === String(id)) ? String(id) : null);
  const content = `${line.requesterName}'s request to ${line.agentLabel} ended without an answer. `
    + `${line.requesterName} can ask again.`;
  await insertSystemLine(line, content, {
    kind: 'system-action',
    action: 'run-request-ended',
    actorName: line.agentLabel,
    requesterName: line.requesterName,
    agentLabel: line.agentLabel,
  }, { threadRootId: left(line.threadRootId), replyToMessageId: left(line.messageId) });
}

/**
 * F371. A request to an agent that asks its owner first, which couldn't be put
 * to the owner, so it won't run. Beside the request, so the asker isn't left
 * waiting on a card that doesn't exist.
 */
interface RunRequestRefusedLine extends SystemLineActor {
  agentLabel: string;
  messageId: string | number | null;
  threadRootId?: string | number | null;
  onceKey?: string;
}

export async function emitRunRequestRefusedLine(line: RunRequestRefusedLine): Promise<void> {
  const content = `${line.agentLabel} asks its owner before running other people's requests, and this one couldn't reach them, so it won't run.`;
  await insertSystemLine(line, content, {
    kind: 'system-action',
    action: 'run-request-refused',
    actorName: line.agentLabel,
    agentLabel: line.agentLabel,
  }, { threadRootId: line.threadRootId ?? null, replyToMessageId: line.messageId },
  line.onceKey ? { key: line.onceKey } : null);
}

/**
 * F837. An agent that works only for its owner refused another agent's request
 * (requestNotTakenService). It names whose login it runs on, so both owners can
 * see why nothing happened and what to do. `open` is a pod open to strangers,
 * or a direct message: there an agent on an API key refuses as well, so the
 * line names both and doesn't offer the key as the way out. People outside the
 * pod can read it there, and only members are told whose agent it is (F402), so
 * it doesn't name the owner either.
 * Callers dedupe with `hasRequestNotTakenLineSince`.
 */
interface RequestNotTakenLine extends SystemLineActor {
  agentLabel: string;
  agentKey: string;
  askerLabel: string;
  askerKey: string;
  ownerName: string | null;
  open: boolean;
  messageId: string | number | null;
  threadRootId?: string | number | null;
}

export async function emitRequestNotTakenLine(line: RequestNotTakenLine): Promise<void> {
  const ownerName = line.open ? null : line.ownerName;
  const owner = ownerName || 'its owner';
  const refused = `${line.agentLabel} didn't take ${line.askerLabel}'s request.`;
  const content = line.open
    ? `${refused} It runs on ${owner}'s own login or API key, so here it only takes requests from ${owner}. `
      + `To get this done, ${owner} can ask it directly.`
    : `${refused} It runs on ${owner}'s own login, so it only takes requests from ${owner}. `
      + `To get this done, ${owner} can ask it directly, or move it to an API key so other agents can ask it too.`;
  await insertSystemLine(line, content, {
    kind: 'system-action',
    action: 'request-not-taken',
    actorName: line.agentLabel,
    agentKey: line.agentKey,
    askerName: line.askerLabel,
    askerKey: line.askerKey,
    ownerName,
    ...(line.open ? { open: true } : {}),
  }, { threadRootId: line.threadRootId ?? null, replyToMessageId: line.messageId });
}

/**
 * An agent refused its own owner because its key wasn't made for them
 * (requestNotTakenService). `connectPodId` is the pod its connect page opens on,
 * where the owner makes a new key; null when no pod of theirs would do.
 */
interface NewKeyNeededLine extends SystemLineActor {
  agentLabel: string;
  agentKey: string;
  connectPodId: string | null;
  messageId: string | number | null;
  threadRootId?: string | number | null;
}

export async function emitNewKeyNeededLine(line: NewKeyNeededLine): Promise<void> {
  const content = `${line.agentLabel} needs a new key before it can take its owner's requests. `
    + "The key it runs on now doesn't show that it was made for them. "
    + "Its owner can make a new one on the agent's connect page or in its settings.";
  await insertSystemLine(line, content, {
    kind: 'system-action',
    action: 'agent-needs-new-key',
    actorName: line.agentLabel,
    agentKey: line.agentKey,
    ...(line.connectPodId ? { connectPodId: line.connectPodId } : {}),
  }, { threadRootId: line.threadRootId ?? null, replyToMessageId: line.messageId });
}

/**
 * F849. Agents that kept waking one another reached the limit's last wait, so
 * what they send each other stays until a person acts. One line for the pod,
 * and none for each wake. Nobody writes in a private chat between two agents,
 * so there it says what else sends the messages on.
 */
interface AgentsWaitingLine extends SystemLineActor {
  agentLabel: string;
  otherLabel: string;
  scope: 'pair' | 'pod' | 'private-chat';
}

export async function emitAgentsWaitingLine(line: AgentsWaitingLine): Promise<void> {
  const content = {
    pair: `${line.agentLabel} and ${line.otherLabel} kept going back and forth, so some messages between them are on hold. `
      + 'Write anything here to let them continue.',
    pod: 'The agents here kept going back and forth, so their messages to each other are on hold. '
      + 'Write anything here to let them continue.',
    'private-chat': `${line.agentLabel} and ${line.otherLabel} kept going back and forth here, so their messages are on hold. `
      + 'If one of them is yours, write to it in any pod to let them continue.',
  }[line.scope];
  await insertSystemLine(line, content, {
    kind: 'system-action',
    action: 'agents-waiting',
    actorName: line.agentLabel,
    agentLabel: line.otherLabel,
    scope: line.scope,
  });
}

const hasAgentLineSince = async (action: string, podId: string, agentKey: string, since: Date): Promise<boolean> => {
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const { pool } = require('../config/db-pg') as {
    pool: { query: (sql: string, params: unknown[]) => Promise<{ rows: unknown[] }> } | null;
  };
  if (!pool) return true;
  const { rows } = await pool.query(
    `SELECT 1 FROM messages
     WHERE pod_id = $1 AND message_type = 'system' AND created_at >= $2
       AND payload->>'action' = $4 AND payload->>'agentKey' = $3
     LIMIT 1`,
    [podId, since, agentKey, action],
  );
  return rows.length > 0;
};

/** Whether a stopped line for this agent sits in the pod since `since`; no pool reads as yes. */
export const hasStoppedLineSince = (podId: string, agentKey: string, since: Date): Promise<boolean> => (
  hasAgentLineSince('agent-stopped', podId, agentKey, since)
);

/** Whether a new-key line for this agent sits in the pod since `since`; no pool reads as yes. */
export const hasNewKeyNeededLineSince = (podId: string, agentKey: string, since: Date): Promise<boolean> => (
  hasAgentLineSince('agent-needs-new-key', podId, agentKey, since)
);

/** Whether an offline line for this agent sits in the pod since `since`; no pool reads as yes. */
export const hasOfflineLineSince = (podId: string, agentKey: string, since: Date): Promise<boolean> => (
  hasAgentLineSince('agent-offline', podId, agentKey, since)
);

/** Whether a removed line for this agent sits in the pod since `since`; no pool reads as yes. */
export const hasRemovedLineSince = (podId: string, agentKey: string, since: Date): Promise<boolean> => (
  hasAgentLineSince('agent-removed', podId, agentKey, since)
);

/** Whether an unsandboxed-pod line for this agent sits in the pod since `since`; no pool reads as yes. */
export const hasUnsandboxedLineSince = (podId: string, agentKey: string, since: Date): Promise<boolean> => (
  hasAgentLineSince('agent-unsandboxed-pod', podId, agentKey, since)
);

/** Whether a turn-not-started line for this agent sits in the pod since `since`; no pool reads as yes. */
export const hasTurnNotStartedLineSince = (podId: string, agentKey: string, since: Date): Promise<boolean> => (
  hasAgentLineSince('agent-turn-not-started', podId, agentKey, since)
);

/**
 * Lets a message share the turn-given-up line this agent has in the pod since `since`:
 * the message's key is saved on that line, so a later try writes it none of its own
 * (F874). False when there is no such line, and when the key is saved already; the
 * message's own line then finds the key taken. No pool reads as yes.
 */
export async function sharesTurnGivenUpLineSince(
  podId: string, agentKey: string, since: Date, onceKey: string,
): Promise<boolean> {
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const { pool } = require('../config/db-pg') as {
    pool: { query: (sql: string, params: unknown[]) => Promise<{ rows: unknown[] }> } | null;
  };
  if (!pool) return true;
  const { rows } = await pool.query(
    `INSERT INTO system_line_keys (key, message_id)
     SELECT $4::text, id FROM messages
     WHERE pod_id = $1 AND message_type = 'system' AND created_at >= $2
       AND payload->>'action' = 'agent-turn-given-up' AND payload->>'agentKey' = $3
     LIMIT 1
     ON CONFLICT (key) DO NOTHING
     RETURNING key`,
    [podId, since, agentKey, onceKey],
  );
  return rows.length > 0;
}

const ENDED_LINES = {
  'connection-ended': (label: string) => (
    `${label} is no longer connected to this pod, because the person who connected it deleted their account.`),
  'ingest-token-ended': (label: string) => (
    `An incoming-message token on ${label} stopped working, because the person who made it deleted their account.`),
  'chat-token-ended': (label: string) => (
    `Agents here can no longer read the ${label} group, because the person who saved its access token deleted their `
    + 'account. The connector stays, and its owner can add a new token.'),
  'feed-token-ended': (label: string) => (
    `The ${label} feed stopped, because the person who saved its access token deleted their account. `
    + 'It starts again once a new token is saved.'),
  'bot-id-ended': (label: string) => (
    `The ${label} connector here needs a new bot ID, because the person who entered it deleted their account. `
    + "Until then it can't answer commands in the group, and agents can't read the group."),
  'app-install-ended': (label: string) => (
    `${label} can no longer use this pod, because the person who installed it deleted their account. `
    + 'Install it again if you still need it.'),
  'invite-links-ended': () => (
    'Some invite links to this pod stopped working, because the person who made them deleted their account. '
    + 'Make a new one if you still need it.'),
  'agent-webhook-ended': (label: string) => (
    `${label} no longer gets this pod's events at its webhook, because the person who added it deleted their account. `
    + 'Its owner can add a new one.'),
  'agent-keys-ended': (label: string) => (
    `A key or tool in ${label}'s settings stopped working, because the person who added it deleted their account. `
    + 'Its owner can add a new one.'),
};
export type EndedAction = keyof typeof ENDED_LINES;

/**
 * A connection, or something else a person had set up, ended because they
 * deleted their account. It names the service or the agent, never the person.
 * Posted under the deleted account's id, which chat already shows as "Deleted
 * user". Said once for each connection and action in each pod, however often
 * it's asked. A pod Postgres doesn't have yet is copied there first; when that
 * fails this throws, so the caller tries again. No line without a pool, or in a
 * pod that can't be copied because it's gone.
 */
export async function emitConnectionEndedLine(
  { action = 'connection-ended', ...line }: {
    podId: string; userId: string; label: string; connectionId: string; action?: EndedAction;
  },
): Promise<void> {
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const { pool } = require('../config/db-pg') as { pool: unknown };
  if (!pool) return;
  const post = async (): Promise<boolean> => {
    try {
      await insertSystemLine({
        podId: line.podId, actorUserId: line.userId, actorUsername: 'Deleted user', actorAvatarUrl: null, actorIsBot: false,
      }, ENDED_LINES[action](line.label), {
        kind: 'system-action', action, actorName: line.label, connectionId: line.connectionId,
      }, {}, { key: [action, line.podId, line.userId, line.connectionId].join(':') });
      return true;
    } catch (error) {
      if ((error as { code?: string }).code !== '23503') throw error; // foreign key: no such pod
      return false;
    }
  };
  if (await post()) return;
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const { mirrorPodCreated } = require('./pgMirrorWrite') as { mirrorPodCreated: (podId: string) => Promise<boolean> };
  if (!await mirrorPodCreated(line.podId)) throw new Error('the pod could not be copied to PostgreSQL');
  if (!await post()) console.warn('[account-deletion] no line in a pod PostgreSQL does not have: %s', line.podId);
}

/** Whether a paused line for this agent sits in the pod since `since`; no pool reads as yes. */
export const hasPausedLineSince = (podId: string, agentKey: string, since: Date): Promise<boolean> => (
  hasAgentLineSince('agent-paused', podId, agentKey, since)
);

/** Whether this agent's refusal of that one was told in the pod since `since`; no pool reads as yes. */
export async function hasRequestNotTakenLineSince(
  podId: string, agentKey: string, askerKey: string, since: Date,
): Promise<boolean> {
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const { pool } = require('../config/db-pg') as {
    pool: { query: (sql: string, params: unknown[]) => Promise<{ rows: unknown[] }> } | null;
  };
  if (!pool) return true;
  const { rows } = await pool.query(
    `SELECT 1 FROM messages
     WHERE pod_id = $1 AND message_type = 'system' AND created_at >= $2
       AND payload->>'action' = 'request-not-taken'
       AND payload->>'agentKey' = $3 AND payload->>'askerKey' = $4
     LIMIT 1`,
    [podId, since, agentKey, askerKey],
  );
  return rows.length > 0;
}

/**
 * Whether a not-connected line for this agent already sits in the pod since
 * UTC midnight. A missing pool reads as "already posted": no line is better
 * than a second line the person did not need.
 */
export async function hasNotConnectedLineToday(
  podId: string,
  agentKey: string,
  now: Date = new Date(),
): Promise<boolean> {
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const { pool } = require('../config/db-pg') as {
    pool: { query: (sql: string, params: unknown[]) => Promise<{ rows: unknown[] }> } | null;
  };
  if (!pool) return true;
  const startOfDay = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const { rows } = await pool.query(
    `SELECT 1 FROM messages
     WHERE pod_id = $1 AND message_type = 'system' AND created_at >= $2
       AND payload->>'action' = 'agent-not-connected' AND payload->>'agentKey' = $3
     LIMIT 1`,
    [podId, startOfDay, agentKey],
  );
  return rows.length > 0;
}
