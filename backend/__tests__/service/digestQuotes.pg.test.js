/**
 * A digest line can quote a chat message. It goes when that message is deleted or
 * edited. Real Mongo and Postgres: the messages, the daily clean-up's SQL and the
 * check for one that changed while the digest was being made are all there.
 */
const mongoose = require('mongoose');
const { setupMongoDb, closeMongoDb, setupPgDb, closePgDb } = require('../utils/testUtils');

const AttentionItem = require('../../models/AttentionItem');
const PGMessage = require('../../models/pg/Message');
const Pod = require('../../models/Pod');
const Summary = require('../../models/Summary');
const User = require('../../models/User');
const ActivityService = require('../../services/activityService');
const { DailyDigestService } = require('../../services/dailyDigestService');

const d = process.env.INTEGRATION_TEST === 'true' ? describe : describe.skip;

const HOUR = 60 * 60 * 1000;
const WORDS = 'the staging password is hunter2';
const NOTHING_LEFT = 'The messages in this digest were deleted or changed.';
const ago = (hours) => new Date(Date.now() - hours * HOUR);
const hex = () => String(new mongoose.Types.ObjectId());

d('digest lines that quote a chat message', () => {
  let pool;
  let ana;
  let ben;
  let rivet;
  let podId;

  const say = async (author, content, { hours = 1, edited = hours, oldId = null } = {}) => {
    const { rows } = await pool.query(
      `INSERT INTO messages (pod_id, user_id, content, created_at, updated_at, legacy_mongo_id)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
      [podId, String(author._id), content, ago(hours), ago(edited), oldId],
    );
    return oldId || String(rows[0].id);
  };
  const quote = (messageId, line = `ben in Launch: ${WORDS}`) => ({ line, messageId, userId: String(ben._id) });
  const saved = (quotes, others = ['Waiting on you: Approve the deploy (Launch)']) => Summary.create({
    type: 'daily-digest',
    title: 'What your team did today',
    content: [...others, ...quotes.map(({ line }) => line)].map((line) => `- ${line}`).join('\n'),
    timeRange: { start: ago(24), end: ago(0) },
    metadata: { totalItems: others.length + quotes.length, userId: String(ana._id), ...(quotes.length ? { quotes } : {}) },
  });
  const reread = (digest) => Summary.findById(digest._id).lean();
  const expectLines = (digest, lines, quotes) => {
    expect(digest.content).toBe(lines.length ? lines.map((line) => `- ${line}`).join('\n') : NOTHING_LEFT);
    expect(digest.metadata.totalItems).toBe(lines.length);
    expect(digest.metadata.quotes.map(({ messageId }) => messageId)).toEqual(quotes);
  };

  beforeAll(async () => {
    await setupMongoDb();
    pool = await setupPgDb();
    const person = (username, more = {}) => User.create({
      username, email: `${username}@example.test`, password: 'x'.repeat(12), lastActive: ago(48), ...more,
    });
    [ana, ben, rivet] = await Promise.all([person('ana'), person('ben'), person('rivet', {
      isBot: true, botMetadata: { agentName: 'codex', instanceId: 'rivet', displayName: 'Rivet' },
    })]);
    for (const user of [ana, ben, rivet]) {
      await pool.query('INSERT INTO users (_id, username) VALUES ($1,$2)', [String(user._id), user.username]);
    }
  });
  beforeEach(async () => {
    await Promise.all([Summary.deleteMany({}), Pod.deleteMany({}), pool.query('DELETE FROM messages')]);
    const pod = await Pod.create({ name: 'Launch', type: 'team', createdBy: ben._id, members: [ana._id, ben._id, rivet._id] });
    podId = String(pod._id);
    await pool.query('INSERT INTO pods (id, name, type, created_by) VALUES ($1,$2,$3,$4)', [podId, 'Launch', 'team', String(ben._id)]);
  });
  afterEach(() => jest.restoreAllMocks());
  afterAll(async () => {
    const { pool: modelPool } = require('../../config/db-pg');
    if (modelPool?.end) await modelPool.end();
    await closePgDb();
    await closeMongoDb();
  });

  describe('when the message changes later', () => {
    it.each([
      ['deleted by hand', (id) => PGMessage.delete(id)],
      ['edited', (id) => PGMessage.update(id, 'never mind')],
      ['aged out', () => PGMessage.deleteOlderThan(30)],
      ['deleted with its pod\'s messages', () => PGMessage.deleteByPodId(podId)],
    ])('%s: its line goes, and the others stay', async (_how, change) => {
      const id = await say(ben, WORDS, { hours: 31 * 24 });
      const digest = await saved([quote(id), quote('999999', 'cy in Launch: hello')]);
      const other = await saved([quote('999999', 'cy in Launch: hello')]);
      const was = await reread(other);

      await change(id);

      expectLines(await reread(digest), ['Waiting on you: Approve the deploy (Launch)', 'cy in Launch: hello'], ['999999']);
      expect(await reread(other)).toEqual(was);
    });

    it('goes for a message that moved from Mongo and is known by its old id', async () => {
      const oldId = hex();
      await say(ben, WORDS, { oldId });
      const digest = await saved([quote(oldId)]);
      await PGMessage.delete(oldId);
      expectLines(await reread(digest), ['Waiting on you: Approve the deploy (Launch)'], []);
    });

    it('goes after an edit even when the inbox can\'t be changed', async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      const id = await say(ben, WORDS);
      const digest = await saved([quote(id)]);
      jest.spyOn(AttentionItem, 'updateMany').mockRejectedValue(new Error('storage down'));
      await PGMessage.update(id, 'never mind');
      expectLines(await reread(digest), ['Waiting on you: Approve the deploy (Launch)'], []);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('keeps its old inbox text'), 'storage down');
    });

    it('takes every line when two messages of one digest go at the same moment, and keeps the digest', async () => {
      const ids = [await say(ben, WORDS), await say(rivet, 'Shipped it')];
      const digest = await saved([quote(ids[0]), quote(ids[1], 'Rivet in Launch: Shipped it')], []);
      // Both have read the digest with its two lines before either writes, and the
      // second writes only once the first is through and won't look again.
      const write = Summary.updateOne.bind(Summary);
      let bothRead;
      const barrier = new Promise((resolve) => { bothRead = resolve; });
      let firstDone;
      const writes = jest.spyOn(Summary, 'updateOne').mockImplementation(async (...args) => {
        const turn = writes.mock.calls.length;
        if (turn === 1) await barrier;
        if (turn === 2) {
          bothRead();
          await firstDone;
        }
        return write(...args);
      });
      const deletes = ids.map((id) => PGMessage.delete(id));
      firstDone = Promise.race(deletes);
      await Promise.all(deletes);
      expectLines(await reread(digest), [], []);
      // The second one's write changed nothing, so it read the digest again.
      expect(writes).toHaveBeenCalledTimes(3);
    });

    it('leaves the same line that another message gave', async () => {
      const ids = [await say(ben, WORDS), await say(ben, WORDS)];
      const digest = await saved(ids.map((id) => quote(id)), []);
      await PGMessage.delete(ids[0]);
      expectLines(await reread(digest), [`ben in Launch: ${WORDS}`], [ids[1]]);
      await PGMessage.delete(ids[1]);
      expectLines(await reread(digest), [], []);
    });

    it('leaves a digest that quotes nothing as it is', async () => {
      const digest = await saved([]);
      const was = await reread(digest);
      expect(was.metadata).not.toHaveProperty('quotes');
      await PGMessage.delete(await say(ben, WORDS));
      expect(await reread(digest)).toEqual(was);
    });

    it('still deletes the message when the digest cannot be changed', async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      const id = await say(ben, WORDS);
      const digest = await saved([quote(id)]);
      jest.spyOn(Summary, 'updateOne').mockRejectedValue(new Error('storage down'));
      expect(await PGMessage.delete(id)).toMatchObject({ content: 'This message was deleted.' });
      expect(await PGMessage.findById(id)).toBeFalsy();
      expect((await reread(digest)).content).toContain(WORDS);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('keeps its digest line'), 'storage down');
    });
  });

  describe('when a digest is made', () => {
    const BENS = `ben in Launch: ${WORDS}`;
    const RIVETS = 'Rivet in Launch: Shipped it';
    const WAITING = 'Waiting on you: Approve the deploy (Launch)';
    let ids;

    const make = () => new DailyDigestService().generateUserDailyDigest(String(ana._id), { requireAway: true });
    /** Something happens after the digest was put together and before it is saved. */
    const beforeSaving = (change) => {
      const create = Summary.create.bind(Summary);
      jest.spyOn(Summary, 'create').mockImplementationOnce(async (...args) => {
        await change();
        return create(...args);
      });
    };

    beforeEach(async () => {
      // Ben changed his message once, well before the digest. That is what it quotes.
      ids = { ben: await say(ben, WORDS, { hours: 3, edited: 2 }), rivet: await say(rivet, 'Shipped it') };
      jest.spyOn(ActivityService, 'getRecap').mockResolvedValue({
        pods: [{ id: podId, name: 'Launch' }],
        needsYou: [{ title: 'Approve the deploy', podId, podName: 'Launch' }],
        agents: [{
          id: String(rivet._id),
          name: 'Rivet',
          updates: [{ id: `msg_${ids.rivet}`, podId, podName: 'Launch', content: 'Shipped it' }],
        }],
        board: [],
      });
    });

    it('it keeps which message each line is from and who wrote that', async () => {
      const digest = await make();
      expectLines(digest, [WAITING, BENS, RIVETS], [ids.ben, ids.rivet]);
      expect((await reread(digest)).metadata.quotes).toEqual([
        { line: BENS, messageId: ids.ben, userId: String(ben._id) },
        { line: RIVETS, messageId: ids.rivet, userId: String(rivet._id) },
      ]);
      await PGMessage.delete(ids.rivet);
      expectLines(await reread(digest), [WAITING, BENS], [ids.ben]);
    });

    it.each([
      ['deleted', () => PGMessage.delete(ids.ben)],
      ['edited', () => PGMessage.update(ids.ben, 'never mind')],
    ])('it leaves out a message that was %s meanwhile', async (_how, change) => {
      beforeSaving(change);
      const digest = await make();
      expectLines(digest, [WAITING, RIVETS], [ids.rivet]);
      expectLines(await reread(digest), [WAITING, RIVETS], [ids.rivet]);
    });

    it('it knows a message by an old id that is digits only', async () => {
      const oldId = '691234567890123456789012';
      await pool.query('UPDATE messages SET legacy_mongo_id = $1 WHERE id = $2', [oldId, ids.ben]);
      expectLines(await make(), [WAITING, BENS, RIVETS], [oldId, ids.rivet]);
    });

    it('it is not kept when a changed message\'s line cannot be taken out, so the next run makes it', async () => {
      const errors = jest.spyOn(console, 'error').mockImplementation(() => {});
      beforeSaving(async () => {
        await PGMessage.delete(ids.ben);
        jest.spyOn(Summary, 'updateOne').mockRejectedValueOnce(new Error('storage down'));
      });
      await expect(make()).rejects.toThrow('storage down');
      expect(await Summary.countDocuments({ type: 'daily-digest' })).toBe(0);
      expectLines(await make(), [WAITING, RIVETS], [ids.rivet]);
      expect(errors).not.toHaveBeenCalledWith(expect.stringContaining('could not be removed'), expect.anything());
    });

    it('it says so when that digest cannot be removed either', async () => {
      const errors = jest.spyOn(console, 'error').mockImplementation(() => {});
      beforeSaving(async () => {
        await PGMessage.delete(ids.ben);
        jest.spyOn(Summary, 'updateOne').mockRejectedValueOnce(new Error('storage down'));
        jest.spyOn(Summary, 'deleteOne').mockRejectedValueOnce(new Error('still down'));
      });
      await expect(make()).rejects.toThrow('storage down');
      expect(errors).toHaveBeenCalledWith(expect.stringContaining('could not be removed'), 'still down');
    });

    it('it quotes nothing when it cannot tell whether the messages are still the same', async () => {
      const { pool: modelPool } = require('../../config/db-pg');
      const real = modelPool.query.bind(modelPool);
      beforeSaving(() => {
        jest.spyOn(modelPool, 'query').mockImplementation((sql, ...rest) => (
          /SELECT id, legacy_mongo_id FROM messages/.test(sql) ? Promise.reject(new Error('down')) : real(sql, ...rest)
        ));
      });
      const other = await saved([quote(ids.ben)]);
      const was = await reread(other);
      expectLines(await make(), [WAITING], []);
      expect(await reread(other)).toEqual(was);
    });
  });
});
