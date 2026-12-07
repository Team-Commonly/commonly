import { useMemo } from 'react';
import type { V2Agent } from '../hooks/useV2PodDetail';
import type { V2PodMember } from '../hooks/useV2Pods';
import {
  buildAgentUsername,
  isOpaqueInstanceToken,
  rawAgentName,
  slugifyAgentHandle,
} from './threadAgentIdentity';
import { mentionHandleFor } from './agentMentionHandle';

/**
 * F645. A handle is the stable mention key: it is what the message stores and
 * what the server resolves. A person reads the display name. This maps each
 * lowercase handle a pod can mention to the name people know it by.
 */
export type MentionLabels = Map<string, string>;

/**
 * The name an agent's install chose (its displayName), or a human-chosen
 * instanceId. People picked either one, so it shows even when it matches the
 * runtime's name ("Claude Code" on claude-code). The runtime `agentName`
 * itself is never a label.
 */
export const agentChosenName = (agent: V2Agent): string => {
  const instance = (agent.instanceId || 'default').toLowerCase();
  return agent.displayName?.trim()
    || agent.profile?.displayName?.trim()
    || (instance !== 'default' && !isOpaqueInstanceToken(instance) ? instance : '');
};

/**
 * Agent User-row username → the name its messages are signed with. The author
 * line and the mention labels both read this one map, so a chip and the byline
 * on the same agent's messages can't disagree. Keys mirror the backend's
 * buildAgentUsername: '<agentName>' for a default instance, else
 * '<agentName>-<instanceId>'.
 *
 * The backend payload key is `name` (buildAgentInstallationPayload), while
 * V2Agent declares `agentName`; rawAgentName reads both.
 */
export const buildAgentDisplayNames = (agents: V2Agent[] = []): Map<string, string> => {
  const map = new Map<string, string>();
  agents.forEach((agent) => {
    const name = rawAgentName(agent).toLowerCase();
    const instance = (agent.instanceId || '').toLowerCase();
    const username = !instance || instance === 'default' || instance === name
      ? name
      : `${name}-${instance}`;
    const display = agentChosenName(agent);
    if (username && display) map.set(username, display);
  });
  return map;
};

/**
 * The name people read for an agent: the name its install chose (the author
 * line's name), then the member's server-resolved `displayLabel`
 * (resolveAgentDisplayLabel), then its username.
 */
export const agentDisplayLabel = (agent: V2Agent, member?: V2PodMember, fallback = ''): string => (
  agentChosenName(agent)
  || member?.displayLabel?.trim()
  || member?.username
  || fallback
);

/** The name people read for a person: their display name, else their handle. */
export const personDisplayLabel = (member: V2PodMember): string => (
  member.displayName?.trim() || member.username || ''
);

const MENTIONABLE_HANDLE = /^[a-z0-9_-]{2,}$/;

/** True when the install's usual handle is its human-chosen instanceId, not its display slug. */
const handleIsInstance = (agent: V2Agent): boolean => {
  const name = rawAgentName(agent).toLowerCase();
  const instance = (agent.instanceId || 'default').toLowerCase();
  return Boolean(instance) && instance !== 'default' && instance !== name && !isOpaqueInstanceToken(instance);
};

const displaySlugOf = (agent: V2Agent): string => {
  const name = rawAgentName(agent);
  return slugifyAgentHandle(agent.displayName || agent.profile?.displayName || name) || name.toLowerCase();
};

/**
 * Every key the backend's mention map can give this install
 * (agentMentionService.buildMentionMap): its display slug, its instanceId, its
 * bare name, its explicit `<agentName>-<instanceId>` key and its username.
 */
const mentionKeysOf = (agent: V2Agent): string[] => {
  const name = rawAgentName(agent).toLowerCase();
  const instance = (agent.instanceId || 'default').toLowerCase();
  return [displaySlugOf(agent), instance, name, `${name}-${instance}`, buildAgentUsername(name, agent.instanceId)];
};

/**
 * F730. The rank the backend's mention map gives this install for each key
 * (agentMentionService.buildMentionMap, KEY_STRENGTH), in the same order: its
 * username when it isn't the bare name, its explicit `<agentName>-<instanceId>`
 * key, its bare name while it is the agent's only install in the pod, its
 * instanceId, then its display slug. A key goes to the highest rank. Two
 * things are left to the server's `mentionKeys` (F740): the slug of the label
 * the agent is shown with, which ranks above the install's slug, and who wins
 * an equal slug claim. So a tie here routes to nobody, and the composer falls
 * back to a key that is this install's alone.
 */
const keyRanksOf = (agent: V2Agent, agents: V2Agent[]): Map<string, number> => {
  const name = rawAgentName(agent).toLowerCase();
  const instance = (agent.instanceId || 'default').toLowerCase();
  const ranks = new Map<string, number>();
  const claim = (key: string, rank: number) => {
    if (key && rank > (ranks.get(key) ?? 0)) ranks.set(key, rank);
  };
  const canonical = buildAgentUsername(name, agent.instanceId);
  if (canonical !== name) claim(canonical, 5);
  claim(`${name}-${instance}`, 4);
  if (!agents.some((other) => other !== agent && rawAgentName(other).toLowerCase() === name)) claim(name, 3);
  claim(instance, 2);
  claim(displaySlugOf(agent), 1);
  return ranks;
};

/** True when the backend gives this key to this install: it outranks every other install's claim. */
const routesHere = (agent: V2Agent, agents: V2Agent[], key: string): boolean => {
  if (!MENTIONABLE_HANDLE.test(key)) return false;
  const mine = keyRanksOf(agent, agents).get(key) ?? 0;
  return mine > 0 && agents.every((other) => other === agent || (keyRanksOf(other, agents).get(key) ?? 0) < mine);
};

/**
 * The handle the composer inserts for an agent (`value`) and the handle it
 * would insert without a sibling install (`usualValue`). Mirrors the backend's
 * mention keys: a human-chosen instanceId, else the display slug.
 *
 * F730. The label this reads can differ from the one the server's map slugs:
 * the roster shows the identity's label ("Claude Code (Default)"), while the
 * map slugs the install's ("Claude Code"). So when the roster lists the keys
 * that reach this install, a handle that isn't one of them gives way to one
 * that is: the usual handle, then the server's own, then any routed key.
 */
export const agentMentionValues = (agent: V2Agent, agents: V2Agent[]): { value: string; usualValue: string } => {
  const usualValue = handleIsInstance(agent) ? (agent.instanceId || '').toLowerCase() : displaySlugOf(agent);
  const name = rawAgentName(agent).toLowerCase();
  const explicit = mentionHandleFor(agent, agents);
  // Without the server's keys, the first handle the backend's ranks give this
  // install: a slug or instanceId another install also claims (two "Claude
  // Code" agents, two installs on `laptop`) gives way to the username, then
  // the explicit key, which another install's explicit key can outrank.
  const guess = [explicit, usualValue, buildAgentUsername(name, agent.instanceId),
    `${name}-${(agent.instanceId || 'default').toLowerCase()}`]
    .find((key) => key && routesHere(agent, agents, key))
    || explicit
    || usualValue;
  const routed = (Array.isArray(agent.mentionKeys) ? agent.mentionKeys : [])
    .map((key) => String(key || '').toLowerCase())
    .filter((key) => MENTIONABLE_HANDLE.test(key));
  if (!routed.length || routed.includes(guess)) return { value: guess, usualValue };
  const value = [usualValue, (agent.mention || '').toLowerCase(), ...mentionKeysOf(agent)]
    .find((key) => routed.includes(key)) || routed[0];
  return { value, usualValue };
};

// Each installed agent by its own username, with the name its author line
// shows. The handle map and the identity map (F740) both start here, so they
// name an agent alike.
const agentIdentities = (
  memberByUsername: Map<string, V2PodMember>,
  agents: V2Agent[],
): Array<{ agent: V2Agent; username: string; label: string }> => agents.flatMap((agent) => {
  const name = rawAgentName(agent);
  if (!name) return [];
  const username = buildAgentUsername(name, agent.instanceId);
  const label = agentDisplayLabel(agent, memberByUsername.get(username));
  return label ? [{ agent, username, label }] : [];
});

const membersByUsername = (members: V2PodMember[]): Map<string, V2PodMember> => {
  const byUsername = new Map<string, V2PodMember>();
  members.forEach((member) => {
    const username = (member?.username || '').toLowerCase();
    if (username) byUsername.set(username, member);
  });
  return byUsername;
};

export const buildMentionLabels = (members: V2PodMember[] = [], agents: V2Agent[] = []): MentionLabels => {
  const labels: MentionLabels = new Map();
  const memberByUsername = new Map<string, V2PodMember>();
  // People first: a person's handle is never taken by an agent's loose slug key.
  members.forEach((member) => {
    const username = (member?.username || '').toLowerCase();
    if (!username) return;
    memberByUsername.set(username, member);
    if (!member.isBot) {
      const label = personDisplayLabel(member);
      if (label) labels.set(username, label);
    }
  });
  // Then every installed agent, by each handle that reaches it, with the same
  // name its author line shows. Effective handles (the username and the
  // handle the composer inserts) go first for every install, then every key
  // the server lists as reaching it (F730: a shared slug renders as the
  // install it wakes); a fallback `usualValue` fills only a key no install owns
  // as its own handle, so a default's display slug can't take a sibling's
  // instanceId handle.
  const entries = agentIdentities(memberByUsername, agents).map(({ agent, username, label }) => {
    const routed = Array.isArray(agent.mentionKeys) ? agent.mentionKeys.map((key) => String(key || '')) : [];
    return { label, username, routed, ...agentMentionValues(agent, agents) };
  });
  const claim = (handle: string, label: string) => {
    const key = handle.toLowerCase();
    const owner = memberByUsername.get(key);
    if (!key || (owner && !owner.isBot) || labels.has(key)) return;
    labels.set(key, label);
  };
  entries.forEach(({ label, username, value }) => [username, value].forEach((handle) => claim(handle, label)));
  entries.forEach(({ label, routed }) => routed.forEach((handle) => claim(handle, label)));
  entries.forEach(({ label, usualValue }) => claim(usualValue, label));
  // A bot member with no install row in this pod keeps the server's label.
  members.forEach((member) => {
    const username = (member?.username || '').toLowerCase();
    const label = member?.displayLabel?.trim();
    if (member?.isBot && username && label && !labels.has(username)) labels.set(username, label);
  });
  return labels;
};

/**
 * F740. Each agent in the pod by its own username, never by a handle it
 * answers to: the names a pinned chip reads. The handle map gives a key to
 * whichever agent answers to it now, so once reviewer/default leaves,
 * helper/reviewer's instanceId takes @reviewer there, and a chip pinned to
 * reviewer would name helper. Here reviewer has no entry, and the chip keeps
 * the name stored with the message. A bot member with no install row in this
 * pod is keyed by its own username, with the server's label.
 */
export const buildMentionIdentityLabels = (
  members: V2PodMember[] = [],
  agents: V2Agent[] = [],
): MentionLabels => {
  const identities: MentionLabels = new Map();
  agentIdentities(membersByUsername(members), agents).forEach(({ username, label }) => {
    if (!identities.has(username)) identities.set(username, label);
  });
  members.forEach((member) => {
    const username = (member?.username || '').toLowerCase();
    const label = member?.displayLabel?.trim();
    if (member?.isBot && username && label && !identities.has(username)) identities.set(username, label);
  });
  return identities;
};

/** F740: the agent one of a message's @handles reached when it was sent (messages.mention_targets). */
export interface MessageMentionTarget {
  handle: string;
  agentName: string;
  instanceId?: string;
  label?: string;
}

const NO_PINS: MentionLabels = new Map();

/**
 * F740. One message's pinned chips: each handle the message recorded, mapped
 * to the agent it reached when it was sent. A handle's owner can change later
 * (a same-named agent joins, an agent leaves), and a chip that resolved it in
 * the pod as it is now named an agent the message never reached. A pinned
 * handle reads as that agent's name in the pod now (`identities`, from
 * buildMentionIdentityLabels: by its own username, never by a handle another
 * agent now answers to), or the name it had when the message was sent once it
 * is no longer here. Handles the message did not record, and every message
 * from before, are absent, so their chips read the pod's labels as before. The
 * same empty map comes back whenever there is nothing to pin.
 */
export const mentionPinsFor = (
  identities: MentionLabels,
  targets: ReadonlyArray<MessageMentionTarget | null | undefined> | null | undefined,
): MentionLabels => {
  const pinned = (Array.isArray(targets) ? targets : []).filter((target): target is MessageMentionTarget => (
    !!target && typeof target === 'object'
    && typeof target.handle === 'string' && target.handle.trim() !== ''
    && typeof target.agentName === 'string' && target.agentName.trim() !== ''
  ));
  if (!pinned.length) return NO_PINS;
  const pins: MentionLabels = new Map();
  pinned.forEach((target) => {
    const username = buildAgentUsername(target.agentName.toLowerCase(), target.instanceId);
    const label = identities.get(username) || target.label?.trim() || username;
    pins.set(target.handle.trim().toLowerCase(), label);
  });
  return pins;
};

// Only the fields the label map reads, so an equal pod read gives an equal key.
const labelSignature = (members: V2PodMember[], agents: V2Agent[]): string => JSON.stringify([
  members.map((m) => [m?.username, m?.displayName, m?.displayLabel, m?.isBot]),
  agents.map((a) => [rawAgentName(a), a.instanceId, a.displayName, a.profile?.displayName, a.mention, a.mentionKeys]),
]);

/**
 * The label map for a pod, rebuilt only when a name in it changes. A parent
 * re-render with fresh but equal arrays keeps the same Map, so the context
 * value, and every memoized row reading it, stays put.
 */
export const useMentionLabelMap = (members: V2PodMember[] = [], agents: V2Agent[] = []): MentionLabels => {
  const signature = labelSignature(members, agents);
  // The signature covers every field buildMentionLabels reads.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(() => buildMentionLabels(members, agents), [signature]);
};

/** F740: the identity map for a pod (buildMentionIdentityLabels), rebuilt only when a name in it changes. */
export const useMentionIdentityLabelMap = (members: V2PodMember[] = [], agents: V2Agent[] = []): MentionLabels => {
  const signature = labelSignature(members, agents);
  // The signature covers every field buildMentionIdentityLabels reads.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(() => buildMentionIdentityLabels(members, agents), [signature]);
};
