import { escapeRegExp } from '../utils/escape';
import { Types, type QueryFilter } from 'mongoose';
import AgentEvent, { type IAgentEvent } from '../models/AgentEvent';
import AgentRun from '../models/AgentRun';
import Task from '../models/Task';
import { stampTask } from './taskWriteService';
import User from '../models/User';
import Pod from '../models/Pod';
import { AgentInstallation } from '../models/AgentRegistry';
import { carriesAgentMarkers, isReservedAgentEmail } from './agentIdentityService';
import { formatBoardPodLine } from './boardPodCue';
import { ownerSeatFor, queueOwnerTaskWake, type OwnerSeat } from './ownerTaskWakeService';
import {
  AUTHORSHIP_FIELDS, dependencySetBySeat, holdLiftedByAnother, ownerWroteTask, type TaskAuthorship,
} from './taskAuthorship';
import { releaseWake, reserveWake } from '../repositories/agentTaskWakeStateRepository';
import {
  clearRowWakeStamps, countRowOutcome, findRowWakeStates, recordRowWakes, resetRowWake, rowWakeKey, seatKey,
  stopRowWake, unstopRowWake, type RowWakeStamp,
} from '../repositories/agentTaskRowWakeStateRepository';

// ASSIGNED_TASK_WAKE_DELAY_MS: the kill test (scripts/shared-work-kill) shortens it.
// Anything but a positive number is ignored.
const setDelayMs = Number(process.env.ASSIGNED_TASK_WAKE_DELAY_MS);
export const DELAY_MS = Number.isFinite(setDelayMs) && setDelayMs > 0 ? setDelayMs : 5 * 60 * 1000;
const INTERVAL_MS = 30 * 60 * 1000;
// Consecutive failed wake runs on one row before the wake gives up on it.
const STOP_AFTER_FAILURES = 3;
const STOPPED_NOTE = 'I stopped retrying this after repeated errors. Reassign it or update it to try again.';
const normalized = (value: unknown): string => String(value || '').toLowerCase();
const exactIgnoringCase = (value: string): RegExp => (
  new RegExp(`^${escapeRegExp(value)}$`, 'i')
);

type Installation = { agentName: string; instanceId: string; podId: Types.ObjectId };
type Row = {
  _id: Types.ObjectId; podId: Types.ObjectId; taskId: string; title: string; status: string;
  assignee?: string | null; claimedBy?: string | null; dep?: string | null; depMockOk?: boolean; claimedOverDep?: string | null;
  lapsedFrom?: string | null; authorship?: TaskAuthorship;
  source?: string; updates?: Array<{ authorId?: string | null; author?: string | null; createdAt?: Date }>;
  // When the row became ready with no update by anyone: its dep was completed
  // (actionableRows), or its claim ran out (ownersRow).
  readyAt?: Date | null;
  // The owner's own request to this seat, and whether it rests (ownersRow).
  fromOwner?: boolean;
  resting?: boolean;
};
type RowState = {
  _id: string; lastWakeAt?: Date | null; lastWakeEventId?: Types.ObjectId | null; countedEventId?: Types.ObjectId | null;
  failures?: number; stoppedAt?: Date | null; lastVerdict?: string | null;
};
type WakeEvent = { _id: unknown; status?: string; delivery?: { outcome?: string; reason?: string | null } };

const rowKey = (seat: string, row: Row): string => rowWakeKey(seat, row._id);

// The dispatcher runs every minute, so a gate that keeps holding a seat would
// repeat its line each run. Each (seat, rows, gate) logs once per interval.
const skipLoggedAt = new Map<string, number>();
function logSkip(install: Installation, rows: Row[], gate: string, now: Date): void {
  const seat = `${install.agentName}/${install.instanceId || 'default'}`;
  const taskIds = rows.map((row) => row.taskId).join(',') || '-';
  const key = `${seat}|${taskIds}|${gate}`;
  const last = skipLoggedAt.get(key);
  if (last !== undefined && now.getTime() - last < INTERVAL_MS) return;
  if (skipLoggedAt.size > 5000) {
    skipLoggedAt.forEach((at, logged) => {
      if (now.getTime() - at >= INTERVAL_MS) skipLoggedAt.delete(logged);
    });
  }
  skipLoggedAt.set(key, now.getTime());
  console.debug(`[assigned-task-wake] skip seat=${seat} rows=${taskIds} gate=${gate}`);
}

// Native rows record no author: their id is minted `N-<num>-<agentName>-<base36>`.
// Rows created through the API open with a "Created by" update carrying the author's id.
const NATIVE_TASK_ID = /^N-\d+-(.+)-[0-9a-z]+$/;

function selfCreated(row: Row, install: Installation, principalId: string): boolean {
  if (row.source !== 'agent') return false;
  const authorId = row.updates?.[0]?.authorId;
  if (authorId) return String(authorId) === principalId;
  const minted = NATIVE_TASK_ID.exec(row.taskId);
  return Boolean(minted) && normalized(minted?.[1]) === normalized(install.agentName);
}

// Agent rows written before `isBot` existed carry only the install markers
// (the derived address, botType, agentName), so a person is a row with neither
// the flag nor any of those markers. The address is checked as a domain here,
// not through isAgentOwnedRow: that guards adoption, where only this seat's own
// address counts. Erring toward "agent" only keeps a self-set row quiet.
async function anyHuman(ids: unknown[]): Promise<boolean> {
  const unique = [...new Set(ids.map((id) => String(id || '')))].filter((id) => Types.ObjectId.isValid(id));
  if (!unique.length) return false;
  const users = await User.find({ _id: { $in: unique }, isBot: { $ne: true } })
    .select('email botType botMetadata.agentName').lean() as Array<{
      email?: string | null; botType?: string | null; botMetadata?: { agentName?: string | null } | null;
    }>;
  return users.some((user) => !isReservedAgentEmail(user.email) && !carriesAgentMarkers(user));
}

const updatedSince = (row: Row, since: Date): unknown[] => (row.updates || [])
  .filter((update) => update.createdAt && new Date(update.createdAt) > since)
  .map((update) => update.authorId);

// F42: what a completed run on this row has not seen yet. Every API change to a
// row (a note, status, reassignment, dep, title) records its author, so any
// update from someone other than this seat counts. Of the writes that record no
// author, only the kernel sweep's lease notes are bookkeeping: a system reopen
// counts. So does the row's dep being completed, which writes nothing on the row.
// eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
const kernelActor = (): string => require('./kernelWorkSweepService').KERNEL_ACTOR;
const changedSince = (row: Row, since: Date, principalId: string): boolean => (row.updates || [])
  .some((update) => update.createdAt && new Date(update.createdAt) > since
    && (update.authorId ? String(update.authorId) !== principalId : update.author !== kernelActor()))
  || Boolean(row.readyAt && new Date(row.readyAt) > since);

// The last wake on this row is counted, and its run completed: it saw the row.
const seenByCompletedRun = (state: RowState): boolean => Boolean(state.lastWakeAt)
  && state.lastVerdict === 'succeeded'
  && String(state.countedEventId ?? '') === String(state.lastWakeEventId ?? '');

// A person posted in the pod, or created or updated any row in it, after `since`.
async function humanActedInPodSince(podId: Types.ObjectId, since: Date): Promise<boolean> {
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const AgentMessageService = require('./agentMessageService');
  const rows = await Task.find({ podId, 'updates.createdAt': { $gt: since } })
    .select('updates.authorId updates.createdAt').lean() as Row[];
  if (await anyHuman(rows.flatMap((row) => updatedSince(row, since)))) return true;
  try {
    return await anyHuman(await AgentMessageService.authorIdsSince(podId, since));
  } catch (error) {
    // Fails closed: re-arming on an unreadable pod would bring back the
    // thirty-minute loop for as long as the read keeps failing. A missed re-arm
    // costs one delayed wake; the next update to a row re-arms it.
    console.warn('[assigned-task-wake] pod activity unreadable:', String(podId), (error as Error).message);
    return false;
  }
}

// 'open' until the wake's run settles; a run that did nothing for its own
// reason is neither a success nor a failure.
function verdictOf(event: WakeEvent | undefined): 'open' | 'failed' | 'succeeded' | 'neutral' {
  if (!event) return 'neutral';
  if (event.status === 'failed' || event.delivery?.outcome === 'error') return 'failed';
  if (event.status !== 'acked') return ['pending', 'folding', 'delivered'].includes(String(event.status)) ? 'open' : 'neutral';
  const outcome = event.delivery?.outcome;
  if (outcome === 'posted' || outcome === 'acknowledged') return 'succeeded';
  return outcome === 'no_action' && !event.delivery?.reason ? 'succeeded' : 'neutral';
}

async function countOutcomes(states: RowState[]): Promise<void> {
  const unsettled = states.filter((state) => state.lastWakeEventId
    && String(state.lastWakeEventId) !== String(state.countedEventId));
  if (!unsettled.length) return;
  const events = await AgentEvent.find({ _id: { $in: unsettled.map((state) => state.lastWakeEventId as Types.ObjectId) } })
    .select('status delivery.outcome delivery.reason').lean() as WakeEvent[];
  const byId = new Map(events.map((event) => [String(event._id), event]));
  for (const state of unsettled) {
    const verdict = verdictOf(byId.get(String(state.lastWakeEventId)));
    if (verdict === 'open') continue;
    const failures = verdict === 'failed' ? (state.failures || 0) + 1 : verdict === 'succeeded' ? 0 : (state.failures || 0);
    // The prior countedEventId guards against two schedulers counting one run twice.
    // eslint-disable-next-line no-await-in-loop
    const counted = await countRowOutcome(state._id, state.countedEventId, {
      countedEventId: state.lastWakeEventId, failures, lastVerdict: verdict,
    });
    if (counted) {
      state.countedEventId = state.lastWakeEventId;
      state.failures = failures;
      state.lastVerdict = verdict;
    }
  }
}

// Says so once on the row, in the agent's name, without touching updatedAt:
// the note must not read as a fresh revision that offers the row again.
async function stopRow(row: Row, state: RowState, install: Installation, principalId: string, now: Date): Promise<void> {
  if (!await stopRowWake(state._id, now)) return;
  const writeNote = () => stampTask(
    { _id: row._id },
    { $push: { updates: { text: STOPPED_NOTE, author: install.agentName, authorId: principalId, createdAt: now } } },
  );
  try {
    await writeNote().catch(writeNote);
  } catch (error) {
    // Un-stop so the next dispatch says so again, rather than a silent stop.
    await unstopRowWake(state._id, now);
    console.error('[assigned-task-wake] stop note not written:', state._id, (error as Error).message);
    return;
  }
  state.stoppedAt = now;
}

// The seat has moved one of its rows in this pod on since `since`: the row was
// completed (by the seat, a person, or merge evidence, which records no author:
// the queue moved on either way), or the seat itself blocked it. A blocked row
// counts only for the PATCH route's own "status → blocked" line by this seat, so
// a later note on a row it had already blocked is not a move. One wake shows
// several rows and asks for the next one, so after a move the rows it did not
// move have not been answered yet.
const BLOCKED_LINE = /status → blocked/;

// For an owner's own task (`owner`), a completed row counts when the owner or the
// seat closed it. Merge evidence counts for a task the owner wrote: anyone can
// put a PR on one of their own and merge it.
async function movedOnSince(install: Installation, principalId: string, since: Date, owner?: string): Promise<boolean> {
  const instance = normalized(install.instanceId || 'default');
  const alias = exactIgnoringCase(instance === 'default' ? normalized(install.agentName) : instance);
  return Boolean(await Task.exists({
    podId: install.podId,
    $and: [
      { $or: [{ assignee: alias }, { claimedBy: principalId }, { claimedBy: alias }] },
      { $or: [
        {
          status: 'done',
          completedAt: { $gt: since },
          ...(owner ? { $or: [
            { settledByUserId: { $in: [principalId, owner] } },
            { settledByUserId: null, 'authorship.title.by': owner },
          ] } : {}),
        },
        {
          status: 'blocked',
          updates: { $elemMatch: { authorId: principalId, createdAt: { $gt: since }, text: BLOCKED_LINE } },
        },
      ] },
    ],
  }));
}

// The rows that may wake this seat now. A row the agent created for itself
// wakes it once, then again only after a person acts in the pod. Any other
// row wakes it once, then again after a completed run only when it changed
// since (changedSince) or the seat moved another of its rows on. A run that
// fails is retried until STOP_AFTER_FAILURES consecutive runs fail; a person
// updating the row, or a run that succeeds, starts the count again.
async function wakeableRows(
  owned: Row[], install: Installation, principalId: string, seat: string, now: Date, ownerSeat: OwnerSeat | null,
): Promise<Row[]> {
  const states = await findRowWakeStates(owned.map((row) => rowKey(seat, row))) as RowState[];
  await countOutcomes(states);
  const byRow = new Map(states.map((state) => [state._id, state]));
  // Every row here is in the install's pod; read its activity once per cutoff.
  const actedSince = new Map<number, Promise<boolean>>();
  const humanActedSince = (since: Date): Promise<boolean> => {
    if (!actedSince.has(since.getTime())) actedSince.set(since.getTime(), humanActedInPodSince(install.podId, since));
    return actedSince.get(since.getTime()) as Promise<boolean>;
  };
  const movedOn = new Map<string, Promise<boolean>>();
  const seatMovedOnSince = (since: Date, owner?: string): Promise<boolean> => {
    const asked = `${since.getTime()}|${owner || ''}`;
    if (!movedOn.has(asked)) movedOn.set(asked, movedOnSince(install, principalId, since, owner));
    return movedOn.get(asked) as Promise<boolean>;
  };
  const wakeable: Row[] = [];
  for (const row of owned) {
    const state = byRow.get(rowKey(seat, row));
    if (selfCreated(row, install, principalId)) {
      // eslint-disable-next-line no-await-in-loop
      if (!state?.lastWakeAt || await humanActedSince(new Date(state.lastWakeAt))) wakeable.push(row);
      else logSkip(install, [row], 'awaiting-human', now);
      continue;
    }
    // Anyone can finish a dependency again and again. Its own wake is recorded
    // here too, so counting from that keeps an owner's task to one in an interval.
    const justWoken = row.fromOwner && state?.lastWakeAt
      && now.getTime() - new Date(state.lastWakeAt).getTime() < INTERVAL_MS;
    if (row.resting || justWoken) {
      logSkip(install, [row], 'unchanged', now);
      continue;
    }
    if (!state) {
      wakeable.push(row);
      continue;
    }
    const failing = Boolean(state.stoppedAt) || (state.failures || 0) > 0;
    // eslint-disable-next-line no-await-in-loop
    if (failing && state.lastWakeAt && await anyHuman(updatedSince(row, new Date(state.lastWakeAt)))) {
      // eslint-disable-next-line no-await-in-loop
      await resetRowWake(state._id);
      wakeable.push(row);
      continue;
    }
    if (state.stoppedAt) {
      logSkip(install, [row], 'stopped', now);
      continue;
    }
    if ((state.failures || 0) >= STOP_AFTER_FAILURES) {
      // eslint-disable-next-line no-await-in-loop
      await stopRow(row, state, install, principalId, now);
      logSkip(install, [row], 'stopped', now);
      continue;
    }
    if (seenByCompletedRun(state)) {
      const since = new Date(state.lastWakeAt as Date);
      const owner = row.fromOwner ? ownerSeat?.ownerUserId : undefined;
      // eslint-disable-next-line no-await-in-loop
      if (!changedSince(row, since, principalId) && !await seatMovedOnSince(since, owner)) {
        logSkip(install, [row], 'unchanged', now);
        continue;
      }
    }
    wakeable.push(row);
  }
  return wakeable;
}

// A post here would be refused until someone else speaks, so a wake could only spend tokens.
async function holdsFloor(install: Installation, principalId: string): Promise<boolean> {
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const AgentMessageService = require('./agentMessageService');
  const pod = await Pod.findById(install.podId).select('type agentRunCap').lean() as { type?: string; agentRunCap?: number } | null;
  return AgentMessageService.holdsFloor(install.podId, principalId, pod?.type, pod?.agentRunCap);
}

function owns(row: Row, install: Installation, principalId: string | null): boolean {
  const name = normalized(install.agentName);
  const instance = normalized(install.instanceId || 'default');
  const alias = instance === 'default' ? name : instance;
  const holder = normalized(row.claimedBy);
  // A person's Start names no holder, so the row is still its assignee's to claim (F841).
  if (row.status === 'claimed' && holder) {
    // A stale assignment never wakes a different seat from the live claimant.
    return (principalId !== null && holder === principalId) || holder === alias;
  }
  return normalized(row.assignee) === alias;
}

async function hasOtherWork(agentName: string, instanceId: string): Promise<boolean> {
  const [queued, running] = await Promise.all([
    AgentEvent.exists({
      agentName, instanceId, status: { $in: ['pending', 'folding', 'delivered'] },
      deliveryMode: { $ne: 'digest' },
    }),
    AgentRun.exists({ agentName, instanceId, status: { $in: ['queued', 'running'] } }),
  ]);
  return Boolean(queued || running);
}

async function actionableRows(rows: Row[]): Promise<Row[]> {
  const dependencies = await Task.find({
    podId: { $in: rows.map((row) => row.podId) },
    taskId: { $in: rows.map((row) => row.dep).filter((dep): dep is string => Boolean(dep)) },
  }).select('podId taskId status completedAt').lean();
  const doneAt = new Map(dependencies.filter((row) => row.status === 'done')
    .map((row) => [`${row.podId}:${row.taskId}`, (row as { completedAt?: Date | null }).completedAt ?? null]));
  // A row claimed over its dep isn't waiting on it, so its finish is no news either.
  const waits = (row: Row): boolean => Boolean(row.dep) && !(row.status === 'claimed' && row.claimedOverDep === row.dep);
  return rows.filter((row) => !waits(row) || row.depMockOk || doneAt.has(`${row.podId}:${row.dep}`))
    .map((row) => (waits(row) && doneAt.has(`${row.podId}:${row.dep}`)
      ? { ...row, readyAt: doneAt.get(`${row.podId}:${row.dep}`) } : row));
}

// A task the agent's owner wrote for it wakes it again only for what the owner
// or the agent did, or when its own claim ran out. A teammate's update must not
// restart a run the owner pays for. Nor must one who lifts a block or a wait the
// agent set: from the agent's own last word on the task, it rests until one of those.
function ownersRow(row: Row, seat: OwnerSeat): Row {
  const lapsedAt = row.status === 'pending' && row.lapsedFrom && row.authorship?.lapsedBy === seat.agentUserId
    ? [...(row.updates || [])].reverse().find((update) => update.author === kernelActor())?.createdAt : null;
  const times = [dependencySetBySeat(row, seat) ? row.readyAt : null, lapsedAt]
    .filter((at): at is Date => Boolean(at)).map((at) => new Date(at).getTime());
  const own = {
    ...row,
    fromOwner: true,
    updates: (row.updates || []).filter((update) => String(update.authorId) === seat.ownerUserId),
    readyAt: times.length ? new Date(Math.max(...times)) : null,
  };
  const wroteAt = [...(row.updates || [])].reverse().find((update) => String(update.authorId) === seat.agentUserId)?.createdAt;
  const resting = holdLiftedByAnother(row, seat)
    && !(wroteAt && changedSince(own, new Date(wroteAt), seat.agentUserId));
  return { ...own, resting };
}

export async function dispatchAssignedTaskWakes(now = new Date()): Promise<{ eligible: number; woken: number }> {
  const open = await Task.find({
    status: { $in: ['pending', 'claimed'] },
    $or: [
      { assignee: { $type: 'string', $ne: '' } },
      { status: 'claimed', claimedBy: { $type: 'string', $ne: '' } },
      // The claim sweep empties the assignee. An owner's assignment outlasts that.
      { status: 'pending', assignee: null, lapsedFrom: { $type: 'string' }, 'authorship.title.by': { $type: 'string' } },
    ],
  })
    .select(`_id podId taskId depMockOk claimedOverDep source ${AUTHORSHIP_FIELDS} `
      + 'updates.authorId updates.author updates.createdAt')
    .lean() as Row[];
  const rows = await actionableRows(open);
  if (!rows.length) return { eligible: 0, woken: 0 };
  const installs = await AgentInstallation.find({
    podId: { $in: rows.map((row) => row.podId) }, status: 'active',
  }).select('agentName instanceId podId').lean() as Installation[];
  const principals = await User.find({
    isBot: true,
    'botMetadata.agentName': { $in: [...new Set(installs.map((install) => install.agentName))].map(exactIgnoringCase) },
  }).select('_id botMetadata').lean();
  const principalIds = new Map(principals.map((user) => [
    seatKey(user.botMetadata?.agentName, user.botMetadata?.instanceId), String(user._id),
  ]));
  const candidates: Array<{ install: Installation; key: string; principalId: string; ownerSeat: OwnerSeat | null; assigned: Row[] }> = [];
  for (const install of installs) {
    const key = seatKey(install.agentName, install.instanceId);
    const principalId = principalIds.get(key);
    const here = rows.filter((row) => String(row.podId) === String(install.podId));
    if (!principalId) {
      const named = here.filter((row) => owns(row, install, null));
      if (named.length) logSkip(install, named, 'no-principal', now);
      continue;
    }
    // Only a task with a recorded author can be its owner's, and only one this
    // seat holds, is assigned, or was before a claim on it ran out.
    const authored = here.some((row) => row.authorship?.title?.by
      && (owns(row, install, principalId) || (row.status === 'pending' && !row.assignee)));
    // eslint-disable-next-line no-await-in-loop
    const ownerSeat = authored ? await ownerSeatFor({
      agentName: install.agentName, instanceId: install.instanceId, podId: String(install.podId),
    }) : null;
    const assigned = here.flatMap((row) => {
      if (ownerSeat && ownerWroteTask(row, ownerSeat)) return [ownersRow(row, ownerSeat)];
      return owns(row, install, principalId) ? [row] : [];
    });
    if (assigned.length) candidates.push({ install, key, principalId, ownerSeat, assigned });
  }
  // A seat gets one wake a run, from one pod. A seat on a personal login refuses
  // any task that isn't its owner's, so a pod with one of those goes first: such a
  // task elsewhere can't use up the seat's turn every time.
  const hasOwners = ({ assigned }: { assigned: Row[] }): number => Number(assigned.some((row) => row.fromOwner));
  candidates.sort((a, b) => hasOwners(b) - hasOwners(a));
  const visited = new Set<string>();
  let eligible = 0;
  let woken = 0;
  for (const { install, key, principalId, ownerSeat, assigned } of candidates) {
    if (visited.has(key)) continue;
    const fromOwner = (row: Row): boolean => Boolean(ownerSeat) && ownerWroteTask(row, ownerSeat as OwnerSeat);
    // eslint-disable-next-line no-await-in-loop
    let owned = await wakeableRows(assigned, install, principalId, key, now, ownerSeat);
    if (!owned.length) continue;
    // Historical webhook rows lost their reasons. Silent completions require
    // durable writer provenance, independent of mutable runtime configuration.
    // Skips are not turns and must not hide an earlier completed turn. Use
    // exactly this predicate again after reserving the wake slot.
    const completionFilter: QueryFilter<IAgentEvent> = {
      agentName: install.agentName, instanceId: install.instanceId,
      deliveryMode: { $ne: 'digest' }, status: 'acked',
      'delivery.updatedAt': { $type: 'date' },
      $or: [
        { 'delivery.outcome': { $in: ['posted', 'acknowledged'] } },
        {
          'delivery.outcome': 'no_action',
          'delivery.reason': { $in: [null, ''] },
          'delivery.reasonRecorded': true,
        },
      ],
    };
    // eslint-disable-next-line no-await-in-loop
    const last = await AgentEvent.findOne(completionFilter).sort({ 'delivery.updatedAt': -1 }).lean();
    const finishedAt = last?.delivery?.updatedAt;
    // A new agent whose first run failed, or that refused its first wake or never
    // got it, has finished nothing. Its owner's own tasks still remind it, once it
    // has been left alone as long. Anyone else's wait for a run that worked.
    if (!finishedAt) {
      const theirs = owned.filter((row) => row.fromOwner);
      if (theirs.length < owned.length) logSkip(install, owned.filter((row) => !row.fromOwner), 'no-completed-turn', now);
      if (!theirs.length) continue;
      owned = theirs;
    }
    // Only now: a pod whose tasks have nothing for it now must not hide another pod's.
    visited.add(key);
    // eslint-disable-next-line no-await-in-loop
    const recent = finishedAt ? new Date(finishedAt).getTime() + DELAY_MS > now.getTime() : await AgentEvent.exists({
      agentName: install.agentName, instanceId: install.instanceId, deliveryMode: { $ne: 'digest' },
      updatedAt: { $gt: new Date(now.getTime() - DELAY_MS) },
    });
    if (recent) {
      logSkip(install, owned, 'delay', now);
      continue;
    }
    // eslint-disable-next-line no-await-in-loop
    if (await hasOtherWork(install.agentName, install.instanceId)) {
      logSkip(install, owned, 'other-work', now);
      continue;
    }
    let floor: boolean;
    try {
      // eslint-disable-next-line no-await-in-loop
      floor = await holdsFloor(install, principalId);
    } catch (error) {
      // Fails closed for this install only, like humanActedInPodSince: an
      // unreadable pod skips its own wake and the sweep moves on to the rest.
      console.warn('[assigned-task-wake] floor unreadable:', String(install.podId), (error as Error).message);
      logSkip(install, owned, 'floor-unreadable', now);
      continue;
    }
    if (floor) {
      logSkip(install, owned, 'floor', now);
      continue;
    }
    eligible += 1;
    let reserved = false;
    let enqueueStarted = false;
    try {
      // Not reserved means a capped or racing worker holds the slot. The cap is
      // per seat, not per pod, and survives process restarts and event GC.
      // eslint-disable-next-line no-await-in-loop
      reserved = await reserveWake(key, now, INTERVAL_MS);
      if (!reserved) {
        logSkip(install, owned, 'seat-interval', now);
        continue;
      }
      // An assignment, pause or queued wake can change during reservation.
      // Recheck the actual rows and installation before crossing enqueue.
      // eslint-disable-next-line no-await-in-loop
      const [currentRows, active, busy, newest] = await Promise.all([
        Task.find({ _id: { $in: owned.map((row) => row._id) }, status: { $in: ['pending', 'claimed'] } })
          .select('+authorship').lean(),
        AgentInstallation.exists({ ...install, status: 'active' }),
        hasOtherWork(install.agentName, install.instanceId),
        AgentEvent.findOne(completionFilter).sort({ 'delivery.updatedAt': -1 }).select('_id').lean(),
      ]);
      // eslint-disable-next-line no-await-in-loop
      const current = await actionableRows((currentRows as Row[])
        .filter((row) => fromOwner(row) || owns(row, install, principalId)));
      if (!active || busy || !current.length || String(newest?._id) !== String(last?._id)) {
        // eslint-disable-next-line no-await-in-loop
        await releaseWake(key, now);
        logSkip(install, owned, 'recheck', now);
        continue;
      }
      // The owner's own tasks travel alone, so nobody else's words come with them.
      const theirs = current.filter(fromOwner).slice(0, 5);
      const shown = current.filter((row) => !fromOwner(row)).slice(0, 5);
      const shownKeys = [...theirs, ...shown].map((row) => rowKey(key, row));
      const recordRows = (stamp: RowWakeStamp, keys = shownKeys) => recordRowWakes(keys, stamp);
      // Recorded before the wake is queued: a wake the stop rule cannot see
      // must not happen. On failure the slot is returned below and nothing queues.
      try {
        // eslint-disable-next-line no-await-in-loop
        await recordRows({ lastWakeAt: now, lastWakeEventId: null });
      } catch (recordError) {
        // An ordered write can stamp some rows before it fails. Those rows were
        // not woken, so clear the stamp: at worst one extra wake, never a lost one.
        // eslint-disable-next-line no-await-in-loop
        await clearRowWakeStamps(shownKeys, now).catch((clearError: Error) => console.error('[assigned-task-wake] stamp not cleared:', key, clearError.message));
        throw recordError;
      }
      // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
      const AgentEventService = require('./agentEventService');
      enqueueStarted = true;
      const linkWake = async (wake: { _id?: unknown } | null, linked: Row[]) => {
        const link = () => recordRows(
          { lastWakeEventId: (wake?._id ?? null) as Types.ObjectId | null }, linked.map((row) => rowKey(key, row)),
        );
        try {
          await link().catch(link);
        } catch (stateError) {
          // The rows already carry lastWakeAt, so a self-set row still waits for a
          // person. Only this one run's outcome goes uncounted toward the stop.
          console.error('[assigned-task-wake] wake not linked to rows:', key, (stateError as Error).message);
        }
      };
      if (theirs.length) {
        // eslint-disable-next-line no-await-in-loop
        await linkWake(await queueOwnerTaskWake(ownerSeat as OwnerSeat, theirs.map((row) => row._id)), theirs);
      }
      // eslint-disable-next-line no-await-in-loop
      const wake = shown.length ? await AgentEventService.enqueue({
        agentName: install.agentName, instanceId: install.instanceId, podId: String(install.podId),
        type: 'chat.mention',
        payload: {
          triggerAuthor: 'kernel', assignedTaskWake: true,
          content: '[Your assigned work is still open]\n\n'
            + shown.map((row) => `- ${row.taskId}: ${row.title.slice(0, 220)}`).join('\n')
            + '\n\nContinue the next actionable row. Recheck its current state and claim it before starting. '
            + 'If you are waiting on a dependency or operator gate, mark the row blocked with the reason. '
            + 'Post only an action or a materially useful result.\n'
            + formatBoardPodLine(String(install.podId)),
        },
      }) : null;
      woken += 1;
      // eslint-disable-next-line no-await-in-loop
      if (shown.length) await linkWake(wake, shown);
    } catch (error) {
      // reserveWake answers a lost race with false; a duplicate key that still
      // escapes it (dual's insert retried once and lost again) is the same loss.
      if ((error as { code?: number }).code === 11000 && !reserved) {
        logSkip(install, owned, 'seat-interval', now);
        continue;
      }
      if (reserved && !enqueueStarted) {
        // No queue write was attempted, so returning this slot is safe.
        // eslint-disable-next-line no-await-in-loop
        await releaseWake(key, now);
        console.error('[assigned-task-wake] preflight failed:', key, (error as Error).message);
        continue;
      }
      // An enqueue can persist before reporting failure. Keep its reservation
      // on an ambiguous error so a retry cannot bypass the thirty-minute cap.
      throw error;
    }
  }
  return { eligible, woken };
}
