/* eslint-disable import/no-unresolved, import/extensions -- TypeScript modules expose CJS exports. */
/**
 * What people wrote in a pod since one user's own last post, on real
 * PostgreSQL and the migrated schema.
 */
const { runPgMigrations } = require('../../config/run-pg-migrations');
const { createRealPgSchema } = require('../utils/realPgSchema');

const mockDbPg = {};
jest.mock('../../config/db-pg', () => mockDbPg);

const real = process.env.INTEGRATION_TEST === 'true' ? describe : describe.skip;
const POD = 'aaaaaaaaaaaaaaaaaaaaaa61';
const OTHER_POD = 'aaaaaaaaaaaaaaaaaaaaaa62';
const ANA = 'bbbbbbbbbbbbbbbbbbbbbb61';
const BOT = 'cccccccccccccccccccccc61';
const OTHER_BOT = 'cccccccccccccccccccccc62';
const at = (minute) => new Date(Date.parse('2026-12-01T00:00:00Z') + minute * 60000);

real('listFromPeopleSinceOwnPost on real PostgreSQL', () => {
  let database;
  let pool;
  let read;
  const insert = (podId, userId, content, minute, type = 'text') => pool.query(
    'INSERT INTO messages (pod_id, user_id, content, message_type, created_at) VALUES ($1, $2, $3, $4, $5)',
    [podId, userId, content, type, at(minute)],
  );

  beforeEach(async () => {
    database = await createRealPgSchema();
    pool = database.pool;
    mockDbPg.pool = pool;
    await runPgMigrations(pool);
    await pool.query(
      "INSERT INTO users (_id, username, is_bot) VALUES ($1, 'ana', false), ($2, 'reporter', true), ($3, 'helper', true)",
      [ANA, BOT, OTHER_BOT],
    );
    await pool.query(
      "INSERT INTO pods (id, name, type, created_by) VALUES ($1, 'One', 'team', $3), ($2, 'Two', 'team', $3)",
      [POD, OTHER_POD, ANA],
    );
    jest.isolateModules(() => {
      // eslint-disable-next-line global-require -- loaded after the pool holder is filled
      read = require('../../repositories/messageRepository').listFromPeopleSinceOwnPost;
    });
  });
  afterEach(async () => {
    if (database) await database.close();
  });

  it('reads from its last post in this pod, people only, newest ones oldest first', async () => {
    await insert(POD, ANA, 'covered', 1);
    await insert(POD, BOT, 'my summary', 5);
    await insert(POD, BOT, 'joined', 6, 'system');
    await insert(POD, OTHER_BOT, 'agent chatter', 7);
    await insert(POD, ANA, '', 8);
    await insert(POD, ANA, 'one', 9);
    await insert(POD, ANA, 'two', 10);
    await insert(POD, ANA, 'three', 11);
    await insert(OTHER_POD, ANA, 'elsewhere', 12);
    await insert(OTHER_POD, BOT, 'my post elsewhere', 13);

    const found = await read(POD, BOT, 2);
    expect(found.since).toEqual(at(5));
    expect(found.total).toBe(3);
    expect(found.messages.map(({ content }) => content)).toEqual(['two', 'three']);
    expect(found.messages[0]).toMatchObject({ is_bot: false, userId: { _id: ANA, username: 'ana' } });
  });

  it('gives everything people wrote when the agent never posted here', async () => {
    await insert(POD, ANA, 'one', 1);
    await expect(read(POD, BOT, 50)).resolves.toMatchObject({ since: null, total: 1 });
  });

  it('still says when it last posted when nobody wrote since, and tells times in one millisecond apart', async () => {
    const insertAt = (userId, content, time) => pool.query(
      'INSERT INTO messages (pod_id, user_id, content, message_type, created_at) VALUES ($1, $2, $3, $4, $5)',
      [POD, userId, content, 'text', time],
    );
    await insertAt(ANA, 'covered', '2026-12-01 00:05:00.123400+00');
    await insertAt(BOT, 'my summary', '2026-12-01 00:05:00.123500+00');
    const quiet = await read(POD, BOT, 50);
    expect(quiet).toMatchObject({ total: 0, messages: [] });
    expect(quiet.since).toBeInstanceOf(Date);
    await insertAt(ANA, 'new', '2026-12-01 00:05:00.123600+00');
    const found = await read(POD, BOT, 50);
    expect(found.total).toBe(1);
    expect(found.messages.map(({ content }) => content)).toEqual(['new']);
  });

  it('has no start and no messages in a pod where nobody has written', async () => {
    await expect(read(POD, BOT, 50)).resolves.toEqual({ since: null, total: 0, messages: [] });
  });
});
