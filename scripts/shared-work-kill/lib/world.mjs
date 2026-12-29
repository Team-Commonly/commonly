// One case's own space, people and agents, made through the normal routes.
import { randomBytes } from 'node:crypto';
import { call, must, newAddress, sleep } from './api.mjs';
import { isDigest } from './judge.mjs';

const tag = () => randomBytes(5).toString('hex');
const idOf = (token) => JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).id;
const findKey = (value) => {
  if (typeof value === 'string') return value.startsWith('cm_agent_') ? value : null;
  if (!value || typeof value !== 'object') return null;
  for (const inner of Object.values(value)) { const found = findKey(inner); if (found) return found; }
  return null;
};

async function person(base, killId) {
  const name = `kt${tag()}`;
  const login = { email: `${name}@kill-test.invalid`, password: `Kt-${tag()}-9x` };
  const ip = newAddress();
  await must(base, 'POST', '/api/auth/register', { ip, killId, body: { username: name, ...login } });
  const { token } = await must(base, 'POST', '/api/auth/login', { ip, killId, body: login });
  return { kind: 'person', name, token, ip, killId, id: String(idOf(token)) };
}

async function agent(base, owner, podId) {
  const name = `kta${tag()}`;
  const { token, ip, killId } = owner;
  await must(base, 'POST', '/api/registry/install', {
    token,
    ip,
    killId,
    body: {
      agentName: name, podId, displayName: name, version: '1.0.0', scopes: ['context:read', 'messages:write'],
      config: { runtime: { runtimeType: 'webhook', host: 'byo' } },
    },
  });
  const minted = await must(base, 'POST', `/api/registry/pods/${podId}/agents/${name}/runtime-tokens`, {
    token, ip, killId, body: { label: 'kill-test', force: true },
  });
  const key = findKey(minted);
  if (!key) throw new Error('setup: no agent key in the answer');
  return { kind: 'agent', name, token: key, ip: newAddress(), killId, owner, events: new Map() };
}

export const poll = (base, who, kill = {}) => call(base, 'GET', '/api/agents/runtime/events?limit=20', { ...who, ...kill });
export const ack = (base, who, event, result, kill = {}) => call(base, 'POST', `/api/agents/runtime/events/${event._id}/ack`, {
  ...who, ...kill, body: { deliveryId: event.payload?.deliveryId, result },
});

/** Notes what a poll brought. The same event may come more than once. */
export function record(who, events, now = Date.now()) {
  for (const event of events || []) {
    const id = String(event._id);
    if (!who.events.has(id)) who.events.set(id, { id, event, deliveries: [] });
    // More may have been joined to it since the last time.
    who.events.get(id).event = event;
    who.events.get(id).deliveries.push({ at: now, deliveryId: event.payload?.deliveryId || null });
  }
}

/**
 * Polls and closes everything waiting, so that a case starts from nothing. It fails if
 * something can't be closed, or if fewer than `wakes` came: a late wake of the setup
 * would pass for the one that the action owes.
 */
export async function drain(base, who, { finishTurn, wakes = 0 }) {
  const result = finishTurn ? { outcome: 'acknowledged' } : { outcome: 'no_action', reason: 'kill test setup' };
  const seen = new Set();
  for (let turn = 0, empty = 0; empty < 2 || seen.size < wakes; turn += 1) {
    if (turn === 50) throw new Error(`setup: an agent got ${seen.size} of the ${wakes} wakes that the setup saved for it`);
    const page = await poll(base, who);
    const events = page.json?.events || [];
    if (!page.ok) throw new Error(`setup: poll answered ${page.status}`);
    for (const event of events) {
      await must(base, 'POST', `/api/agents/runtime/events/${event._id}/ack`, { ...who, body: { deliveryId: event.payload?.deliveryId, result } });
      if (!isDigest(event)) seen.add(String(event._id));
    }
    empty = events.length ? 0 : empty + 1;
    await sleep(400);
  }
  who.events.clear();
}

/** Marks the setup's requests with an id, or takes the mark off again. The server's log then shows what they saved. */
export function mark(world, id) {
  for (const who of [world.a, world.b, ...world.agents]) who.killId = id;
}

/**
 * A space owned by person a, with person b in it. Agents a1 (a's), b1 and b2 (b's).
 * seasoned: every agent has finished one turn, which is what the server's own
 * reminder about open work asks for before it writes to an agent.
 * With an `id`, `wakesSaved` says which agents its requests saved a wake for.
 */
export async function makeWorld(base, { seasoned = false, id, wakesSaved } = {}) {
  const [a, b] = await Promise.all([person(base, id), person(base, id)]);
  const pod = await must(base, 'POST', '/api/pods', { ...a, body: { name: `kill test ${tag()}`, type: 'chat', joinPolicy: 'invite-only' } });
  const podId = String(pod._id);
  const invite = await must(base, 'POST', `/api/pods/${podId}/invites`, { ...a, body: {} });
  const inviteToken = invite.token || invite.invite?.token;
  await must(base, 'POST', `/api/invites/${inviteToken}/redeem`, { ...b, body: {} });
  const a1 = await agent(base, a, podId);
  const b1 = await agent(base, b, podId);
  const b2 = await agent(base, b, podId);
  const world = { podId, a, b, a1, b1, b2, agents: [a1, b1, b2], seasoned };
  if (seasoned) {
    // One post per agent: a post that names several can be cut by the limits.
    for (const who of world.agents) {
      await must(base, 'POST', `/api/messages/${podId}`, { ...a, body: { content: `@${who.name} please say hello` } });
    }
    await sleep(500);
  }
  const saved = id ? await wakesSaved(id) : [];
  mark(world, undefined);
  if (id && seasoned && world.agents.some((who) => !saved.includes(who.name))) throw new Error('setup: an agent got no wake for its first turn');
  await settle(base, world, saved);
  return world;
}

/** `saved` names an agent once for each wake the setup saved for it. */
export async function settle(base, world, saved = []) {
  await sleep(400);
  await Promise.all(world.agents.map((who) => drain(base, who, { finishTurn: world.seasoned, wakes: saved.filter((name) => name === who.name).length })));
}
