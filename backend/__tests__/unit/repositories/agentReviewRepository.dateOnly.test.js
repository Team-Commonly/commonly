/**
 * F788: a review date reads back as the same calendar day in any server zone.
 *
 * node-pg reads a DATE as a Date at the server's local midnight, and pg-mem as
 * one at UTC midnight. Where a zone springs forward at midnight there is no
 * local midnight: Asia/Beirut skips 2027-03-28 00:00, so node-pg's Date for
 * that day sits at 01:00 local (22:00Z on 03-27).
 *
 * Each zone runs in its own node process with TZ set. Inside jest, setting
 * process.env.TZ changes only the sandbox's copy of the environment, so the
 * clock never sees it. The child swaps config/db-pg for a fake pool that
 * returns the Date each engine would, then reads it through getReview.
 */
const path = require('path');
const { execFileSync } = require('child_process');

jest.setTimeout(60_000);

const BACKEND = path.join(__dirname, '../../..');
const REPO = path.join(BACKEND, 'repositories/agentReviewRepository.ts');
const DB_PG = require.resolve(path.join(BACKEND, 'config/db-pg'));

// Cases are [label, expression for the stored value]; the child prints each
// one's local hour (null for a non-Date) and the day getReview reads back.
const CHILD = `
const cases = JSON.parse(process.argv[1]);
let next = null;
require.cache[${JSON.stringify(DB_PG)}] = {
  id: ${JSON.stringify(DB_PG)}, filename: ${JSON.stringify(DB_PG)}, loaded: true,
  exports: { pool: { query: async () => ({ rows: [{ agent_user_id: 'agent-1', review_by: next, set_by: 'owner-1', set_at: null, updated_at: null, revision: 0 }], rowCount: 1 }) } },
};
const repo = require(${JSON.stringify(REPO)});
(async () => {
  const out = {};
  for (const [label, expr] of cases) {
    next = eval(expr);
    out[label] = { hour: next instanceof Date ? next.getHours() : null, day: (await repo.getReview('agent-1')).reviewBy };
  }
  process.stdout.write(JSON.stringify(out));
})().catch((error) => { console.error(error); process.exit(1); });
`;

const inZone = (tz, cases) => JSON.parse(execFileSync(process.execPath, ['-r', 'ts-node/register/transpile-only', '-e', CHILD, JSON.stringify(cases)], {
  cwd: BACKEND,
  env: { ...process.env, TZ: tz, TS_NODE_TRANSPILE_ONLY: 'true' },
  encoding: 'utf8',
  // A hung child fails this case fast, inside jest's own timeout.
  timeout: 30_000,
}));

describe('agentReviewRepository: a DATE keeps its day in every server zone', () => {
  it('in Asia/Beirut, node-pg\'s Date for the day with no midnight (2027-03-28) reads as that day', () => {
    const out = inZone('Asia/Beirut', [
      ['gap', 'new Date(2027, 2, 28)'],
      ['dayBefore', 'new Date(2027, 2, 27)'],
    ]);
    // The zone really skips that midnight; otherwise this test proves nothing.
    expect(out.gap.hour).toBe(1);
    expect(out.gap.day).toBe('2027-03-28');
    // Control: the day before has a real local midnight.
    expect(out.dayBefore).toEqual({ hour: 0, day: '2027-03-27' });
  });

  it('pg-mem\'s UTC-midnight Date keeps its day west and east of UTC', () => {
    expect(inZone('America/Los_Angeles', [['utc', 'new Date(Date.UTC(2027, 2, 28))']]).utc.day).toBe('2027-03-28');
    expect(inZone('Pacific/Auckland', [['utc', 'new Date(Date.UTC(2027, 2, 28))']]).utc.day).toBe('2027-03-28');
  });

  it('node-pg\'s local-midnight Date keeps its day east and west of UTC, and text and null pass through', () => {
    expect(inZone('Pacific/Auckland', [['local', 'new Date(2027, 0, 1)']]).local.day).toBe('2027-01-01');
    const west = inZone('America/Los_Angeles', [
      ['local', 'new Date(2027, 11, 31)'],
      ['text', '"2027-03-28"'],
      ['none', 'null'],
    ]);
    expect(west.local.day).toBe('2027-12-31');
    expect(west.text.day).toBe('2027-03-28');
    expect(west.none.day).toBeNull();
  });
});
