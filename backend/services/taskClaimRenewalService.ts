/**
 * Task claim renewal (F820, ADR-018 D4.1).
 *
 * A task claim is a 30-minute lease. A turn that ran longer than that lost its
 * row while it was still working, because nothing renewed the lease: the two
 * leases a live turn already renews are its event delivery and its message
 * claim. So the row rides the delivery. A claim records which of the agent's
 * outstanding deliveries it was made under, and the request that renews one of
 * those deliveries (POST /api/agents/runtime/events/renew, sent by every
 * wrapper once a minute while its turn runs) renews the row too. No client
 * changes, and a turn that ends, dies or is replaced stops renewing by itself.
 */
import { requirePodMember } from './podMembershipService';
import AgentEvent from '../models/AgentEvent';
import Task from '../models/Task';

export const TASK_CLAIM_LEASE_MS = 30 * 60 * 1000;

/**
 * How long after `claimedAt` a turn can keep a row by running alone.
 *
 * Two hours is four leases, and eight times the wrapper's default turn budget
 * (15 minutes). That budget is an operator setting with no useful upper bound,
 * and a wedged child whose wrapper still ticks looks exactly like a working
 * one, so the kernel needs its own limit. An agent that is really working past
 * it keeps the row with one call: claiming again restarts the clock, and a
 * progress note renews the lease. A stuck turn can do neither.
 */
export const TASK_CLAIM_RENEWAL_CAP_MS = 4 * TASK_CLAIM_LEASE_MS;

/** The most deliveries one claim is bound to; a runner's inbox page is 10. */
const MAX_BOUND_DELIVERIES = 50;

export interface DeliveryRef { eventId: string; deliveryId: string }
const deliveryKey = ({ eventId, deliveryId }: DeliveryRef): string => `${eventId}:${deliveryId}`;

/**
 * The deliveries a claim made now is made under. The agent does not say which
 * turn is calling, so this reads what it holds: its deliveries for the task's
 * own pod, or, when it has none there, all of them (a turn in one pod may claim
 * a row in another). Preferring the task's pod keeps a delivery that is only
 * waiting its turn behind this one from holding the row after this turn ends.
 * Empty for a person, and for an agent acting outside any turn: that claim
 * lapses after one lease, as it always has.
 */
export async function deliveriesHeldForClaim(
  agent: { agentName?: string; instanceId?: string }, podId: string,
): Promise<string[]> {
  if (!agent.agentName) return [];
  try {
    const held = await AgentEvent.find({
      agentName: String(agent.agentName).toLowerCase(),
      instanceId: String(agent.instanceId || 'default'),
      status: 'delivered',
      deliveryMode: { $ne: 'digest' },
      deliveryNonce: { $type: 'string' },
    }).select('podId deliveryNonce').sort({ createdAt: -1 }).limit(MAX_BOUND_DELIVERIES).lean();
    const here = held.filter((event) => String(event.podId) === podId);
    return (here.length ? here : held)
      .map((event) => deliveryKey({ eventId: String(event._id), deliveryId: String(event.deliveryNonce) }));
  } catch (error) {
    // Unbound, the claim is a plain 30-minute lease. Never a reason to refuse it.
    console.warn('[task-claim] deliveries unreadable; claim will not renew:', (error as Error).message);
    return [];
  }
}

/** Same rule as claiming: a write-member, or the outside agent this row was handed to (F127). */
async function mayHold(
  row: { podId: unknown; outsideAssignee?: { userId?: string } | null }, userId: string,
): Promise<boolean> {
  if (row.outsideAssignee?.userId === userId) return true;
  return !(await requirePodMember(String(row.podId), userId, { write: true })).error;
}

/**
 * Extend the rows claimed under these deliveries. The caller has checked that
 * each one belongs to a turn that is still running.
 *
 * Every condition that makes the claim live travels in the write's own filter,
 * so a peer's claim, a release, a completion or the kernel sweep landing first
 * makes this a no-op. A lapsed lease is not renewed even while nobody has taken
 * the row: it is already on offer. `$max` means a renewal never shortens a
 * lease, and `updatedAt` stays put, because a lease timestamp is not a board
 * change: no revision, note, socket event or wake.
 */
export async function renewTaskClaims(
  userId: unknown, deliveries: DeliveryRef[], now: Date = new Date(),
): Promise<number> {
  if (!userId || !deliveries.length) return 0;
  const holder = String(userId);
  const live = {
    status: 'claimed' as const,
    claimedByUserId: holder,
    claimDeliveries: { $in: deliveries.map(deliveryKey) },
    claimExpiresAt: { $gte: now },
  };
  const rows = await Task.find({
    ...live, claimedAt: { $gt: new Date(now.getTime() - TASK_CLAIM_RENEWAL_CAP_MS) },
  }).select('podId claimedAt outsideAssignee').lean();
  const renewed = await Promise.all(rows.map(async (row) => {
    if (!row.claimedAt || !await mayHold(row, holder)) return 0;
    const claimExpiresAt = new Date(Math.min(
      now.getTime() + TASK_CLAIM_LEASE_MS, row.claimedAt.getTime() + TASK_CLAIM_RENEWAL_CAP_MS,
    ));
    const result = await Task.updateOne(
      // claimedAt names the exact claim the cap was computed from.
      { _id: row._id, ...live, claimedAt: row.claimedAt },
      { $max: { claimExpiresAt } },
      { timestamps: false },
    );
    return result.modifiedCount;
  }));
  return renewed.reduce((sum, count) => sum + count, 0);
}
