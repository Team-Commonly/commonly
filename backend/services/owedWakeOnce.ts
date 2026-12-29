/**
 * F846, F856: a saved change or message can owe its agents a wake, and a send that
 * stopped halfway is made again. Each event carries the key of what it is owed for,
 * and one event per agent may carry it, so whoever was told already isn't woken twice.
 */
/* eslint-disable global-require, @typescript-eslint/no-require-imports */
import type { IHeldWake } from '../models/AgentEvent';

export interface OwedSend {
  key: string;
  /** An earlier send may have told some of the agents. */
  again?: boolean;
}

/** What a chat message's owed wake is called. */
export const messageWakeKey = (messageId: string): string => `message:${messageId}`;

/** The message is stored and an agent is still to be told. Not a failed send. */
export interface DeliveryNotice {
  code: 'AGENTS_NOT_TOLD_YET';
  message: string;
}

export const NOT_TOLD_YET: DeliveryNotice = {
  code: 'AGENTS_NOT_TOLD_YET',
  message: "Your message was saved. Not every agent could be told about it yet. The server keeps trying, so don't send it again.",
};

type EventOptions = { agentName: string; instanceId?: string; deliveryMode?: 'wake' | 'digest' } & Record<string, unknown>;

// One event per agent for each owed wake (the `owed_wake_once` index).
export const isAlreadyTold = (err: unknown): boolean => {
  const duplicate = err as { code?: number; message?: string };
  return duplicate.code === 11000 && Boolean(duplicate.message?.includes('owed_wake_once'));
};

type AgentRef = { agentName: string; instanceId?: string };

const eventExists = async (filter: Record<string, unknown>): Promise<boolean> => {
  const AgentEvent = require('../models/AgentEvent') as { exists: (query: unknown) => Promise<unknown> };
  return Boolean(await AgentEvent.exists(filter));
};

const hasEventFor = (agent: AgentRef, keys: string[]): Promise<boolean> => eventExists({
  owedKeys: { $in: keys },
  agentName: String(agent.agentName).toLowerCase(),
  instanceId: String(agent.instanceId || 'default'),
});

/** Whether the agent has a turn on this message. One that was passed on to it (F842) has no owed key. */
const hasTurnOn = async (event: EventOptions): Promise<boolean> => {
  const messageId = (event.payload as { messageId?: unknown } | undefined)?.messageId;
  return Boolean(messageId) && eventExists({
    agentName: String(event.agentName).toLowerCase(),
    instanceId: String(event.instanceId || 'default'),
    podId: event.podId,
    deliveryMode: 'wake',
    'payload.messageId': String(messageId),
  });
};

/** Whether an earlier try woke this agent. */
export const wasWoken = async (agent: AgentRef, owed?: OwedSend | null): Promise<boolean> => (
  Boolean(owed?.again) && hasEventFor(agent, [owed!.key])
);

/**
 * Who an earlier try gave this message to, when it named nobody (F842). A second
 * look could find another agent, and both would answer.
 *
 *   'one'        one agent, to hear it first. It may have passed the message on
 *                since: its wake is a digest then.
 *   'listeners'  the agents that hear every message here, because there was only one
 *                of them or nobody could be picked. Such a wake carries no mark.
 */
export const whoHasIt = async (owed?: OwedSend | null): Promise<'one' | 'listeners' | null> => {
  if (!owed?.again) return null;
  const owedKeys = { $type: 'string', $eq: owed.key };
  const heardFirst = { owedKeys, $or: [{ 'payload.unnamed': { $ne: null } }, { deliveryMode: 'digest' }] };
  if (await eventExists(heardFirst)) return 'one';
  const listener = { owedKeys, type: 'message.posted', 'payload.addressed': { $ne: true } };
  return await eventExists(listener) ? 'listeners' : null;
};

/** Whether an earlier try woke another agent for this message and left this one a copy to read later. */
export const wasLeftACopy = async (agent: AgentRef, owed?: OwedSend | null): Promise<boolean> => (
  Boolean(owed?.again) && await hasEventFor(agent, [`${owed!.key}:digest`])
  && eventExists({ owedKeys: { $type: 'string', $in: [owed!.key, `${owed!.key}:welcome`] } })
);

/** Whether an agent that an earlier try woke has collected the message. It may be done, and gone. */
export const wasTakenUp = async (owed?: OwedSend | null): Promise<boolean> => (
  Boolean(owed?.again) && eventExists({
    owedKeys: { $type: 'string', $in: [owed!.key, `${owed!.key}:welcome`] },
    deliveryMode: 'wake',
    status: { $in: ['delivered', 'acked'] },
  })
);

/** A queued event, as far as its sender reads it. */
type QueuedEvent = { deliveryMode?: string } & ({ status: 'pending' | 'delivered' } | { status: 'held'; held: IHeldWake });

/** Queue one event of an owed send, and answer with it. Null for an agent that has it already: it counts as told. */
export const enqueueOnce = async (event: EventOptions, owed?: OwedSend | null): Promise<QueuedEvent | null> => {
  // Required here: the event service's own fan-out comes back through this module.
  const AgentEventService = require('./agentEventService') as { enqueue: (options: unknown) => Promise<QueuedEvent> };
  // Its own key: a digest is no turn, so it can't stand in for a wake a later try sends.
  const keys = owed ? [owed.key, ...(event.deliveryMode === 'digest' ? [`${owed.key}:digest`] : [])] : [];
  if (owed?.again) {
    // The index decides. This spares a second try the cues that are shown once,
    // and an agent that was woken a digest of the same message.
    if (await hasEventFor(event, keys)) return null;
    if (event.deliveryMode === 'digest' && await hasTurnOn(event)) return null;
  }
  const given = owed ? { ...event, owedKey: keys[keys.length - 1] } : event;
  try {
    return await AgentEventService.enqueue(given);
  } catch (err) {
    if (owed && isAlreadyTold(err)) return null;
    throw err;
  }
};
