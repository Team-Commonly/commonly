// ADR-038 (F657): the `work` record an `agent-states` row carries when the
// agent's owner shares where it's working with this pod. The server decides
// who gets it; this only reads it, defensively, so a malformed record shows
// nothing rather than something wrong.

export interface AgentWorkPeer {
  agentName: string;
  instanceId: string;
  ownerName?: string | null;
}

export interface AgentWorkRecord {
  repo: string | null;
  branch: string | null;
  /** Absent when the owner shares the branch only. */
  paths?: string[];
  pathsTruncated?: boolean;
  untrackedCount: number;
  receivedAt: string | null;
  /** The person who turned sharing on. */
  ownerName: string | null;
  /** The viewer owns this agent. */
  viewerOwns: boolean;
  overlap: { paths: string[]; with: AgentWorkPeer[] } | null;
}

const text = (value: unknown): string | null => (typeof value === 'string' && value ? value : null);
const strings = (value: unknown): string[] | null => (
  Array.isArray(value) && value.every((item) => typeof item === 'string') ? value as string[] : null
);

const readOverlap = (value: unknown): AgentWorkRecord['overlap'] => {
  if (!value || typeof value !== 'object') return null;
  const raw = value as { paths?: unknown; with?: unknown };
  const paths = strings(raw.paths);
  const peers = Array.isArray(raw.with) ? raw.with.filter((peer): peer is AgentWorkPeer => (
    Boolean(peer) && typeof peer.agentName === 'string' && Boolean(peer.agentName)
  )).map((peer) => ({
    agentName: peer.agentName,
    instanceId: text(peer.instanceId) || 'default',
    ownerName: text(peer.ownerName),
  })) : [];
  return paths?.length && peers.length ? { paths, with: peers } : null;
};

/** The server's window (ADR-038 §3): a record older than this is stale. */
export const WORK_RECORD_TTL_MS = 20 * 60 * 1000;

/**
 * The record, or null when there is nothing readable to show. With `now`, a
 * record received more than 20 minutes before it is null too: the server stops
 * sending it then, and a view whose reads stopped must not keep showing it.
 */
export const readWork = (value: unknown, { now }: { now?: number } = {}): AgentWorkRecord | null => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (now !== undefined && typeof raw.receivedAt === 'string') {
    const received = Date.parse(raw.receivedAt);
    if (Number.isFinite(received) && now - received > WORK_RECORD_TTL_MS) return null;
  }
  if ((raw.repo !== null && raw.repo !== undefined && !text(raw.repo))
    || (raw.branch !== null && raw.branch !== undefined && !text(raw.branch))) return null;
  const repo = text(raw.repo);
  const branch = text(raw.branch);
  let paths: string[] | undefined;
  if (raw.paths !== undefined && raw.paths !== null) {
    const list = strings(raw.paths);
    if (!list) return null;
    paths = list;
  }
  if (!repo && !branch && !paths) return null;
  // Only a number or a numeric string counts: Number() on an object can throw
  // (a null toString), and this runs during render.
  const count = raw.untrackedCount;
  const untracked = typeof count === 'number' || typeof count === 'string' ? Number(count) : 0;
  return {
    repo,
    branch,
    ...(paths ? { paths, pathsTruncated: raw.pathsTruncated === true } : {}),
    untrackedCount: Number.isSafeInteger(untracked) && untracked > 0 ? untracked : 0,
    receivedAt: text(raw.receivedAt),
    ownerName: text(raw.ownerName),
    viewerOwns: raw.viewerOwns === true,
    overlap: paths ? readOverlap(raw.overlap) : null,
  };
};

/** `host/owner/name` as `owner/name`: the host adds length, not meaning. */
export const repoLabel = (repo: string | null): string | null => {
  if (!repo) return null;
  const [, ...rest] = repo.split('/');
  return rest.length ? rest.join('/') : repo;
};

/** The key an agent-states row and an inspector agent share. */
export const agentKey = (agentName: string | undefined, instanceId: string | undefined): string => (
  `${String(agentName || '').toLowerCase()}:${String(instanceId || 'default').toLowerCase()}`
);
