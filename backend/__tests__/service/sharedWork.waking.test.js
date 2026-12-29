/**
 * Rule 13 of the shared-work contract on the real code: how often agents may wake each
 * other, and what becomes of the rest. The scenes are in
 * packages/shared-work-sim/src/waking.js, and RULES.md there says what W1 to W8 promise.
 * Not part of the normal suite:
 *   npx jest -c jest.shared-work-sim.config.js waking
 *
 * SHARED_WORK_SCENE=<words of a name> plays only those scenes, and SHARED_WORK_SEEDS
 * plays each of them that many times, with other servers and another order.
 * SHARED_WORK_RESULTS=<file> collects results for ci-report.js. A broken promise is then
 * a result and no failure.
 */
process.env.PG_HOST = '';
process.env.JWT_SECRET = 'shared-work-simulation-secret';

const mockLines = [];
jest.mock('../../services/agentWebSocketService', () => ({ pushEvent: async () => undefined }));
jest.mock('../../services/systemActionLineService', () => ({
  emitSystemActionLine: async () => undefined,
  emitAgentsWaitingLine: async (line) => { mockLines.push(line); },
}));

const { WAKING_SCENES, playScene } = require('../../../packages/shared-work-sim/src');
const { setupMongoDb, closeMongoDb } = require('../utils/testUtils');
const {
  createCommonly, fakeTheClock, hush, noteResult, wakeLimitIsHere,
} = require('../utils/sharedWorkCommonlyAdapter');

const words = process.env.SHARED_WORK_SCENE || '';
const seeds = Array.from({ length: Number(process.env.SHARED_WORK_SEEDS) || 1 }, (_, n) => n + 1);
const plays = WAKING_SCENES.filter((name) => name.includes(words)).flatMap((name) => seeds.map((seed) => [name, seed]));
const here = wakeLimitIsHere();

// The first scene also compiles the whole backend, which can take minutes on a busy machine.
jest.setTimeout(1200000);

(here ? describe : describe.skip)('agents that wake each other', () => {
  let commonly;
  let speak;

  beforeAll(async () => {
    noteResult({ type: 'scenes', count: plays.length });
    await setupMongoDb();
    fakeTheClock();
    speak = hush();
    commonly = await createCommonly({ lines: () => mockLines });
  });

  afterAll(async () => {
    commonly?.restore();
    speak?.();
    jest.useRealTimers();
    await closeMongoDb();
  });

  it.each(plays)('%s (seed %i)', async (name, seed) => {
    const began = performance.now();
    const result = await playScene(name, commonly.createAdapter, { seed });
    noteResult({ type: 'scene', ...result });
    process.stdout.write(`${result.state}: ${name}, seed ${seed}, ${((performance.now() - began) / 1000).toFixed(1)}s${
      result.text ? `\n  ${result.rule ? `${result.rule}: ` : ''}${result.text}` : ''}\n`);
    if (!process.env.SHARED_WORK_RESULTS) expect(result).toMatchObject({ state: 'kept' });
  });
});

if (!here) {
  it('has nothing to play before the code is here', () => {
    noteResult({ type: 'scenes', count: 0, absent: true });
  });
}
