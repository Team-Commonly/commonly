// The background traffic of the random mode: other people and agents, in spaces
// of their own, keep 8 requests going at a time over both servers. Nothing here
// is judged, and no request carries a kill header.
import { randomBytes } from 'node:crypto';
import { call, sleep } from './api.mjs';
import { makeWorld } from './world.mjs';

export const SIZE = 8;
// How the server's preload tells these requests from the others (preload/hooks.cjs).
export const CLIENT = 'commonly-kill-test-load/1';
// What one person or agent may do in a minute, below the server's own limits.
// Whoever has used that up asks for events instead, so the load never runs into a 429.
const PER_MINUTE = { create: 15, claim: 25, finish: 25, say: 50, 'say as an agent': 4, close: 80 };
const TURNS = ['say', 'create', 'claim', 'finish', 'poll', 'close'];
const text = () => `load ${randomBytes(4).toString('hex')}`;

export class Load {
  constructor({ servers, off = false }) {
    Object.assign(this, { servers, off });
    this.spaces = [];
    this.sent = 0;
    this.answered = 0;
    this.refused = {};
    // Actions during which no load request was answered.
    this.idle = 0;
  }

  /** New spaces for each batch, so that none of them grows without end. */
  async prepare(base) {
    if (this.off) return;
    this.spaces = await Promise.all(Array.from({ length: SIZE }, async () => ({
      w: await makeWorld(base), turn: 0, toClaim: [], toFinish: [], toClose: [], used: new Map(),
    })));
  }

  /** Runs `work` while the load is going. */
  async during(work) {
    const before = this.answered;
    this.on = true;
    const workers = this.off ? [] : this.spaces.map((space, i) => this.keepGoing(space, i));
    try {
      for (let turn = 0; workers.length && turn < 60 && this.answered - before < 2 * SIZE; turn += 1) await sleep(50);
      return await work();
    } finally {
      this.on = false;
      await Promise.all(workers);
      if (this.answered === before) this.idle += 1;
    }
  }

  /** Half of the load belongs to each server. While one is down, the other gets it all. */
  serverFor(i) {
    const home = this.servers[i % this.servers.length];
    return home.serving ? home : this.servers.find((s) => s.serving) || home;
  }

  async keepGoing(space, i) {
    space.turn = i;
    while (this.on) {
      const { who, method, path, body, then } = this.next(space);
      this.sent += 1;
      const answer = await call(this.serverFor(i).base, method, path, { ...who, body, client: CLIENT });
      if (answer.ok) {
        this.answered += 1;
        then?.(answer.json);
      } else if (answer.status) this.refused[answer.status] = (this.refused[answer.status] || 0) + 1;
      if (answer.status === 0) await sleep(50);
      if (answer.status === 429) await sleep(1000);
    }
  }

  /** May this person or agent do it once more within the minute? Counts it if so. */
  may(space, who, what) {
    const key = `${what}/${who.name}`;
    const recent = (space.used.get(key) || []).filter((at) => at > Date.now() - 60_000);
    const free = recent.length < PER_MINUTE[what];
    if (free) recent.push(Date.now());
    space.used.set(key, recent);
    return free;
  }

  next(space) {
    space.turn += 1;
    const kind = TURNS[space.turn % TURNS.length];
    const round = Math.floor(space.turn / TURNS.length);
    return (kind !== 'poll' && this[kind](space, round)) || this.poll(space, space.turn);
  }

  poll({ w, toClose }, n) {
    const who = w.agents[n % w.agents.length];
    return {
      who, method: 'GET', path: '/api/agents/runtime/events?limit=20', then: (json) => { toClose.push(...(json?.events || []).map((event) => ({ who, event }))); },
    };
  }

  close(space) {
    const { who, event } = space.toClose[0] || {};
    if (!who || !this.may(space, who, 'close')) return null;
    space.toClose.shift();
    return {
      who, method: 'POST', path: `/api/agents/runtime/events/${event._id}/ack`, body: { deliveryId: event.payload?.deliveryId, result: { outcome: 'no_action', reason: 'load' } },
    };
  }

  say(space, round) {
    const { w } = space;
    const who = [w.a, w.b, w.a1][round % 3];
    if (!this.may(space, who, who.kind === 'agent' ? 'say as an agent' : 'say')) return null;
    const body = { content: `@${[w.b1, w.b2][round % 2].name} ${text()}` };
    return who.kind === 'agent'
      ? { who, method: 'POST', path: `/api/agents/runtime/pods/${w.podId}/messages`, body: { ...body, continueAnyway: true } }
      : { who, method: 'POST', path: `/api/messages/${w.podId}`, body };
  }

  create(space, round) {
    const { w, toClaim } = space;
    const who = [w.a, w.b, w.a1][round % 3];
    const holder = [w.b1, w.b2][round % 2];
    if (!this.may(space, who, 'create')) return null;
    return {
      who, method: 'POST', path: `/api/v1/tasks/${w.podId}`, body: { title: text(), assignee: holder.name }, then: (json) => { if (json?.task) toClaim.push({ who: holder, id: json.task.taskId }); },
    };
  }

  claim(space) {
    const task = space.toClaim[0];
    if (!task || !this.may(space, task.who, 'claim')) return null;
    space.toClaim.shift();
    return {
      who: task.who, method: 'POST', path: `/api/v1/tasks/${space.w.podId}/${task.id}/claim`, body: { continueAnyway: true }, then: () => { space.toFinish.push(task); },
    };
  }

  finish(space) {
    const task = space.toFinish[0];
    if (!task || !this.may(space, task.who, 'finish')) return null;
    space.toFinish.shift();
    return { who: task.who, method: 'POST', path: `/api/v1/tasks/${space.w.podId}/${task.id}/complete`, body: { notes: 'load', continueAnyway: true } };
  }
}
