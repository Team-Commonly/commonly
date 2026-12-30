/**
 * Does the shared-work simulation notice when Commonly's code is wrong? One bug
 * at a time (utils/sharedWorkPlants.js), the same seeds run with it and without
 * it. A plant is caught when the promise it breaks reports something that no run
 * without it has reported. It counts as proof for that promise only if no other
 * promise reports anything new: those are printed as "alone", and ci-report.js
 * checks that every promise has one. A plant whose code
 * isn't in this checkout is reported as not planted, and never as caught.
 *
 *   npx jest -c jest.shared-work-plants.config.js
 *   SHARED_WORK_PLANTS=ackDelivery,pollRace    only these
 *   SHARED_WORK_SHARD=1/4                      every fourth, from the first
 *   SHARED_WORK_FROM / _SEEDS / _STEPS         where to look, and how long
 *   SHARED_WORK_RESULTS=<file>                 results for ci-report.js
 */
process.env.PG_HOST = '';
process.env.JWT_SECRET = 'shared-work-simulation-secret';

jest.mock('../../services/agentWebSocketService', () => ({ pushEvent: jest.fn() }));
jest.mock('../../services/systemActionLineService', () => ({
  emitSystemActionLine: jest.fn().mockResolvedValue(undefined),
  emitAgentsWaitingLine: jest.fn().mockResolvedValue(undefined),
  emitRunRequestRefusedLine: jest.fn().mockResolvedValue(undefined),
}));

const { RULES, makePlan, simulate } = require('../../../packages/shared-work-sim/src');
const { setupMongoDb, closeMongoDb } = require('../utils/testUtils');
const {
  counted, createCommonly, fakeTheClock, hush, noteResult, shown, sortOut,
} = require('../utils/sharedWorkCommonlyAdapter');
const { PLANTS, UNPROVEN, absent } = require('../utils/sharedWorkPlants');

const first = Number(process.env.SHARED_WORK_FROM) || 1;
const count = Number(process.env.SHARED_WORK_SEEDS) || 20;
const steps = Number(process.env.SHARED_WORK_STEPS) || 100;
const all = process.env.SHARED_WORK_PLANTS ? process.env.SHARED_WORK_PLANTS.split(',') : Object.keys(PLANTS);
const [shard, shards] = (process.env.SHARED_WORK_SHARD || '1/1').split('/').map(Number);
const names = all.filter((_, n) => n % shards === shard - 1);
all.filter((name) => !PLANTS[name]).forEach((name) => { throw new Error(`no plant is called ${name}`); });

/** What the seeds run: random steps, or only a loop of agents that wake each other. */
const planOf = (seed, kind) => {
  if (kind === 'back') return makePlan({ seed, agents: 2, steps: 0, taskLoop: 'back' });
  if (kind === 'on') return makePlan({ seed, agents: 5, steps: 0, taskLoop: 'on' });
  if (kind === 'answers') return makePlan({ seed, agents: 2, steps: 0, talk: 'answers' });
  if (kind === 'burst') return makePlan({ seed, agents: 5, steps: 0, talk: 'burst' });
  return makePlan({ seed, agents: 2 + (seed % 4), steps, agentTasks: kind === 'agents' });
};

jest.setTimeout(1800000);

describe('a bug planted in shared work', () => {
  let commonly;
  let speak;
  const without = new Map(); // base, plan and seed -> what it reports
  const known = new Map(); // base and plan -> every kind of report from its runs so far
  // Two reports are the same when only their names, times and rounds differ.
  const kindOf = ({ rule, text }) => `${rule} ${text.replace(/TASK-\d+|\bperson\b|\ba\d\b|\b[0-9a-f]{24}\b|\d+/g, '_')}`;
  const say = (text) => process.stdout.write(`${text}\n`);

  beforeAll(async () => {
    noteResult({
      type: 'plants', names: all, rules: RULES, unproven: UNPROVEN, every: !process.env.SHARED_WORK_PLANTS,
    });
    await setupMongoDb();
    fakeTheClock();
    speak = hush();
    commonly = await createCommonly();
  });

  afterAll(async () => {
    commonly?.restore();
    speak?.();
    jest.useRealTimers();
    await closeMongoDb();
  });

  const run = async (seed, plan, name) => {
    global.sharedWorkPlant = name;
    try {
      return sortOut((await simulate(planOf(seed, plan), commonly.createAdapter)).broken).rest;
    } finally {
      global.sharedWorkPlant = null;
    }
  };

  /** The same seed without the plant; what it reports is known from then on. */
  const runBase = async (seed, plan, base) => {
    const key = `${base} ${plan}`;
    const one = `${key} ${seed}`;
    if (!without.has(one)) {
      const broken = await run(seed, plan, base);
      without.set(one, broken);
      known.set(key, new Set([...(known.get(key) || []), ...broken.map(kindOf)]));
      say(`  seed ${seed}, ${plan}, ${base || 'no plant'}: ${broken.length} broken ${JSON.stringify([...new Set(broken.map((each) => kindOf({ ...each, text: shown(each) })))])}\n${broken.map(counted).join('')}`);
    }
    return { broken: without.get(one), seen: known.get(key) };
  };

  const seeds = Array.from({ length: count }, (_, n) => first + n);
  const planted = names.filter((name) => !absent.includes(name));
  const waiting = names.filter((name) => absent.includes(name));
  const bugs = planted.filter((name) => !PLANTS[name].keeps);
  const standIns = planted.filter((name) => PLANTS[name].keeps);

  (waiting.length ? test : test.skip).each(waiting.length ? waiting : ['none'])("%s is not planted: the code isn't here yet", (name) => {
    const { says, rules } = PLANTS[name];
    say(`${name} (${says}): not planted, the code isn't here yet`);
    noteResult({
      type: 'absent', name, says, rules,
    });
  });

  (bugs.length ? test : test.skip).each(bugs.length ? bugs : ['none'])('%s is caught', async (name) => {
    const { says, rules, like = /./, plan = 'people', over = null } = PLANTS[name];
    let hit;
    const also = [];
    for (const seed of seeds) {
      const { seen } = await runBase(seed, plan, over);
      const fresh = (await run(seed, plan, name)).filter((one) => !seen.has(kindOf(one)));
      const one = fresh.find((each) => rules.includes(each.rule) && like.test(each.text));
      const others = fresh.filter((each) => (one ? each.rule !== one.rule : true));
      also.push(...others.map((each) => `seed ${seed} round ${each.step}, ${each.rule}: ${shown(each)}`));
      if (one && (!hit || !others.length)) hit = { seed, others: [...new Set(others.map((each) => each.rule))], ...one };
      if (hit && !hit.others.length) break;
    }
    const only = Boolean(hit) && !hit.others.length;
    say(`${name} (${says}): ${hit ? `caught${only ? ' alone' : `, with ${hit.others}`}, seed ${hit.seed} round ${hit.step}, ${hit.rule}: ${hit.text}` : 'NOT CAUGHT'}\n${hit ? counted(hit) : ''}${
      also.slice(0, 5).map((one) => `  other promises, ${one}\n`).join('')}`);
    noteResult({
      type: 'plant', name, says, rules, ok: Boolean(hit), alone: only, others: hit?.others, rule: hit?.rule, seed: hit?.seed, step: hit?.step,
    });
    expect(hit).toBeTruthy();
  });

  (standIns.length ? test : test.skip).each(standIns.length ? standIns : ['none'])('%s makes the reports go away', async (name) => {
    const { says, keeps: rules, plan } = PLANTS[name];
    const found = { before: 0, after: 0 };
    const seen = new Set();
    const left = [];
    // A loop is slow while it's broken, and then one seed is enough. With the stand-in
    // it is quick, and when the server's timer meets it depends on the seed.
    const runs = [plan].flat().flatMap((kind) => seeds.slice(0, kind === 'agents' ? 3 : 8)
      .map((seed, n) => [seed, kind, kind === 'agents' || !n]));
    for (const [seed, kind, both] of runs) {
      const of = (broken) => broken.filter((one) => rules.includes(one.rule));
      const before = both ? of((await runBase(seed, kind, null)).broken) : [];
      before.forEach((one) => seen.add(one.rule));
      found.before += before.length;
      const after = of((await runBase(seed, kind, name)).broken);
      found.after += after.length;
      left.push(...after.map((one) => `seed ${seed}, ${kind}, round ${one.step}, ${one.rule}: ${shown(one)}\n${counted(one)}`));
    }
    // Each of them has to be broken without it, or its going away shows nothing.
    const unseen = rules.filter((rule) => !seen.has(rule));
    say(`${name} (${says}): ${rules} ${found.before} reports without it, ${found.after} with it\n${left.slice(0, 5).map((one) => `  ${one}\n`).join('')}`);
    noteResult({
      type: 'standIn', name, says, rules, ok: !unseen.length && !left.length, ...found,
    });
    expect(unseen).toEqual([]);
    expect(left).toEqual([]);
  });
});
