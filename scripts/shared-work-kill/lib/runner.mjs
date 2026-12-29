// Runs cases: first without a kill, then once per gap. The kills go one at a
// time; the waiting for what's owed is shared by a whole batch, with both servers up.
import { ack, makeWorld, poll, record, settle } from './world.mjs';
import { call, newId, sleep } from './api.mjs';
import { gapsOf, toldAndOnce, worthKilling } from './judge.mjs';

const BATCH = 24;
const TRIES = 2;

async function inPool(items, size, work) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => {
    while (next < items.length) { const i = next; next += 1; results[i] = await work(items[i], i); }
  }));
  return results;
}

export class Runner {
  constructor({ stack, waitMs, say }) {
    Object.assign(this, { stack, waitMs, say });
    this.kills = 0;
  }

  get up() { return this.stack.web.alive ? this.stack.web.base : this.stack.jobs.base; }

  /** The slow part of a case, made ahead for a whole batch: people, agents and their space. */
  async prepare(plan) {
    return { ...plan, world: await makeWorld(this.up, { seasoned: plan.variant === 'agents that finished a turn' }) };
  }

  /**
   * Brings a case to the moment before its action. It's done right before the
   * action, not ahead: a batch takes minutes, and by then the server may have
   * sent a reminder or taken a delivery back.
   */
  async ready(run) {
    run.context = await run.action.setup(this.up, run.world) || {};
    if (!run.action.keepsEvents) await settle(this.up, run.world);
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
    run.sentAt = Date.now();
    const answering = call(server.base, request.method, request.path, {
      ...request.who, body: request.body, killId: id, killAt: run.gap || undefined,
    });
    if (run.gap) await Promise.race([server.child.exited, answering]);
    run.answer = await answering;
    if (run.answer.ok) run.action.onAnswer?.(run.world, run.context, run.answer);
    if (run.gap) {
      // The kill may be in work that goes on after the answer.
      if (server.alive) await Promise.race([server.child.exited, server.quiet(id)]);
      run.writes = server.linesOf(id);
      run.landed = run.writes.some((l) => l.t === 'kill') && await server.died(3000);
      if (!server.alive) { this.kills += 1; await server.start(); }
    } else {
      run.writes = await server.quiet(id);
      run.landed = false;
    }
    if (!run.gap && !run.answer.ok && !run.action.mayRefuse) {
      throw new Error(`"${run.action.name}" answered ${run.answer.status} without a kill: ${JSON.stringify(run.answer.json)?.slice(0, 300)}`);
    }
  }

  /** Every agent of every run polls, on both servers in turn, until the time is up. */
  async observe(runs) {
    const until = Date.now() + this.waitMs;
    const bases = this.stack.servers.map((s) => s.base);
    await Promise.all(runs.flatMap((run) => run.world.agents.map(async (who) => {
      await sleep(Math.random() * 2500);
      for (let turn = 0; Date.now() < until; turn += 1) {
        const page = await poll(bases[turn % 2], who);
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

  async judge(run) {
    const found = [];
    const owed = await run.action.after(this.up, run.world, run.context, run);
    const killed = Boolean(run.gap);
    const add = (rule, thing, result) => found.push({
      rule, part: thing, action: run.action.name, variant: run.variant, gap: run.gap, required: run.required,
      server: run.server.name, landed: run.landed, saved: Boolean(owed), writes: run.gap ? undefined : run.writes.filter((l) => l.t === 'done').map((l) => l.key),
      ...(run.action.request ? {} : { nothingToCut: true }),
      ...result,
    });
    if (!owed) {
      // Nothing was saved, so nothing is owed. Without a kill that is a fault of the case.
      if (!killed) throw new Error(`"${run.action.name}" saved nothing without a kill`);
      for (const [rule, thing] of run.owes) add(rule, thing, { verdict: 'kept' });
      return found;
    }
    for (const item of owed) {
      if (item.type === 'state') { add(item.rule, item.thing, { verdict: item.verdict, missing: item.missing }); continue; }
      const { told, once } = toldAndOnce(item.to.events, item.matches, { killed });
      add(item.rule, item.thing, told);
      add('told once', item.thing, once);
    }
    return found;
  }

  async batch(plans) {
    const results = [];
    for (let i = 0; i < plans.length; i += BATCH) {
      const runs = await inPool(plans.slice(i, i + BATCH), 6, (plan) => this.prepare(plan));
      for (const run of runs) { await this.ready(run); await this.act(run); }
      this.say(`${runs.length} runs done, ${runs.filter((r) => r.landed).length} kills landed; waiting ${this.waitMs / 1000} s`);
      const counted = runs.filter((run) => !run.gap || run.landed);
      await this.observe(counted);
      for (const run of runs) {
        run.found = counted.includes(run) ? await this.judge(run)
          : run.owes.map(([rule, part]) => ({
            rule, part, action: run.action.name, variant: run.variant, gap: run.gap, required: run.required, landed: false, verdict: null,
          }));
        results.push(...run.found);
        delete run.world;
      }
      plans.splice(i, runs.length, ...runs);
    }
    return results;
  }

  async gaps(actions, { repeats }) {
    const cases = actions.flatMap((action) => (action.variants || ['new agents']).map((variant) => ({ action, variant, gap: null })));
    const { jobs, web } = this.stack;
    // Two runs without a kill, one on each server: they show the writes and must show what's owed.
    const controls = cases.flatMap((c) => [{ ...c, server: jobs }, { ...c, server: web }]);
    const results = await this.batch(controls);
    let plans = [];
    cases.forEach((c, i) => {
      const [one, two] = [controls[2 * i], controls[2 * i + 1]];
      const owes = [...new Map(one.found.map((f) => [`${f.rule}/${f.part}`, [f.rule, f.part]])).values()];
      const gaps = worthKilling([...one.found, ...two.found]) ? gapsOf(one.writes, two.writes) : [];
      for (const gap of gaps) {
        for (let n = 0; n < repeats; n += 1) plans.push({ ...c, gap: gap.at, required: gap.required, owes, server: n % 2 ? web : jobs });
      }
    });
    this.say(`${cases.length} cases, ${plans.length} kills planned`);
    for (let attempt = 0; attempt <= TRIES && plans.length; attempt += 1) {
      const found = await this.batch(plans);
      const missed = plans.filter((run) => !run.landed);
      // Only the last try of a kill that never lands is reported.
      results.push(...(attempt === TRIES ? found : found.filter((f) => f.landed)));
      plans = attempt === TRIES ? [] : missed.map(({ action, variant, gap, required, owes, server }) => ({ action, variant, gap, required, owes, server }));
    }
    return results;
  }
}
