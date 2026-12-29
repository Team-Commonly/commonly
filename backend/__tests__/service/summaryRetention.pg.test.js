/**
 * F819 against a real Postgres: the SQL that says which recaps a change to the
 * messages takes with it. Runs where the service tests have real services.
 */
const mongoose = require('mongoose');
const { setupMongoDb, closeMongoDb, setupPgDb, closePgDb } = require('../utils/testUtils');

jest.mock('../../config/socket', () => ({ getIO: () => null }));

const PGMessage = require('../../models/pg/Message');
const Summary = require('../../models/Summary');
const { snapshotPointer } = require('../../services/installIntroCopy');
const { settleInstallIntroOnFirstListen } = require('../../services/installIntroOnListen');

// What installs wrote before F651, which stopped posting it. Rows like it stay
// in pods, and the first listen still rewrites them.
const NEVER_CONNECTED = "As I post this, nothing is running me yet, so mentioning me won't reach anyone. "
  + "If I'm meant to answer mentions, whoever installed me can start me with `npx x agent run rivet` on the machine "
  + 'where I should live — then @rivet will get through.';

const d = process.env.INTEGRATION_TEST === 'true' ? describe : describe.skip;

const DAY = 24 * 60 * 60 * 1000;
const ago = (days) => new Date(Date.now() - days * DAY);
const hex = () => String(new mongoose.Types.ObjectId());

d('recaps and the messages they read, against a real database', () => {
  let pool;
  const user = hex();
  const pod = async () => {
    const id = hex();
    await pool.query('INSERT INTO pods (id, name, type, created_by) VALUES ($1,$2,$3,$4)', [id, 'f819', 'chat', user]);
    return id;
  };
  const recap = (podId, title, start, end) => Summary.create({
    type: 'chats', podId, title, content: 'c', timeRange: { start, end },
  });
  const titles = async (podId) => (await Summary.find({ podId }).lean()).map((row) => row.title).sort();

  beforeAll(async () => {
    await setupMongoDb();
    pool = await setupPgDb();
    await pool.query('INSERT INTO users (_id, username) VALUES ($1, $2)', [user, 'f819']);
  });
  afterAll(async () => {
    const { pool: modelPool } = require('../../config/db-pg');
    if (modelPool?.end) await modelPool.end();
    await closePgDb();
    await closeMongoDb();
  });

  it('a retention delete drops the recap that read what expired, and no other', async () => {
    const podId = await pod();
    await Promise.all([ago(400), ago(399)].map((at) => pool.query(
      'INSERT INTO messages (pod_id, user_id, content, created_at) VALUES ($1,$2,$3,$4)', [podId, user, 'old', at],
    )));
    await recap(podId, 'ended before', ago(500), ago(450));
    await recap(podId, 'read them', ago(401), ago(398));
    await recap(podId, 'started later', ago(10), ago(9));

    await PGMessage.deleteOlderThan(30);
    expect(await titles(podId)).toEqual(['ended before', 'started later']);
  });

  it('an intro rewrite drops the recap that read the old text', async () => {
    const podId = await pod();
    const agent = hex();
    const content = `Hi all — I'm Rivet. I review pull requests. ${NEVER_CONNECTED} ${snapshotPointer('rivet')}`;
    await pool.query(
      `INSERT INTO messages (pod_id, user_id, content, author_kind, payload, created_at)
       VALUES ($1,$2,$3,'kernel',$4,$5)`,
      [podId, agent, content, JSON.stringify({ kind: 'install-intro' }), ago(2)],
    );
    await recap(podId, 'ended before', ago(4), ago(3));
    await recap(podId, 'read it', ago(3), ago(1));

    expect(await settleInstallIntroOnFirstListen({ agentUserId: agent, podIds: [podId] })).toBe(1);
    expect(await titles(podId)).toEqual(['ended before']);
  });
});
