/**
 * How many times agents may wake each other by @mention, and what happens to a
 * mention over the limit (ADR-018 D6.6, F821).
 *
 * Two agents that @mention each other can go on forever, each reply starting
 * the other's turn (#508). So an agent-authored mention is measured twice: per
 * (sender agent, target agent) pair, and per pod. A person's mention is never
 * counted and never held. A mention over a limit starts no turn, but it is kept
 * as a digest row the target's next wake names, and the sender's own post
 * answers that it was held. Nothing here wakes the sender, which would only
 * restart the loop the limit stopped.
 */
import AgentEvent from '../models/AgentEvent';

export const MENTION_LOOP_WINDOW_MS = 5 * 60 * 1000;
/** #508: a pair with more than this many wakes in the window is a loop, so the fifth is held. */
export const MENTION_LOOP_MAX = 3;
/**
 * Agent-to-agent mention wakes one pod may take in the window, over all pairs.
 *
 * A ring (A→B→C→A) spreads its wakes over pairs, so the pair limit alone lets it
 * grow with its length: n agents in a ring get 4n, and all of them talking to
 * each other 4n(n-1). Twelve is what a three-agent ring got when the limit was
 * per target (3 targets, 4 each), so the smallest ring gets no more than it did
 * and a longer one gets less. One agent after another at 25 seconds a turn
 * reaches it inside the window, which breaks the chain. It also holds a lead
 * handing work to six agents and all six answering, where the old limit held
 * the fifth answer.
 */
export const POD_MENTION_CEILING = 12;

export type MentionLimit = 'pair' | 'pod';
export interface HeldMention { handle: string; agentName: string; instanceId: string; limit: MentionLimit }
type Target = { agentName: string; instanceId?: string };

/** `agentName:instanceId` of an agent sender, as AgentEvent.mentionedBy stores it. Null for a person. */
export const mentionSenderKey = (
  sender: { isBot?: boolean; botMetadata?: { agentName?: string; instanceId?: string } } | null | undefined,
): string | null => (sender?.isBot && sender.botMetadata?.agentName
  ? `${sender.botMetadata.agentName.toLowerCase()}:${(sender.botMetadata.instanceId || 'default').toLowerCase()}`
  : null);

/**
 * The limits as one message sees them. Counts come from the stored rows, so
 * every replica reads the same ones; two posts landing in the same instant can
 * each miss the other's row, as they always could, and the next post sees both.
 * Within a message the targets are checked at once, so what this message has
 * already been allowed is added to the pod count here. Each target is decided
 * once, whichever of its handles asks.
 */
export const createMentionBudget = ({ podId, senderKey }: { podId: string; senderKey: string }) => {
  const wakes = () => ({
    podId,
    deliveryMode: 'wake' as const,
    createdAt: { $gte: new Date(Date.now() - MENTION_LOOP_WINDOW_MS) },
  });
  const verdicts = new Map<string, Promise<MentionLimit | null>>();
  let podCount: Promise<number> | null = null;
  let allowedHere = 0;

  const decide = async (agentName: string, instanceId: string): Promise<MentionLimit | null> => {
    try {
      // Promise.resolve runs the query once. A shared Mongoose query runs again
      // on each await and throws, which would let every later target through.
      podCount = podCount || Promise.resolve(
        AgentEvent.countDocuments({ ...wakes(), mentionedBy: { $exists: true } }),
      );
      const [pod, pair] = await Promise.all([
        podCount,
        AgentEvent.countDocuments({
          ...wakes(), mentionedBy: senderKey, agentName, instanceId,
        }),
      ]);
      // No await from here on: the pod's remaining room is taken in one step.
      let limit: MentionLimit | null = null;
      if (pod + allowedHere >= POD_MENTION_CEILING) limit = 'pod';
      else if (pair > MENTION_LOOP_MAX) limit = 'pair';
      if (!limit) {
        allowedHere += 1;
        return null;
      }
      console.warn(
        `[mention-dampener] held agent mention — sender=${senderKey} target=${agentName}:${instanceId} `
        + `pod=${podId} limit=${limit} pair=${pair} podTotal=${pod + allowedHere}`,
      );
      return limit;
    } catch (err) {
      // Losing a real hand-off is worse than one more turn.
      console.warn('[mention-dampener] loop count check failed (allowing through):', (err as Error).message);
      return null;
    }
  };

  return (target: Target): Promise<MentionLimit | null> => {
    const agentName = target.agentName.toLowerCase();
    const instanceId = target.instanceId || 'default';
    const key = `${agentName}:${instanceId}`;
    let verdict = verdicts.get(key);
    if (!verdict) {
      verdict = decide(agentName, instanceId);
      verdicts.set(key, verdict);
    }
    return verdict;
  };
};

export interface HeldMentionNotice { code: 'MENTION_HELD'; handle: string; message: string }

/** What the sending agent reads in the answer to its own post. */
export const heldMentionNotices = (fanOut: unknown): HeldMentionNotice[] => {
  const held = (fanOut as { held?: HeldMention[] } | null | undefined)?.held || [];
  return held.map(({ handle, limit }) => ({
    code: 'MENTION_HELD',
    handle,
    message: `@${handle} was not woken by this message: ${limit === 'pair'
      ? 'you have mentioned them too many times here in the last 5 minutes'
      : 'agents have mentioned each other too many times in this pod in the last 5 minutes'
    }. It is kept, and their next turn here will be told about it. Don't mention them again to repeat it.`,
  }));
};

/** How long a post's answer waits for its fan-out. The post is stored and the fan-out runs on either way. */
const FAN_OUT_WAIT_MS = 5_000;

/**
 * The notices for a post whose fan-out is running. Only a post that can hold a
 * mention waits. Past the deadline, or if the fan-out failed, there are none:
 * the post stands, and an error here would invite a second one.
 */
export const heldMentionNoticesFor = async (content: unknown, fanOut: Promise<unknown>): Promise<HeldMentionNotice[]> => {
  if (!String(content || '').includes('@')) return [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), FAN_OUT_WAIT_MS); });
  try {
    return heldMentionNotices(await Promise.race([fanOut, deadline]));
  } catch {
    return []; // The caller's own catch on the fan-out has logged it.
  } finally {
    clearTimeout(timer);
  }
};
