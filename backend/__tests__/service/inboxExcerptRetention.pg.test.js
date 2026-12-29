/**
 * An inbox item copies the start of the message it is about, and that copy goes
 * when the message goes, whoever or whatever deleted it. Real Mongo and Postgres,
 * since the clean-up's own SQL picks the messages.
 */
const mongoose = require('mongoose');
const { setupMongoDb, closeMongoDb, setupPgDb, closePgDb } = require('../utils/testUtils');

jest.mock('../../config/socket', () => ({ getIO: () => null }));

const PGMessage = require('../../models/pg/Message');
const MongoMessage = require('../../models/Message');
const AttentionItem = require('../../models/AttentionItem');
const ApprovalAction = require('../../models/ApprovalAction');
const SystemSetting = require('../../models/SystemSetting');
const Pod = require('../../models/Pod');
const User = require('../../models/User');
const summaryRetention = require('../../services/summaryRetention');
const service = require('../../services/attentionItemService');
const { run: script } = require('../../scripts/inbox-deleted-messages');

const d = process.env.INTEGRATION_TEST === 'true' ? describe : describe.skip;

const WORDS = '@ana the staging password is hunter2';
const GONE = { detail: 'This message was deleted.', key: 'messageDeleted' };
const ago = (days) => new Date(Date.now() - days * 24 * 60 * 60 * 1000);
const hex = () => String(new mongoose.Types.ObjectId());

d('the words an inbox item copies from a message', () => {
  let pool;
  const author = hex();
  const newPod = async () => {
    const id = hex();
    await pool.query('INSERT INTO pods (id, name, type, created_by) VALUES ($1,$2,$3,$4)', [id, 'Launch', 'team', author]);
    return id;
  };
  const say = async (podId, { content = WORDS, at = new Date(), legacyId = null } = {}) => {
    const { rows } = await pool.query(
      'INSERT INTO messages (pod_id, user_id, content, created_at, legacy_mongo_id) VALUES ($1,$2,$3,$4,$5) RETURNING id',
      [podId, author, content, at, legacyId],
    );
    return String(rows[0].id);
  };
  // As recordMentionedUsers writes it. A closed one is what most of them are.
  const item = (podId, messageId, more = {}) => AttentionItem.create({
    recipientUserId: hex(), podId, kind: 'mention', source: { type: 'message', id: messageId },
    title: 'Ben mentioned you', detail: WORDS, i18n: { title: { key: 'mentioned', params: { name: 'Ben' } } },
    actorName: 'Ben', actorUserId: author, podName: 'Launch', messageId, threadRootId: messageId, sourceCreatedAt: ago(40),
    status: 'resolved', resolvedAt: ago(39), resolvedBy: 'acknowledged', ...more,
  });
  const open = { status: 'open', resolvedAt: undefined, resolvedBy: undefined };
  // One made before the clean-up took text along has no `textExpires`.
  const olderItem = async (podId, messageId, more) => {
    const row = await item(podId, messageId, more);
    await AttentionItem.updateOne({ _id: row._id }, { $unset: { textExpires: '' } }, { timestamps: false });
    row.textExpires = undefined;
    return row;
  };
  const reread = (row) => AttentionItem.findById(row._id).lean();
  const expectGone = async (row) => {
    const { detail, i18n, ...rest } = await reread(row);
    expect(detail).toBe(GONE.detail);
    expect(i18n.detail.key).toBe(GONE.key);
    const { detail: was, i18n: wasI18n, ...before } = row.toObject();
    expect(i18n.title).toEqual(wasI18n.title);
    // Everything else about a closed item is as it was, its times included.
    if (row.status === 'resolved') expect(rest).toEqual(before);
    else expect(rest).toMatchObject({ status: 'resolved', messageId: before.messageId, title: before.title, createdAt: before.createdAt });
  };
  const expectKept = async (row) => expect(await reread(row)).toEqual(row.toObject());

  beforeAll(async () => {
    await setupMongoDb();
    pool = await setupPgDb();
    await pool.query('INSERT INTO users (_id, username) VALUES ($1, $2)', [author, 'ben']);
  });
  beforeEach(async () => {
    await Promise.all([
      AttentionItem.deleteMany({}), ApprovalAction.deleteMany({}), SystemSetting.deleteMany({}), pool.query('DELETE FROM messages'),
      Pod.deleteMany({}), User.deleteMany({}), MongoMessage.deleteMany({}),
    ]);
    delete process.env.PG_RETENTION_EXEMPT_POD_IDS;
  });
  afterEach(() => jest.restoreAllMocks());
  afterAll(async () => {
    delete process.env.PG_RETENTION_EXEMPT_POD_IDS;
    const { pool: modelPool } = require('../../config/db-pg');
    if (modelPool?.end) await modelPool.end();
    await closePgDb();
    await closeMongoDb();
  });

  it('deleting a message by hand takes them from open and closed items, and from no other message\'s', async () => {
    const podId = await newPod();
    const [deleted, other] = [await say(podId), await say(podId)];
    const theirs = [
      await item(podId, deleted), await item(podId, deleted, open),
      await item(podId, deleted, { ...open, kind: 'blocked', title: 'Nova is blocked' }),
    ];
    const kept = [await item(podId, other), await item(podId, other, open)];

    await PGMessage.delete(deleted);

    for (const row of theirs) await expectGone(row);
    for (const row of kept) await expectKept(row);
  });

  it('the daily clean-up takes them with what it deletes, and a pod on the keep list keeps both', async () => {
    const [podId, listed] = [await newPod(), await newPod()];
    const [old, recent, kept] = [
      await say(podId, { at: ago(31) }), await say(podId, { at: ago(29) }), await say(listed, { at: ago(400) }),
    ];
    const went = [await item(podId, old), await item(podId, old, open)];
    const stayed = [await item(podId, recent), await item(podId, recent, open), await item(listed, kept), await item(listed, kept, open)];
    process.env.PG_RETENTION_EXEMPT_POD_IDS = listed;

    expect((await PGMessage.deleteOlderThan(30)).deleted).toBe(1);

    for (const row of went) await expectGone(row);
    for (const row of stayed) await expectKept(row);
  });

  describe('items made before the clean-up took text along', () => {
    it('keep it when their message ages out, and an open one closes', async () => {
      const podId = await newPod();
      const id = await say(podId, { at: ago(31) });
      const [closed, waiting] = [await olderItem(podId, id), await olderItem(podId, id, open)];
      expect(await reread(closed)).not.toHaveProperty('textExpires');

      expect((await PGMessage.deleteOlderThan(30)).deleted).toBe(1);

      await expectKept(closed);
      expect(await reread(waiting)).toMatchObject({ status: 'resolved', detail: WORDS });
    });

    it('lose it then too once the setting says so', async () => {
      const podId = await newPod();
      const id = await say(podId, { at: ago(31) });
      const rows = [await olderItem(podId, id), await olderItem(podId, id, open)];
      await SystemSetting.create({ key: service.CLEAR_OLDER_TEXT_KEY, value: { enabled: true } });
      await PGMessage.deleteOlderThan(30);
      for (const row of rows) await expectGone(row);
    });

    it.each([
      ['deletes the message', (id) => PGMessage.delete(id)],
      ['deletes the pod', (id, podId) => PGMessage.deleteByPodId(podId)],
    ])('lose it when somebody %s', async (_how, remove) => {
      const podId = await newPod();
      const id = await say(podId);
      const rows = [await olderItem(podId, id), await olderItem(podId, id, open)];
      await remove(id, podId);
      for (const row of rows) await expectGone(row);
    });

    it('say what the message says after an edit', async () => {
      const podId = await newPod();
      const id = await say(podId);
      const row = await olderItem(podId, id);
      await PGMessage.update(id, '@ana never mind');
      expect((await reread(row)).detail).toBe('@ana never mind');
    });

    it('all keep it when the setting cannot be read, and the messages go', async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      const podId = await newPod();
      const row = await item(podId, await say(podId, { at: ago(31) }));
      jest.spyOn(SystemSetting, 'findOne').mockImplementation(() => { throw new Error('settings down'); });
      expect((await PGMessage.deleteOlderThan(30)).deleted).toBe(1);
      await expectKept(row);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('keeps its inbox text'), 'settings down');
    });
  });

  it.each([
    ['by hand', (id) => PGMessage.delete(id)],
    ['by the clean-up', () => PGMessage.deleteOlderThan(30)],
    ['with its pod', (id, podId) => PGMessage.deleteByPodId(podId)],
  ])('a message that moved from Mongo, deleted %s, takes them from the item that knows its old id', async (_how, remove) => {
    const podId = await newPod();
    const legacyId = hex();
    const id = await say(podId, { at: ago(31), legacyId });
    const row = await item(podId, legacyId);
    await remove(id, podId);
    await expectGone(row);
  });

  it('deleting a message that is still in Mongo takes them too', async () => {
    const podId = await newPod();
    const { insertedId } = await MongoMessage.collection.insertOne({ podId: new mongoose.Types.ObjectId(podId), content: WORDS });
    const rows = [await item(podId, String(insertedId)), await item(podId, String(insertedId), open)];
    await MongoMessage.findByIdAndDelete(insertedId);
    for (const row of rows) await expectGone(row);
  });

  it('an item written before titles had a key keeps its title', async () => {
    const podId = await newPod();
    const id = await say(podId);
    const row = await item(podId, id, { i18n: undefined });
    await PGMessage.delete(id);
    expect(await reread(row)).toMatchObject({ title: 'Ben mentioned you', detail: GONE.detail, i18n: { detail: { key: GONE.key } } });
  });

  it('a failed inbox write does not fail the delete', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    const podId = await newPod();
    const id = await say(podId);
    await item(podId, id);
    jest.spyOn(AttentionItem, 'updateMany').mockRejectedValue(new Error('inbox down'));
    expect(String((await PGMessage.delete(id)).id)).toBe(id);
    expect(await PGMessage.findById(id)).toBeFalsy();
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('keeps its inbox text'), 'inbox down');
  });

  describe('after an edit', () => {
    it('open and closed items say what the message says now, and nothing else about them changes', async () => {
      const podId = await newPod();
      const [edited, other] = [await say(podId), await say(podId)];
      const rows = [await item(podId, edited), await item(podId, edited, open)];
      const kept = await item(podId, other);
      await PGMessage.update(edited, `@ana the password is\n\nin the vault ${'x'.repeat(300)}`);
      for (const row of rows) {
        const now = await reread(row);
        expect(now.detail).toMatch(/^@ana the password is in the vault x+$/);
        expect(now.detail).toHaveLength(220);
        expect({ ...now, detail: WORDS }).toEqual(row.toObject());
      }
      await expectKept(kept);
    });

    it('an edit that reaches the inbox after the delete does not bring words back', async () => {
      const podId = await newPod();
      const id = await say(podId);
      const row = await item(podId, id);
      await PGMessage.delete(id);
      await service.updateMessageExcerpts([id], 'late words');
      await expectGone(row);
    });

    it('two edits at nearly the same time leave what the message says in the end', async () => {
      const podId = await newPod();
      const id = await say(podId);
      const row = await item(podId, id);
      // The first edit is saved, and a second one overtakes it before the inbox hears of the first.
      jest.spyOn(summaryRetention, 'dropRecapsCovering')
        .mockImplementationOnce(async () => { await PGMessage.update(id, '@ana never mind'); });
      await PGMessage.update(id, '@ana the password is hunter3');
      expect((await PGMessage.findById(id)).content).toBe('@ana never mind');
      expect((await reread(row)).detail).toBe('@ana never mind');
    });
  });

  describe('a message that changes while its item is being written', () => {
    let podId;
    let ana;
    const [saved, theirs] = [
      () => AttentionItem.findOne({ recipientUserId: ana._id, kind: 'mention' }).lean(),
      { status: 'open', detail: WORDS, title: 'Someone mentioned you' },
    ];
    beforeEach(async () => {
      podId = await newPod();
      ana = await User.create({ username: 'ana', email: 'ana@example.com', password: 'Password123!', verified: true });
      await Pod.create({ _id: podId, name: 'Launch', createdBy: author, members: [author, ana._id] });
    });
    // Runs `change` after the message is saved and just before its item is.
    const justBefore = (change) => {
      const real = AttentionItem.updateOne.bind(AttentionItem);
      jest.spyOn(AttentionItem, 'updateOne').mockImplementationOnce(async (...args) => {
        await change(args[0]['source.id']);
        return real(...args);
      });
    };

    it('deleted: the item closes without its words', async () => {
      justBefore((id) => PGMessage.delete(id));
      await PGMessage.create(podId, author, WORDS);
      expect(await saved()).toMatchObject({ status: 'resolved', detail: GONE.detail, i18n: { detail: { key: GONE.key } } });
    });

    it('deleted, with a reply that keeps its place: the item closes without its words too', async () => {
      justBefore(async (id) => {
        await pool.query('INSERT INTO messages (pod_id, user_id, content, reply_to_message_id) VALUES ($1,$2,$3,$4)', [podId, author, 'which one?', id]);
        await PGMessage.delete(id);
      });
      const { id } = await PGMessage.create(podId, author, WORDS);
      expect(await PGMessage.findById(id)).toMatchObject({ content: GONE.detail });
      expect(await saved()).toMatchObject({ status: 'resolved', detail: GONE.detail, i18n: { detail: { key: GONE.key } } });
    });

    it('deleted from Mongo, the only store it is in: the same', async () => {
      justBefore((id) => MongoMessage.findByIdAndDelete(id));
      await MongoMessage.create({ podId, userId: author, content: WORDS });
      expect(await saved()).toMatchObject({ status: 'resolved', detail: GONE.detail, i18n: { detail: { key: GONE.key } } });
    });

    it('edited: the item stays open and says what the message says now', async () => {
      justBefore((id) => PGMessage.update(id, '@ana never mind'));
      await PGMessage.create(podId, author, WORDS);
      expect(await saved()).toMatchObject({ ...theirs, detail: '@ana never mind' });
    });

    it('unchanged: the item keeps its words, whichever store the message is in', async () => {
      await PGMessage.create(podId, author, WORDS);
      expect(await saved()).toMatchObject(theirs);
      await AttentionItem.deleteMany({});
      await MongoMessage.create({ podId, userId: author, content: WORDS });
      expect(await saved()).toMatchObject(theirs);
    });

    it('a store that cannot say leaves the item as it was written', async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      jest.spyOn(PGMessage, 'findById').mockRejectedValue(new Error('store down'));
      await PGMessage.create(podId, author, WORDS);
      expect(await saved()).toMatchObject(theirs);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('could not compare'), 'store down');
    });
  });

  describe('the script for items left behind', () => {
    const request = (podId, status) => ApprovalAction.create({
      podId, ownerUserId: hex(), agentName: 'nova', actionType: 'run_request', status, summary: 'Ben asked Nova', params: {},
    });
    const approvalItem = (podId, source, more = {}, make = item) => make(podId, '77', {
      kind: 'approval', source: { type: 'approval_action', id: String(source._id) }, ...more,
    });
    const leaveSome = async () => {
      const podId = await newPod();
      const [here, legacyId] = [await say(podId), hex()];
      const inMongo = async (more = {}) => String((await MongoMessage.collection.insertOne({
        podId: new mongoose.Types.ObjectId(podId), content: WORDS, ...more,
      })).insertedId);
      // Both moved to Postgres, which leaves a stamped row in Mongo. One was deleted there since.
      const [moved, movedThenDeleted] = [await inMongo({ reconciledAt: ago(60) }), await inMongo({ reconciledAt: ago(60) })];
      await say(podId, { legacyId: moved });
      const onlyInMongo = await inMongo();
      // Deleted, but its place is kept for the reply to it.
      const answered = await say(podId);
      await pool.query('INSERT INTO messages (pod_id, user_id, content, reply_to_message_id) VALUES ($1,$2,$3,$4)', [podId, author, 'which one?', answered]);
      await PGMessage.delete(answered);
      const [over, waiting] = [await request(podId, 'resolved'), await request(podId, 'flagged')];
      const toolCall = await ApprovalAction.create({
        podId, ownerUserId: hex(), agentName: 'nova', actionType: 'create_pod', status: 'resolved', summary: 'Open a pod', params: {},
      });
      return {
        // Items made before the clean-up took text along are most of what it finds.
        gone: [
          await item(podId, '99999'), await olderItem(podId, '99999'), await item(podId, legacyId), await item(podId, movedThenDeleted),
          await item(podId, answered),
        ],
        over: await approvalItem(podId, over, {}, olderItem),
        kept: [
          await item(podId, here), await item(podId, here, open), await item(podId, moved), await item(podId, onlyInMongo),
          await approvalItem(podId, waiting, open), await approvalItem(podId, toolCall),
          await item(podId, 'not-a-message-id'),
          await item(podId, '99999', { kind: 'handoff', source: { type: 'task', id: 'TASK-1:99999' } }),
        ],
      };
    };
    beforeEach(() => jest.spyOn(console, 'log').mockImplementation(() => {}));

    it('counts them, and changes nothing', async () => {
      const { gone, over, kept } = await leaveSome();
      const found = await script([]);
      expect(found.messages.sort()).toEqual(['99999', ...gone.slice(2).map((row) => row.source.id)].sort());
      expect(found.requests).toEqual([over.source.id]);
      expect(console.log).toHaveBeenCalledWith(expect.stringMatching(/4 deleted messages \(5 items\), 1 finished requests$/));
      await expect(script(['--all'])).rejects.toThrow('unknown argument');
      for (const row of [...gone, over, ...kept]) await expectKept(row);
    });

    it('--apply clears those and no others, and a second run finds none', async () => {
      const { gone, over, kept } = await leaveSome();
      expect(await script(['--apply'])).toEqual({ messages: [], requests: [] });
      for (const row of gone) await expectGone(row);
      const { detail, ...rest } = over.toObject();
      expect(await reread(over)).toEqual(rest);
      for (const row of kept) await expectKept(row);
      expect(await script([])).toEqual({ messages: [], requests: [] });
    });

    it('a finished request closes even if its words cannot be taken off, and is then found here', async () => {
      jest.spyOn(console, 'warn').mockImplementation(() => {});
      const podId = await newPod();
      const source = await request(podId, 'resolved');
      const row = await approvalItem(podId, source, open);
      const failOnce = () => jest.spyOn(AttentionItem, 'updateMany').mockRejectedValueOnce(new Error('inbox down'));

      failOnce();
      await expect(service.resolve('approval_action', source._id, { strict: true, dropText: true })).rejects.toThrow('inbox down');
      await expectKept(row);

      failOnce();
      await service.resolve('approval_action', source._id, { dropText: true });
      expect(await reread(row)).toMatchObject({ status: 'resolved', detail: WORDS });
      expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('keeps its inbox text'), 'inbox down');
      expect((await script([])).requests).toEqual([String(source._id)]);
    });

    it('a message store that cannot be read stops it before it clears anything', async () => {
      const { gone } = await leaveSome();
      const { pool: modelPool } = require('../../config/db-pg');
      jest.spyOn(modelPool, 'query').mockRejectedValue(new Error('store down'));
      await expect(script(['--apply'])).rejects.toThrow('store down');
      for (const row of gone) await expectKept(row);
    });
  });
});
