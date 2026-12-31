// Runs cases: first without a kill, then once per gap. The kills go one at a
// time; the waiting for what's owed is shared by a whole batch, with both servers up.
import { ack, makeWorld, mark, poll, record, settle } from './world.mjs';
import { call, newId, sleep } from './api.mjs';
import { Load } from './load.mjs';
import { HOURS } from './ageing.mjs';
import {
  APART_REPEATS, atRisk, brokenByLoad, cutAfterEventOf, gapsOf, heldAgents, isReminder, LOAD_NEEDED, OWN_LAST, ownGap, ownWrite, toldAndOnce, worthKilling,
} from './judge.mjs';

const BATCH = 24;
const TRIES = 2;
// How long a held wake may take, on top of the normal wait. With the times that run.mjs
// sets, it's due within the normal wait, so this is for a server that is late.
const HELD_MS = 5 * 60_000;
const NONE_HELD = 'the server held no wake';
const isHeld = (run, item) => item.type === 'wake' && Boolean(run.held?.has(item.to.name));
// Random kills sent at most, for each one that is wanted. About 6 in 10 come after something was saved.
const MOST_SENT = 6;

async function inPool(items, size, work) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => {
    while (next < items.length) { const i = next; next += 1; results[i] = await work(items[i], i); }
  }));
  return results;
}

/** The same numbers for the same seed, so a random run can be repeated. */
export function seeded(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), state | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const casesOf = (actions) => actions.flatMap((action) => (action.variants || ['new agents']).map((variant) => ({ action, variant, gap: null })));
const owesOf = (found) => [...new Map(found.map((f) => [`${f.rule}/${f.part}`, [f.rule, f.part]])).values()];

export class Runner {
  constructor({ stack, waitMs, heldMs = HELD_MS, say }) {
    Object.assign(this, { stack, waitMs, heldMs, say });
    this.kills = 0;
    this.runs = 0;
    this.slowestMs = 0;
    // The polls while waiting, and the results that failed polls made worthless.
    this.polls = { sent: 0, failed: {} };
    this.unsure = [];
    // Owed wakes to an agent for whom the server held one, and how many of them came.
    this.held = { owed: 0, came: 0 };
    // The cases in which an outage kills nothing, and why.
    this.skipped = [];
  }

  get server() { return this.stack.web.alive ? this.stack.web : this.stack.jobs; }

  get up() { return this.server.base; }

  /** The slow part of a case, made ahead for a whole batch: people, agents and their space. */
  async prepare(plan) {
    this.runs += 1;
    const number = this.runs;
    const { server } = this;
    const world = await makeWorld(server.base, { seasoned: plan.variant === 'agents that finished a turn', id: newId(), wakesSaved: (id) => server.wakesSaved(id) });
    return { ...plan, number, world };
  }

  /**
   * Brings a case to the moment before its action. It's done right before the
   * action, not ahead: a batch takes minutes, and by then the server may have
   * sent a reminder or taken a delivery back.
   */
  async ready(run) {
    const { server } = this;
    for (const step of [run.action.setup].flat()) {
      const id = newId();
      mark(run.world, id);
      run.context = await step(server.base, run.world) || {};
      const saved = await server.wakesSaved(id);
      mark(run.world, undefined);
      if (!run.action.keepsEvents) await settle(server.base, run.world, saved);
      else if (!saved.includes(run.world.b1.name)) throw new Error('setup: the wake to be handed over was never saved');
    }
  }

  /** The action itself, on one server, cut at plan.gap or not at all. */
  async act(run) {
    const server = run.server;
    const id = newId();
    if (!run.action.request) {
      Object.assign(run, { sentAt: Date.now(), answer: null, writes: [], landed: false });
      return;
    }
    const request = run.action.request(run.world, run.context);
    // With `off`, nobody else may pay what is owed before the time has passed.
    if (run.off) await this.stack.servers.find((s) => s !== server).stop();
    run.sentAt = Date.now();
    const answering = call(server.base, request.method, request.path, {
      ...request.who, body: request.body, killId: id, killAt: run.gap || undefined,
    });
    if (run.gap) await Promise.race([server.child.exited, answering]);
    run.answer = await answering;
    if (run.gap) {
      // The kill may be in work that goes on after the answer.
      if (server.alive) await Promise.race([server.child.exited, server.quiet(id)]);
      run.writes = server.linesOf(id);
      const cut = run.writes.find((l) => l.t === 'kill');
      run.landed = Boolean(cut) && await server.died(3000);
      // A random kill counts only between the request's first and last write.
      if (run.between) {
        const between = run.landed && cut.done >= 1 && cut.done < run.between;
        run.load = cut?.load ?? 0;
        // Nor does it count if too little else was going on in that server.
        run.landed = between && run.load >= LOAD_NEEDED;
        run.tooQuiet = between && !run.landed;
      }
      // The write that was held back must not have gone out first, or nothing was between the two.
      const [, then] = / before:(\S+)$/.exec(run.gap) || [];
      if (then && run.writes.some((l) => l.t !== 'kill' && l.key === then)) run.landed = false;
      if (run.off && run.landed) { await server.stop(); await run.off(); }
      if (!server.alive) this.kills += 1;
      await this.startAll();
    } else {
      run.writes = await server.quiet(id);
      run.landed = false;
    }
    if (!run.gap && !run.answer.ok) {
      throw new Error(`"${run.action.name}" answered ${run.answer.status} without a kill: ${JSON.stringify(run.answer.json)?.slice(0, 300)}`);
    }
  }

  async startAll() {
    for (const one of this.stack.servers) if (!one.alive) await one.start();
  }

  /** Every agent of every run polls, on both servers in turn, until the time is up. */
  async observe(runs, ms = this.waitMs) {
    const until = Date.now() + ms;
    for (const run of runs) Object.assign(run, { observedAt: run.observedAt || Date.now(), observedMs: (run.observedMs || 0) + ms });
    const bases = this.stack.servers.map((s) => s.base);
    await Promise.all(runs.flatMap((run) => run.world.agents.map(async (who) => {
      await sleep(Math.random() * 2500);
      for (let turn = 0; Date.now() < until; turn += 1) {
        const page = await poll(bases[turn % 2], who);
        this.polls.sent += 1;
        if (!page.ok) {
          who.failedPolls = (who.failedPolls || 0) + 1;
          this.polls.failed[page.status] = (this.polls.failed[page.status] || 0) + 1;
        }
        const events = page.json?.events || [];
        record(who, events);
        for (const event of events) {
          if (await run.action.onEvent?.(bases[turn % 2], who, event, run.context)) continue;
          await ack(bases[turn % 2], who, event, { outcome: 'no_action', reason: 'kill test' });
        }
        await sleep(2500);
      }
    })));
  }

  /**
   * When agents wake one another too often, the server may hold a wake and send it on some
   * minutes later. It's owed all the same, so a run that misses such a wake is watched for
   * longer. Everything else is judged before that, or it would get more time too.
   */
  async judgeAll(runs) {
    const lines = this.stack.servers.flatMap((s) => s.log());
    let waiting = [];
    for (const run of runs) {
      run.held = heldAgents(lines.filter((l) => l.ms >= run.sentAt));
      if (await this.missesHeld(run)) waiting.push(run);
      run.found = await this.judge(run, waiting.includes(run) ? (item) => !isHeld(run, item) : undefined);
    }
    const late = waiting;
    const until = Date.now() + this.heldMs;
    for (let left = this.heldMs; waiting.length && left > 0; left = until - Date.now()) {
      this.say(`${waiting.length} runs miss a wake that the server holds; waiting on, for ${Math.ceil(left / 1000)} s at most`);
      await this.observe(waiting, Math.min(this.waitMs, left));
      const still = [];
      for (const run of waiting) if (await this.missesHeld(run)) still.push(run);
      waiting = still;
    }
    for (const run of late) run.found.push(...await this.judge(run, (item) => isHeld(run, item)));
  }

  async missesHeld(run) {
    if (!run.world.agents.some((who) => run.held.has(who.name))) return false;
    const owed = await run.action.after(this.up, run.world, run.context, run) || [];
    return owed.some((item) => isHeld(run, item) && toldAndOnce(item.to.events, item.matches).told.never);
  }

  /** `only` picks some of the things that the action owes. */
  async judge(run, only = () => true) {
    const found = [];
    let owed = await run.action.after(this.up, run.world, run.context, run);
    if (run.wakesOnly) owed = owed?.filter((item) => item.type === 'wake');
    const killed = Boolean(run.gap);
    const nameOf = (agent) => {
      const role = ['a1', 'b1', 'b2'].find((key) => run.world[key].name === agent) || 'an agent outside the case';
      const thing = owed?.find((item) => item.type === 'wake' && item.to.name === agent)?.thing;
      return thing ? `${role}, ${thing}` : role;
    };
    const whose = run.landed ? cutAfterEventOf(run.writes, nameOf) : undefined;
    const saved = Boolean(owed) && (!run.action.ownInLog || !killed || ownWrite(run.writes, run.action.own) > 0);
    // An agent whose polls failed may have missed what the server sent.
    const sure = (who, thing, result) => {
      if (result.verdict !== 'broken' || !who?.failedPolls) return result;
      this.unsure.push(`${run.action.name}: ${thing}: ${who.failedPolls} polls failed`);
      return { ...result, verdict: null, never: false, missing: 'can\'t tell: polls failed' };
    };
    const add = (rule, thing, result) => found.push({
      rule, part: thing, action: run.action.name, variant: run.variant, gap: run.label || run.gap, at: run.gap, required: run.required, repeats: run.repeats,
      server: run.server.name, run: run.number, landed: run.landed, saved, writes: run.gap ? undefined : run.writes.filter((l) => l.t === 'done').map((l) => l.key),
      ...(run.action.request ? {} : { nothingToCut: true }),
      ...(whose ? { whose } : {}),
      ...result,
      ...(result.never && result.missing ? { missing: `${result.missing} (not within ${Math.round(run.observedMs / 100) / 10} s)` } : {}),
    });
    const cut = run.landed && saved ? run.writes.find((l) => l.t === 'kill') : undefined;
    const lines = cut ? this.stack.servers.flatMap((s) => s.log()).filter((l) => l.ms >= run.sentAt) : [];
    const riskOf = (item, verdict) => ({ atRisk: atRisk(lines, cut, item.owed, verdict !== 'broken'), ...(item.owed?.cantTell ? { cantTell: item.owed.cantTell } : {}) });
    if (!owed) {
      // Nothing was saved, so nothing is owed. Without a kill that is a fault of the case.
      if (!killed) throw new Error(`"${run.action.name}" saved nothing without a kill`);
      if (run.found) throw new Error(`"${run.action.name}": its saved change was gone after the longer wait`);
      for (const [rule, thing] of run.owes) add(rule, thing, { verdict: 'kept' });
      return found;
    }
    for (const item of owed.filter(only)) {
      if (item.type === 'state') {
        const { verdict, missing, never, doubt } = sure(item.missed, item.thing, item);
        add(item.rule, item.thing, { verdict, missing, never, doubt, ...riskOf(item, verdict) });
        continue;
      }
      const { told, once } = toldAndOnce(item.to.events, item.matches);
      const held = isHeld(run, item);
      if (held) {
        this.held.owed += 1;
        if (told.verdict === 'kept') this.held.came += 1;
        else told.missing += ', though the log shows a held one for this agent';
      }
      // Then it's only one more message, and says nothing about held wakes.
      const noneHeld = run.action.holds && !killed && !held && told.verdict === 'kept';
      const seen = noneHeld ? { ...told, verdict: null, missing: NONE_HELD } : sure(item.to, item.thing, told);
      const risk = { ...riskOf(item, told.verdict), ...(held ? { held } : {}) };
      add(item.rule, item.thing, { ...seen, ...risk });
      const times = [...item.to.events.values()].filter(({ event }) => item.matches(event) && !isReminder(event)).map((entry) => entry.deliveries[0].at);
      if (times.length && !held) this.slowestMs = Math.max(this.slowestMs, Math.min(...times) - run.observedAt);
      add('told once', item.thing, { ...(seen === told ? once : { ...once, verdict: null, missing: seen.missing }), ...risk });
    }
    return found;
  }

  /**
   * With `load`, each action runs in the middle of other traffic. The setup and the waiting don't.
   * With `off`, the servers are off for a while between the actions and the waiting.
   */
  async batch(plans, { load = null, off = null } = {}) {
    const results = [];
    for (let i = 0; i < plans.length; i += BATCH) {
      const runs = await inPool(plans.slice(i, i + BATCH), 6, (plan) => this.prepare(plan));
      if (load) await load.prepare(this.up);
      for (const run of runs) {
        await this.ready(run);
        await (load ? load.during(() => this.act(run)) : this.act(run));
      }
      if (off) {
        for (const one of this.stack.servers) await one.stop();
        await off();
        await this.startAll();
      }
      this.say(`${runs.length} runs done, ${runs.filter((r) => r.landed).length} kills landed; waiting ${this.waitMs / 1000} s`);
      const counted = runs.filter((run) => !run.gap || run.landed);
      if (counted.length) {
        await this.observe(counted);
        await this.judgeAll(counted);
      }
      for (const run of runs) {
        run.found ||= run.owes.map(([rule, part]) => ({
          rule, part, action: run.action.name, variant: run.variant, gap: run.label || run.gap, at: run.gap, required: run.required, repeats: run.repeats, landed: false, verdict: null,
        }));
        results.push(...run.found);
        delete run.world;
      }
      plans.splice(i, runs.length, ...runs);
    }
    return results;
  }

  /** `onlyAt` leaves out every other gap; 'own' is the one after the action's own write (lib/faults.mjs). */
  async gaps(actions, { repeats, onlyAt }) {
    const cases = casesOf(actions);
    const { jobs, web } = this.stack;
    // Two runs without a kill, one on each server: they show the writes and must show what's owed.
    const controls = cases.flatMap((c) => [{ ...c, server: jobs }, { ...c, server: web }]);
    const results = await this.batch(controls);
    let plans = [];
    cases.forEach((c, i) => {
      const [one, two] = [controls[2 * i], controls[2 * i + 1]];
      const owes = owesOf(one.found);
      const wanted = onlyAt === 'own' ? ownGap(one.writes, c.action.own) : onlyAt;
      const gaps = worthKilling([...one.found, ...two.found]) ? gapsOf(one.writes, two.writes, c.action.apart).filter((gap) => !onlyAt || gap.at === wanted) : [];
      for (const gap of gaps) {
        // A short run stays short.
        const times = gap.apart && repeats > 1 ? Math.max(repeats, APART_REPEATS) : repeats;
        for (let n = 0; n < times; n += 1) plans.push({ ...c, gap: gap.at, required: gap.required, repeats: times, owes, server: n % 2 ? web : jobs });
      }
    });
    this.say(`${cases.length} cases, ${plans.length} kills planned`);
    for (let attempt = 0; attempt <= TRIES && plans.length; attempt += 1) {
      const found = await this.batch(plans);
      const missed = plans.filter((run) => !run.landed);
      // Only the last try of a kill that never lands is reported.
      results.push(...(attempt === TRIES ? found : found.filter((f) => f.landed)));
      plans = attempt === TRIES ? [] : missed.map(({ action, variant, gap, required, repeats: times, owes, server }) => ({ action, variant, gap, required, repeats: times, owes, server }));
    }
    return results;
  }

  /**
   * The servers are off for 25 hours while they owe a wake. One case at a time,
   * since a server that is up for the next one would pay what this one owes.
   * `off` lets the time pass.
   */
  async outage(actions, { repeats, off }) {
    const { jobs, web } = this.stack;
    const plain = () => casesOf(actions.filter((a) => !a.keepsEvents)).map((c) => ({ ...c, wakesOnly: true, server: web }));
    const controls = plain();
    const results = await this.batch(controls);
    // The same 25 hours without a kill. What they lose by themselves is broken without a kill.
    const aged = plain();
    results.push(...(await this.batch(aged, { off })).map((f) => (f.verdict === 'kept' ? f
      : { ...f, doubt: f.verdict !== 'broken', missing: `after ${HOURS} hours without a kill: ${f.missing}` })));
    for (const [i, { action, variant, writes, found }] of controls.entries()) {
      const gap = ownGap(writes, action.own);
      const noKill = (!found.length && 'it owes no agent a wake') || (!worthKilling(found) && (found.some((f) => f.missing === NONE_HELD) ? NONE_HELD : 'nothing it owes came without a kill'))
        || (!worthKilling(aged[i].found) && `nothing it owes came after ${HOURS} hours without a kill`) || (!gap && 'its own write isn\'t in the log');
      if (noKill) {
        for (const one of found) one.noKill = noKill;
        this.skipped.push(`${action.name} (${variant}): ${noKill}`);
        this.say(`no kill in ${this.skipped.at(-1)}`);
        continue;
      }
      for (let n = 0; n < repeats; n += 1) {
        for (let attempt = 0; attempt <= TRIES; attempt += 1) {
          const plans = [{ action, variant, wakesOnly: true, off, gap, label: `${gap}, then off for ${HOURS} hours`, required: true, owes: owesOf(found), server: n % 2 ? web : jobs }];
          const one = await this.batch(plans);
          if (plans[0].landed || attempt === TRIES) { results.push(...one); break; }
        }
      }
    }
    return results;
  }

  /** Every case once, without a kill. */
  async plain(actions) {
    return this.batch(casesOf(actions).map((c) => ({ ...c, server: this.stack.web })));
  }

  /**
   * Kills at random moments of random cases, under load, until `wanted` of them
   * have landed after something was saved. The runs without a kill are done without
   * the load first, then with it: it may not break anything by itself.
   */
  async random(actions, { wanted, seed, loadOff = false }) {
    const next = seeded(seed);
    const pick = (list) => list[Math.floor(next() * list.length)];
    const { jobs, web } = this.stack;
    const load = new Load({ servers: this.stack.servers, off: loadOff });
    const cases = casesOf(actions.filter((a) => a.request));
    const calm = await this.batch(cases.map((c) => ({ ...c, server: web })));
    this.slowestMs = 0;
    const controls = cases.flatMap((c) => [{ ...c, server: jobs }, { ...c, server: web }]);
    const results = await this.batch(controls, { load });
    const spoiled = brokenByLoad(calm, results);
    const usable = [];
    for (let i = 0; i < controls.length; i += 2) {
      const pair = [controls[i], controls[i + 1]];
      const writes = Math.min(...pair.map((run) => run.writes.filter((l) => l.t === 'done' && l.ok).length));
      const { action, variant } = pair[0];
      // Kills on an action whose own write comes last would all come too early.
      if (!pair.some((run) => { const n = ownWrite(run.writes, action.own); return n > 0 && n < writes; })) {
        for (const f of pair.flatMap((run) => run.found)) f.noKill = OWN_LAST;
      } else if (worthKilling(pair.flatMap((run) => run.found))) usable.push({ action, variant, writes, owes: owesOf(pair[0].found) });
    }
    let landed = 0;
    let saved = 0;
    let sent = 0;
    let tooQuiet = 0;
    const open = [];
    while (usable.length && saved < wanted && sent < wanted * MOST_SENT) {
      const plans = Array.from({ length: Math.min(BATCH, Math.ceil((wanted - saved) * 1.7)) }, () => {
        const { writes, ...one } = pick(usable);
        const gap = `done:${1 + Math.floor(next() * (writes - 1))}+${Math.floor(next() * 6)}`;
        return { ...one, gap, label: 'random', required: true, between: writes, server: pick([jobs, web]) };
      });
      const found = await this.batch(plans, { load });
      sent += plans.length;
      landed += plans.filter((run) => run.landed).length;
      saved += plans.filter((run) => run.landed && run.found.some((f) => f.saved)).length;
      tooQuiet += plans.filter((run) => run.tooQuiet).length;
      open.push(...plans.filter((run) => run.landed).map((run) => run.load));
      results.push(...found);
    }
    return {
      results, seed, wanted, sent, landed, saved, tooQuiet, open, spoiled, slowestMs: this.slowestMs, traffic: { sent: load.sent, refused: load.refused, idle: load.idle },
    };
  }
}
