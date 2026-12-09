/**
 * The server's record-v1 writer and reader (TASK-513, ADR-033).
 *
 * Lines are built by the shared reference writer, vendored byte-identical
 * from packages/seats/src (see vendor/seats/README.md), so a server line and
 * a local seat's line are the same format. The backend is the only writer:
 * one chain per (pod, task), plus one taskless chain per pod, each sequenced
 * under its PG row lock (repositories/recordChainRepository).
 *
 * D2: a writer emits only after its source write commits, and a failed emit
 * never blocks or undoes that write. Readers get an error, never an empty
 * record, when storage is unavailable.
 */
import { createHash, randomBytes } from 'crypto';
import {
  appendToChain, MAX_PAGE_LINES, pageAfter, readChain, RecordStoreUnavailableError,
  type ChainOpening, type ChainPage, type ChainRef,
} from '../repositories/recordChainRepository';
import { commitRecordLine } from './recordCommitments';
import { attachOpenings, buildRecordView } from './recordRedaction';
import type { RecordView } from './recordRedaction';

type Store = Parameters<typeof readChain>[1];

/* eslint-disable @typescript-eslint/no-require-imports, global-require */
const format = require('../vendor/seats/src/record/format') as {
  appendEntry: (prevLine: string | null, fields: Record<string, unknown>) => string;
  hashLine: (line: string) => string;
  isUserId: (value: unknown) => boolean;
  readRecord: (text: string) => Record<string, unknown>[];
  BOARD_ACTOR: RecordActor;
};
const otel = require('../vendor/seats/src/record/otel') as {
  toOtlpJson: (entries: Record<string, unknown>[], options: { serviceName: string }) => unknown;
};
/* eslint-enable @typescript-eslint/no-require-imports, global-require */

export type RecordActor = {
  type: 'agent' | 'human' | 'policy' | 'system';
  id: string;
  owner?: string;
  /** Agents only (ADR-033, spec §1): the person the agent acts for, and why. */
  onBehalfOf?: { id: string; role: 'requester' | 'assigner' };
};
export type RecordLineInput = {
  kind: string;
  /** Omit for the kind's default actor; null records "unknown" (spec §1). */
  actor?: RecordActor | null;
  data?: Record<string, unknown>;
  /** Whose connection a grant line names. Decides who forgets it; never stored. */
  connectionOwner?: string | null;
};
export { RecordStoreUnavailableError, type ChainPage, type ChainRef };

export const BOARD_ACTOR: RecordActor = format.BOARD_ACTOR;
/**
 * The server itself, for an entry no person or board write caused (a grant
 * found expired at use). The format's own default system actor is `seats`,
 * the local run writer, which would misname the server.
 */
export const SERVER_ACTOR: RecordActor = Object.freeze({ type: 'system', id: 'commonly' }) as RecordActor;

/**
 * Pods the record is written and served for. Nothing is public until a
 * non-author walks it (TASK-513), so the default is no pod; `*` is every pod.
 */
export const isRecordEnabled = (podId: unknown): boolean => {
  const list = String(process.env.RECORD_V1_PODS || '').split(',').map((id) => id.trim()).filter(Boolean);
  return list.includes('*') || (typeof podId === 'string' && list.includes(podId));
};

// A view is rebuilt from line 1, and a reader pages through it, so each page of
// a long chain would otherwise re-read and re-redact the whole chain. The key
// holds the head and the openings count: a new line or a deleted id misses at
// once, on every replica. Kept short and bounded, since views hold ids.
type CachedView = { view: RecordView; chain: { runId: string; headSeq: number; headHash: string | null }; at: number };
const VIEW_CACHE_MS = 5 * 60 * 1000;
const VIEW_CACHE_ENTRIES = 64;
const VIEW_CACHE_LINES = 200000;
const viewCache = new Map<string, CachedView>();

const cachedView = (key: string): CachedView | undefined => {
  const hit = viewCache.get(key);
  if (!hit) return undefined;
  viewCache.delete(key);
  if (Date.now() - hit.at > VIEW_CACHE_MS) return undefined;
  viewCache.set(key, hit); // Most recently used goes last.
  return hit;
};

const rememberView = (key: string, entry: Omit<CachedView, 'at'>): void => {
  viewCache.set(key, { ...entry, at: Date.now() });
  let lines = 0;
  viewCache.forEach(({ view }) => { lines += view.lines.length; });
  for (const [oldest, { view }] of viewCache) {
    if (viewCache.size <= 1 || (viewCache.size <= VIEW_CACHE_ENTRIES && lines <= VIEW_CACHE_LINES)) break;
    viewCache.delete(oldest);
    lines -= view.lines.length;
  }
};

/**
 * Who may read a pod's record lines: actual members, agents included. The
 * lines carry approver and credential-owner ids, so admins and agent-DM
 * observers who pass canViewPod are not readers. On an open pod a member reads
 * readRecordView instead. `members` is the lean, unpopulated array, so each
 * entry is an ObjectId.
 */
export const isRecordReader = (members: unknown, userId: unknown): boolean => (
  Boolean(userId) && Array.isArray(members)
  && members.some((member: unknown) => String(member) === String(userId))
);

/**
 * The spec's runId for a server chain (ADR-033 §8 q3, option a). Derived, so
 * the same pod and task always name the same chain, and so the id carries no
 * pod or task text beyond what the line's own podId/taskId already say.
 */
export const serverRunId = (ref: ChainRef): string => {
  const scope = ref.taskId ? `task/${ref.podId}/${ref.taskId}` : `pod/${ref.podId}`;
  const digest = createHash('sha256').update(`commonly.record/${scope}`, 'utf8').digest('hex').slice(0, 32);
  return `srv-${ref.taskId ? 'task' : 'pod'}-${digest}`;
};

type ActorSource = {
  _id?: unknown;
  isBot?: boolean;
  botMetadata?: { ownerUserId?: unknown } | null;
} | null | undefined;

/** An agent actor: its user id, plus its owner when that is a valid id. */
export const agentActor = (user: ActorSource): RecordActor | null => {
  const id = user?._id ? String(user._id) : '';
  if (!format.isUserId(id)) return null;
  const owner = user?.botMetadata?.ownerUserId ? String(user.botMetadata.ownerUserId) : '';
  return { type: 'agent', id, ...(format.isUserId(owner) && owner !== id ? { owner } : {}) };
};

/**
 * An agent actor acting for the person whose message started its run
 * (`role: 'requester'`, ADR-033 spec §1). The id comes from the run's trigger,
 * never from the agent's owner: a run no person started passes nothing and the
 * actor goes out unchanged. Only an agent actor carries it, and only an account
 * id is written: the format's own id rule would also pass a display name.
 */
export const actingForRequester = (actor: RecordActor | null, requesterId: unknown): RecordActor | null => {
  const id = requesterId ? String(requesterId) : '';
  if (!actor || actor.type !== 'agent' || !/^[a-f\d]{24}$/i.test(id)) return actor;
  return { ...actor, onBehalfOf: { id, role: 'requester' } };
};

export const humanActor = (userId: unknown): RecordActor | null => {
  const id = userId ? String(userId) : '';
  return format.isUserId(id) ? { type: 'human', id } : null;
};

/**
 * The authenticated caller of a request as an actor. An agent token sets
 * req.agentUser (never req.user); a legacy installation token may not resolve
 * one, and then the actor is unknown rather than guessed.
 */
export const requestActor = (req: {
  agentUser?: ActorSource;
  agentTokenHash?: unknown;
  user?: ActorSource;
  userId?: unknown;
}): RecordActor | null => {
  if (req.agentUser) return agentActor(req.agentUser);
  if (req.agentTokenHash) return null;
  const user = req.user || null;
  if (user?.isBot) return agentActor(user);
  return humanActor(req.userId || user?._id);
};

/**
 * A line's salt (record-v1 §8). Every server line takes one, so a kind held
 * back later needs no change here, and its hash can't be guessed at.
 */
export const newLineSalt = (): string => randomBytes(16).toString('hex');

/**
 * Append one source event's lines now. Throws on a malformed line or an
 * unavailable store; callers that must not fail use emitRecord.
 */
export async function appendRecord(
  ref: ChainRef,
  eventKey: string,
  inputs: RecordLineInput[],
  db?: Store,
): Promise<{ appended: number; duplicate: boolean }> {
  const runId = serverRunId(ref);
  return appendToChain(ref, runId, eventKey, (prevLine, storedRunId) => {
    const lines: string[] = [];
    const openings: ReturnType<typeof commitRecordLine>['openings'][] = [];
    let prev = prevLine;
    for (const raw of inputs) {
      const { input, openings: lineOpenings } = commitRecordLine(raw);
      openings.push(lineOpenings);
      prev = format.appendEntry(prev, {
        runId: storedRunId,
        ...(ref.taskId ? { taskId: ref.taskId } : {}),
        podId: ref.podId,
        ts: new Date().toISOString(),
        kind: input.kind,
        ...(input.actor === undefined ? {} : { actor: input.actor }),
        data: input.data || {},
        salt: newLineSalt(),
      });
      lines.push(prev);
    }
    return { lines, headHash: prev ? format.hashLine(prev) : '', openings };
  }, db);
}

// One promise tail per chain keeps this process's emits in source-commit
// order without making the source wait. Across replicas the row lock orders.
const tails = new Map<string, Promise<void>>();
const chainKey = (ref: ChainRef): string => `${ref.podId}\u0000${ref.taskId || ''}`;

/**
 * Record a committed source event, best-effort. Returns at once; never throws.
 * `inputs` may be a function, called in the chain's queue, when building the
 * lines needs a lookup: the event keeps the queue position of the call.
 * A failure logs one bounded line naming the chain and kinds, never data.
 */
export const emitRecord = (
  ref: ChainRef,
  eventKey: string,
  inputs: RecordLineInput[] | (() => Promise<RecordLineInput[]>),
): void => {
  if (!ref?.podId || !isRecordEnabled(ref.podId)) return;
  if (Array.isArray(inputs) && inputs.length === 0) return;
  const key = chainKey(ref);
  const run = async (): Promise<void> => {
    let lines: RecordLineInput[] = [];
    try {
      lines = Array.isArray(inputs) ? inputs : await inputs();
      if (lines.length > 0) await appendRecord(ref, eventKey, lines);
    } catch (error) {
      const err = error as { name?: string; code?: string; message?: string };
      console.warn(
        `[record] append failed pod=${ref.podId} task=${ref.taskId || '-'} `
        + `kinds=${lines.map((input) => input.kind).join(',') || '?'}: `
        + `${err.code || err.name || 'Error'} ${String(err.message || '').slice(0, 160)}`,
      );
    }
  };
  const next = (tails.get(key) || Promise.resolve()).then(run);
  tails.set(key, next);
  void next.then(() => { if (tails.get(key) === next) tails.delete(key); });
};

/** Resolves once every emit queued so far has settled. Tests and shutdown. */
export const flushRecordWrites = async (): Promise<void> => {
  while (tails.size > 0) {
    // eslint-disable-next-line no-await-in-loop
    await Promise.all([...tails.values()]);
  }
};

type RecordExport = {
  runId: string | null;
  entries: number;
  head: string | null;
  jsonl: string;
  /** Pass as `after` for the next page; null once a page reaches the head. */
  nextAfter: number | null;
};

/**
 * One page of a chain in record-v1's file form: one line per entry, each ending
 * in \n, with every id still held opened beside its commitment (§9). `entries`
 * and `head` describe the whole chain, not the page, so every page names the
 * same head.
 */
export async function readRecordExport(ref: ChainRef, db?: Store, page: ChainPage = {}): Promise<RecordExport> {
  const chain = await readChain(ref, db, page);
  if (!chain) return { runId: null, entries: 0, head: null, jsonl: '', nextAfter: null };
  const after = pageAfter(page);
  return {
    runId: chain.runId,
    entries: chain.headSeq,
    head: chain.headHash,
    jsonl: chain.lines.map((line, index) => {
      const seq = after + index + 1;
      return `${attachOpenings(line, (chain.openings || []).filter((row) => row.seq === seq))}\n`;
    }).join(''),
    nextAfter: chain.nextAfter,
  };
}

type RecordViewExport = RecordExport & { redacted: number; unlinked: number; unopened: number };

/**
 * A chain as an open pod's reader sees it (recordRedaction), one page of it.
 * Whether a line may show its hash depends on every line before it, so this
 * reads from the first line each time, and the same seq always serves the same
 * bytes. `head`, like `entries`, describes the whole chain, and is null when
 * the view can't show it. `limit: Infinity` is the whole view, for OTLP.
 */
export async function readRecordView(
  ref: ChainRef,
  viewerId: string,
  db?: Store,
  page: ChainPage = {},
  { agent = false }: { agent?: boolean } = {},
): Promise<RecordViewExport> {
  const probe = await readChain(ref, db, { limit: 1 });
  if (!probe) {
    return { runId: null, entries: 0, head: null, jsonl: '', nextAfter: null, redacted: 0, unlinked: 0, unopened: 0 };
  }
  const key = [ref.podId, ref.taskId || '', probe.headSeq, probe.headHash, probe.openingsTotal, viewerId, agent ? 'agent' : 'person'].join('|');
  const hit = cachedView(key);
  let chain: CachedView['chain'] = hit?.chain ?? probe;
  let view = hit?.view;
  if (!view) {
    const stored: string[] = [];
    const openings: ChainOpening[] = [];
    let next: Awaited<ReturnType<typeof readChain>> = await readChain(ref, db);
    while (next) {
      chain = next;
      stored.push(...next.lines);
      openings.push(...(next.openings || []));
      // eslint-disable-next-line no-await-in-loop -- one chain, read in order
      next = next.nextAfter === null ? null : await readChain(ref, db, { after: next.nextAfter });
    }
    view = buildRecordView(stored, String(viewerId), openings, { agent });
    rememberView(key, { view, chain });
  }
  const after = pageAfter(page);
  const lines = view.lines.slice(after, after + (page.limit ?? MAX_PAGE_LINES));
  const last = after + lines.length;
  return {
    runId: chain.runId,
    entries: chain.headSeq,
    head: view.headShown ? chain.headHash : null,
    jsonl: lines.map((line) => `${line}\n`).join(''),
    nextAfter: lines.length > 0 && last < view.lines.length ? last : null,
    redacted: view.redacted,
    unlinked: view.unlinked,
    unopened: view.unopened,
  };
}

/** The spec's deterministic OTLP/JSON export (§5) of a JSONL record. */
export const toOtlp = (jsonl: string): unknown => (
  otel.toOtlpJson(format.readRecord(jsonl), { serviceName: 'commonly' })
);
