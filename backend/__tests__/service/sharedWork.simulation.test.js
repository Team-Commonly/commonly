/**
 * F835: a seeded simulation that tries to break shared work.
 *
 * packages/shared-work-sim is the world (agents of different owners, a clock, a
 * bad network) and the rules, and knows nothing about this code. The adapter
 * joins it to the real routes and services. The rules are in words in
 * packages/shared-work-sim/RULES.md. Not part of the normal suite:
 *   npx jest -c jest.shared-work-sim.config.js
 *
 * A failure prints its seed. To look into one: SHARED_WORK_SEED=<n>.
 * SHARED_WORK_FROM and SHARED_WORK_SEEDS choose a batch, SHARED_WORK_RESTARTS=1
 * lets servers die, =half does so only in the second ten of every twenty seeds, and
 * SHARED_WORK_OUT=<folder> keeps every run's history and plan. SHARED_WORK_PLAN=<such a file> runs that plan instead, and with
 * SHARED_WORK_SHRINK='<rule and words of its report, a regular expression>' cuts it
 * down for SHARED_WORK_MINUTES to a short plan that still gives such a report.
 * SHARED_WORK_RESULTS=<file> collects results for ci-report.js. A broken rule is then
 * a result and no failure; a run in which hardly anything worked still fails.
 * SHARED_WORK_PEOPLE_ONLY=1 leaves out the tasks that agents make for each other.
 */
const fs = require('fs');
const path = require('path');

process.env.PG_HOST = '';
process.env.JWT_SECRET = 'shared-work-simulation-secret';

jest.mock('../../services/agentWebSocketService', () => ({ pushEvent: jest.fn() }));
jest.mock('../../services/systemActionLineService', () => ({
  emitSystemActionLine: jest.fn().mockResolvedValue(undefined),
  emitAgentsWaitingLine: jest.fn().mockResolvedValue(undefined),
  emitRunRequestRefusedLine: jest.fn().mockResolvedValue(undefined),
}));

const { makePlan, shrink, simulate } = require('../../../packages/shared-work-sim/src');
const { setupMongoDb, closeMongoDb } = require('../utils/testUtils');
const {
  COUNTED_APART, counted, createCommonly, fakeTheClock, hush, noteResult, shown, sortOut,
} = require('../utils/sharedWorkCommonlyAdapter');

const only = Number(process.env.SHARED_WORK_SEED) || null;
const from = Number(process.env.SHARED_WORK_FROM) || 1;
const count = Number(process.env.SHARED_WORK_SEEDS) || 20;
const steps = Number(process.env.SHARED_WORK_STEPS) || 200;
const restartsIn = (seed) => ({ 1: true, half: (seed - 1) % 20 >= 10 }[process.env.SHARED_WORK_RESTARTS] || false);
const agentTasks = process.env.SHARED_WORK_PEOPLE_ONLY !== '1';
const out = process.env.SHARED_WORK_OUT;

// The first run also compiles the whole backend, which can take minutes on a busy machine.
jest.setTimeout(1200000);

const seeds = only ? [only] : Array.from({ length: count }, (_, n) => from + n);

describe('shared work under faults', () => {
  let commonly;
  let speak;
  const said = [];

  beforeAll(async () => {
    noteResult({
      type: 'runs', count: process.env.SHARED_WORK_PLAN ? 0 : seeds.length + 2 + (agentTasks ? 2 : 0), apart: Object.keys(COUNTED_APART),
    });
    await setupMongoDb();
    fakeTheClock();
    speak = hush((line) => said.push(line));
    commonly = await createCommonly();
  });

  afterAll(async () => {
    process.stdout.write(`Counted apart, and no failure:\n${
      Object.entries(COUNTED_APART).map(([kind, says]) => `  ${kind}: ${says}\n`).join('')}`);
    commonly?.restore();
    speak?.();
    jest.useRealTimers();
    await closeMongoDb();
  });

  /** How many calls of each kind a restart cut off. */
  const cut = (history) => {
    const each = {};
    history.filter((call) => call.answer.unknown).forEach(({ op }) => { each[op] = (each[op] || 0) + 1; });
    return Object.keys(each).length ? `  cut off by a restart: ${JSON.stringify(each)}\n` : '';
  };

  const run = async (plan) => {
    const began = performance.now();
    const { broken, history } = await simulate(plan, commonly.createAdapter);
    const { rest, apart } = sortOut(broken);
    const seconds = ((performance.now() - began) / 1000).toFixed(1);
    process.stdout.write(`seed ${plan.seed}: ${plan.agents} agents, ${plan.steps.length} rounds${plan.restarts ? ' with server restarts' : ''}, `
      + `${history.length} calls, ${seconds}s, ${rest.length} broken; counted apart: ${apart}\n${cut(history)}`
      + `${broken.map((one) => `  ${one.kind in COUNTED_APART ? '(counted apart) ' : ''}${one.rule} round ${one.step}: ${shown(one)}\n${counted(one)}`).join('')}`);
    const worked = history.filter((call) => ['claim', 'complete', 'poll'].includes(call.op) && call.answer.ok).length;
    noteResult({
      type: 'run',
      seed: plan.seed,
      loop: plan.taskLoop || plan.talk || null,
      restarts: Boolean(plan.restarts),
      calls: history.length,
      ok: worked > 20,
      broken: broken.map((one) => ({
        rule: one.rule, step: one.step, text: shown(one), kind: one.kind, apart: one.kind in COUNTED_APART,
      })),
    });
    if (out) {
      const name = `seed-${plan.seed}-${plan.taskLoop || plan.talk ? `loop-${plan.taskLoop || plan.talk}-` : ''}${plan.steps.length}${plan.restarts ? '-restarts' : ''}`;
      fs.writeFileSync(path.join(out, `${name}.json`), JSON.stringify({ plan, broken, history }));
      fs.writeFileSync(path.join(out, `${name}.said.txt`), said.splice(0).join('\n'));
    }
    if (process.env.SHARED_WORK_RESULTS) {
      expect(worked).toBeGreaterThan(20);
      return [];
    }
    return rest.map((one) => `${one.rule} round ${one.step}: ${shown(one)}`);
  };

  // A plan from a file runs alone.
  const random = process.env.SHARED_WORK_PLAN ? test.skip : test;
  random.each(seeds)('seed %i', async (seed) => {
    const plan = makePlan({
      seed, agents: 2 + (seed % 4), steps, restarts: restartsIn(seed), agentTasks,
    });
    expect(await run(plan)).toEqual([]);
  });

  // Every agent that is woken for a new task makes one for whoever made it, or for the next agent.
  (agentTasks ? random : test.skip).each([['back', 2], ['on', 4]])('agents that keep making tasks for each other: %s, %i agents', async (taskLoop, agents) => {
    expect(await run(makePlan({ seed: seeds[0], agents, steps: 0, taskLoop }))).toEqual([]);
  });

  // Every agent answers every message, or a few write far too often.
  random.each([['answers', 2], ['burst', 5]])('agents that keep writing to each other: %s, %i agents', async (talk, agents) => {
    expect(await run(makePlan({ seed: seeds[0], agents, steps: 0, talk }))).toEqual([]);
  });

  (process.env.SHARED_WORK_PLAN ? test : test.skip)('a plan from a file', async () => {
    const file = process.env.SHARED_WORK_PLAN;
    let { plan } = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (process.env.SHARED_WORK_SHRINK) {
      const wanted = new RegExp(process.env.SHARED_WORK_SHRINK);
      const until = performance.now() + (Number(process.env.SHARED_WORK_MINUTES) || 4) * 60000;
      let tries = 0;
      plan = await shrink(plan, async (next) => {
        if (performance.now() > until) return false;
        tries += 1;
        const { broken } = await simulate(next, commonly.createAdapter);
        return broken.some(({ rule, kind, text }) => wanted.test(`${rule} ${kind || ''} ${text}`));
      });
      fs.writeFileSync(`${file.replace(/\.json$/, '')}.short.json`, JSON.stringify({ plan }));
      process.stdout.write(`${tries} tries: ${plan.steps.length} rounds, ${plan.steps.reduce((n, step) => n + step.acts.length, 0)} acts\n`);
    }
    expect(await run(plan)).toEqual([]);
  }, 600000);
});
