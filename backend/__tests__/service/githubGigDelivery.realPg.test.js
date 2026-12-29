/* eslint-disable import/no-unresolved, import/extensions -- TypeScript modules expose CJS exports. */
/**
 * ADR-034 step 2 for GithubGigDelivery on real PostgreSQL: migration 0045, its
 * two unique indexes and tombstone columns, and a dual claim, duplicate,
 * release and re-claim through the real pgTableAdapter SQL. A release leaves a
 * tombstone whose NULL keys let the redelivery's row take the same keys at
 * once; when the tombstone write fails, the redelivery's copy meets the old
 * row's key (23505) and repair finishes both, with verify clean after.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const mockDb = { pool: null };
jest.mock('../../config/db-pg', () => ({
  pool: {
    query: (...args) => mockDb.pool.query(...args),
    connect: (...args) => mockDb.pool.connect(...args),
  },
}));

const { runPgMigrations } = require('../../config/run-pg-migrations');
const { createRealPgSchema } = require('../utils/realPgSchema');
const { setupMongoDb, closeMongoDb } = require('../utils/testUtils');
const GithubGigDelivery = require('../../models/GithubGigDelivery');
const Pod = require('../../models/Pod');
const AgentIdentityService = require('../../services/agentIdentityService');
const { handleGithubGig } = require('../../services/githubGigService');
const PGMessage = require('../../models/pg/Message');
const {
  githubGigDeliveryStore, claimGithubGigDelivery, releaseGithubGigDelivery,
} = require('../../repositories/githubGigDeliveryRepository');

const real = process.env.INTEGRATION_TEST === 'true' ? describe : describe.skip;
const MIGRATION = fs.readFileSync(
  path.join(__dirname, '../../config/migrations/0045_github_gig_deliveries.sql'), 'utf8',
);
const ENV = 'STORE_MODE_GITHUB_GIG_DELIVERY';
// The row shapes the rows() read returns: a live copy, and a tombstone at the delete's version.
const liveRow = (id, deliveryId, bodyHash) => ({
  id, delivery_id: deliveryId, body_hash: bodyHash, pg_version: 1, pg_deleted: false, stamped: false,
});
const tombstoneRow = (id) => ({
  id, delivery_id: null, body_hash: null, pg_version: 2, pg_deleted: true, stamped: true,
});
let counter = 0;
// Obviously fake delivery ids and bodies: no real GitHub delivery.
const fakeDelivery = () => {
  counter += 1;
  return `00000000-0000-4000-8000-${String(counter).padStart(12, '0')}`;
};
const fakeHash = () => crypto.createHash('sha256').update(`body-${fakeDelivery()}`).digest('hex');

real('GithubGigDelivery on real PostgreSQL (ADR-034 step 2)', () => {
  let database;

  beforeAll(async () => {
    await setupMongoDb();
    await GithubGigDelivery.init();
  });
  afterAll(closeMongoDb);
  beforeEach(async () => {
    database = await createRealPgSchema();
    mockDb.pool = database.pool;
    await database.pool.query(MIGRATION);
    await GithubGigDelivery.deleteMany({});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    // Clears the store's 5-second flag cache on an empty collection.
    process.env[ENV] = 'dual';
    await githubGigDeliveryStore().repair();
    delete process.env[ENV];
  });
  afterEach(async () => {
    delete process.env[ENV];
    jest.restoreAllMocks();
    if (database) await database.close();
  });

  const rows = async () => (await database.pool.query(
    `SELECT id, delivery_id, body_hash, pg_version, pg_deleted, deleted_at IS NOT NULL AS stamped
       FROM github_gig_deliveries ORDER BY pg_deleted DESC, id`,
  )).rows;

  it('0045 reruns as a no-op; delivery_id unique, body_hash unique where set, tombstones hold no key', async () => {
    await database.pool.query(MIGRATION);
    const { rows: indexes } = await database.pool.query(
      `SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = current_schema()
        AND tablename = 'github_gig_deliveries' ORDER BY indexname`,
    );
    expect(indexes.map((r) => r.indexname)).toEqual([
      'github_gig_deliveries_body_hash', 'github_gig_deliveries_deleted', 'github_gig_deliveries_delivery_id',
      'github_gig_deliveries_pkey',
    ]);
    expect(indexes[0].indexdef).toMatch(/UNIQUE INDEX .* WHERE \(body_hash IS NOT NULL\)/);
    expect(indexes[1].indexdef).toMatch(/INDEX .* \(deleted_at\) WHERE pg_deleted/);
    expect(indexes[2].indexdef).toMatch(/UNIQUE INDEX .* \(delivery_id\)$/);
    const insert = (id, deliveryId, bodyHash) => database.pool.query(
      'INSERT INTO github_gig_deliveries (id, delivery_id, body_hash, pg_version) VALUES ($1, $2, $3, 1)',
      [id, deliveryId, bodyHash],
    );
    const hash = fakeHash();
    const same = fakeDelivery();
    await insert('a', same, hash);
    await expect(insert('b', same, fakeHash())).rejects.toMatchObject({ code: '23505' });
    await expect(insert('c', fakeDelivery(), hash)).rejects.toMatchObject({ code: '23505' });
    // Receipts from before body hashing: any number may have no hash.
    await insert('d', fakeDelivery(), null);
    await insert('e', fakeDelivery(), null);
    // A live row needs its delivery id; a tombstone has none, and any number of them coexist.
    await expect(insert('f', null, null)).rejects.toMatchObject({ code: '23514' });
    await database.pool.query(
      `INSERT INTO github_gig_deliveries (id, pg_version, pg_deleted, deleted_at)
        VALUES ($1, 2, true, now()), ($2, 2, true, now())`,
      ['g', 'h'],
    );
  });

  it.each(['dual', 'pg-read'])('%s: racing claims win once; release, re-claim; verify agrees', async (mode) => {
    process.env[ENV] = mode;
    const deliveryId = fakeDelivery();
    const bodyHash = fakeHash();
    const claims = await Promise.all(Array.from({ length: 6 }, () => claimGithubGigDelivery(deliveryId, bodyHash)));
    expect(claims.filter(Boolean)).toHaveLength(1);
    expect(await claimGithubGigDelivery(fakeDelivery(), bodyHash)).toBe(false);
    const won = await GithubGigDelivery.findOne({ deliveryId }).lean();

    const other = fakeDelivery();
    const otherHash = fakeHash();
    expect(await claimGithubGigDelivery(other, otherHash)).toBe(true);
    const released = await GithubGigDelivery.findOne({ deliveryId: other }).lean();
    await releaseGithubGigDelivery(other);
    expect(await claimGithubGigDelivery(other, otherHash)).toBe(true);
    const reclaimed = await GithubGigDelivery.findOne({ deliveryId: other }).lean();
    expect(String(reclaimed._id)).not.toBe(String(released._id));
    expect(reclaimed.pgPending).toBeUndefined();

    const live = [liveRow(String(won._id), deliveryId, bodyHash), liveRow(String(reclaimed._id), other, otherHash)]
      .sort((a, b) => (a.id < b.id ? -1 : 1));
    expect(await rows()).toEqual([tombstoneRow(String(released._id)), ...live]);
    const verified = await githubGigDeliveryStore().verify();
    expect(verified).toMatchObject({
      mongo: 2, pg: 2, missing: 0, differs: 0, extra: 0, tombstones: 1,
    });
    expect(verified.checksumPg).toBe(verified.checksumMongo);
  });

  it('dual: tombstone write fails, redelivery claims (its copy meets 23505), repair; verify clean', async () => {
    process.env[ENV] = 'dual';
    const deliveryId = fakeDelivery();
    const bodyHash = fakeHash();
    await claimGithubGigDelivery(deliveryId, bodyHash);
    const first = await GithubGigDelivery.findOne({ deliveryId }).lean();
    const query = database.pool.query.bind(database.pool);
    let failedOnce = false;
    jest.spyOn(database.pool, 'query').mockImplementation((sql, params) => {
      if (!failedOnce && /pg_deleted, deleted_at\)\s+VALUES/.test(sql)) {
        failedOnce = true;
        return Promise.reject(new Error('tombstone write failed'));
      }
      return query(sql, params);
    });
    await releaseGithubGigDelivery(deliveryId);
    expect(failedOnce).toBe(true);

    expect(await claimGithubGigDelivery(deliveryId, bodyHash)).toBe(true);
    const second = await GithubGigDelivery.findOne({ deliveryId }).lean();
    expect(second.pgPending).toBe(1);
    expect(await rows()).toEqual([liveRow(String(first._id), deliveryId, bodyHash)]);

    expect(await githubGigDeliveryStore().repair()).toMatchObject({ deleted: 1, copied: 1, failed: 0 });
    expect(await rows()).toEqual([
      tombstoneRow(String(first._id)), liveRow(String(second._id), deliveryId, bodyHash),
    ]);
    expect(await githubGigDeliveryStore().verify()).toMatchObject({
      mongo: 1, pg: 1, missing: 0, differs: 0, extra: 0, tombstones: 1,
    });
  });

  it('one card per event in the pod, whether its runs overlap or come later', async () => {
    await runPgMigrations(database.pool);
    const bot = await AgentIdentityService.getOrCreateAgentUser('commonly-bot');
    await AgentIdentityService.syncUserToPostgreSQL(bot);
    const pod = await Pod.create({ name: 'Merges', type: 'team', createdBy: bot._id, members: [bot._id] });
    const podId = String(pod._id);
    await database.pool.query(
      "INSERT INTO pods (id, name, type, created_by) VALUES ($1, 'Merges', 'team', $2)", [podId, String(bot._id)],
    );
    const run = (deliveryId) => handleGithubGig({
      eventType: 'issues',
      payload: { action: 'opened' },
      podId,
      location: { installationId: '123', owner: 'example-org', repo: 'example-repo', number: '7' },
      deliveryId,
      receivedAt: new Date(),
    });
    const cards = async () => (await database.pool.query(
      "SELECT payload->>'deliveryId' AS delivery FROM messages WHERE pod_id = $1 AND message_type = 'card' ORDER BY id", [podId],
    )).rows.map(({ delivery }) => delivery);

    const first = fakeDelivery();
    await Promise.all([run(first), run(first), run(first), run(first)]);
    await run(first);
    expect(await cards()).toEqual([first]);
    const other = fakeDelivery();
    await run(other);
    expect(await cards()).toEqual([first, other]);
  });

  it('a run waits for one that is posting the same card, and then posts none', async () => {
    await runPgMigrations(database.pool);
    const POD = 'aaaaaaaaaaaaaaaaaaaaaa45';
    const BOT = 'bbbbbbbbbbbbbbbbbbbbbb45';
    await database.pool.query("INSERT INTO users (_id, username, is_bot) VALUES ($1, 'commonly-bot', true)", [BOT]);
    await database.pool.query("INSERT INTO pods (id, name, type, created_by) VALUES ($1, 'Merges', 'team', $2)", [POD, BOT]);
    const deliveryId = fakeDelivery();
    const create = () => PGMessage.create(
      POD, BOT, '[GitHub activity]', 'card', null, { kind: 'gig-card', deliveryId },
      null, null, null, null, false, null, null, { deliveryId, since: new Date(Date.now() - 60 * 1000) },
    );
    const connect = database.pool.connect.bind(database.pool);
    let goOn;
    // The first run stalls between its look and its insert.
    jest.spyOn(database.pool, 'connect').mockImplementationOnce(async () => {
      const client = await connect();
      const query = client.query.bind(client);
      // The pool uses this connection again later, with a callback, so every argument goes along.
      jest.spyOn(client, 'query').mockImplementation((sql, ...rest) => (/INSERT INTO messages/.test(sql)
        ? new Promise((resolve) => { goOn = resolve; }).then(() => query(sql, ...rest))
        : query(sql, ...rest)));
      return client;
    });
    const first = create();
    while (!goOn) await new Promise((resolve) => { setTimeout(resolve, 10); });
    let ended = false;
    const second = create().then(() => 'posted', (error) => error.code).finally(() => { ended = true; });
    await new Promise((resolve) => { setTimeout(resolve, 200); });
    expect(ended).toBe(false);
    goOn();
    expect(await first).toMatchObject({ message_type: 'card' });
    expect(await second).toBe('MESSAGE_ALREADY_POSTED');
    expect((await database.pool.query('SELECT 1 FROM messages')).rows).toHaveLength(1);
  });
});
