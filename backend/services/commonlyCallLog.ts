/**
 * TASK-513 slice 3: an agent's `commonly_*` calls as its owner reads them.
 *
 * The server writes each call as one `tool.call` line on the pod's record
 * (middleware/commonlyCallRecord.ts), keyed `commonly_call/<agentId>/<uuid>`,
 * so one agent's calls are found by that key across the pods' chains. A
 * caller passes only pods whose record its user may read, so this shows
 * nothing the pod record itself doesn't already serve them.
 */
import { readNewestLinesByKey } from '../repositories/recordChainRepository';

/** The event key of one call. It carries the agent's id so its calls can be found. */
export const commonlyCallKey = (agentId: string, toolCallId: string): string => (
  `commonly_call/${agentId}/${toolCallId}`
);

export type CommonlyCall = {
  podId: string;
  /** The task chain the call went on, or null for the pod's own chain. */
  taskId: string | null;
  seq: number;
  /** The line's own timestamp. */
  at: string;
  tool: string;
  status: 'completed' | 'failed';
};

/** The agent's newest calls in these pods, newest first. A line that isn't a call is skipped. */
export const readAgentCommonlyCalls = async (
  agentId: string,
  podIds: string[],
  limit: number,
): Promise<CommonlyCall[]> => {
  const lines = await readNewestLinesByKey(podIds, `commonly_call/${agentId}/`, limit);
  return lines.flatMap(({
    podId, taskId, seq, line,
  }) => {
    let entry: { kind?: unknown; ts?: unknown; data?: { title?: unknown; status?: unknown } } | null = null;
    try { entry = JSON.parse(line); } catch { return []; }
    if (entry?.kind !== 'tool.call' || typeof entry.data?.title !== 'string' || typeof entry.ts !== 'string') return [];
    return [{
      podId,
      taskId: taskId || null,
      seq,
      at: entry.ts,
      tool: entry.data.title,
      status: entry.data.status === 'failed' ? 'failed' : 'completed',
    }];
  });
};
