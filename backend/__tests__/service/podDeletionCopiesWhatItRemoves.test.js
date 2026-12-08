// F755: a pod's delete runs in passes until one finds nothing, so a write
// admitted before the delete that lands during it goes too, instead of being
// left keyed to a pod that's gone. With a copy (the solo-pod backfill's
// backup), every row the delete removes is handed over first, and a row goes
// only if it's still exactly the row handed over. Both callers of the cascade:
// a pod delete, and account deletion's solo pods (deleteSoloPod). A real
// mongod; the Postgres half is podDeletionCopiesWhatItRemoves.realPg.test.js.
const mongoose = require('mongoose');
const { setupMongoDb, closeMongoDb, clearMongoDb } = require('../utils/testUtils');

process.env.PG_HOST = '';
process.env.NODE_ENV = 'test';

jest.mock('../../config/db-pg', () => ({ pool: null }));
jest.mock('../../services/starterTaskService', () => ({ completeConnectAgentStarterTask: jest.fn() }));

const Pod = require('../../models/Pod');
const Message = require('../../models/Message');
const Post = require('../../models/Post');
const AgentEvent = require('../../models/AgentEvent');
const File = require('../../models/File');
const { getObjectStore } = require('../../services/objectStore');
const { deletePodCascade } = require('../../services/podDeletionService');
const { deleteSoloPod, soloPodSettle, SoloPodChangedError } = require('../../services/soloPodService');

const personId = new mongoose.Types.ObjectId();
const makePod = () => Pod.create({ name: 'Doomed', type: 'chat', createdBy: personId, members: [personId] });
const say = (pod, content) => Message.create({ podId: pod._id, userId: personId, content });
const mention = (pod) => AgentEvent.create({
  agentName: 'nova', podId: pod._id, type: 'chat.mention', payload: { content: 'hi @nova' },
});
const idsOf = (rows) => new Set(rows.map((row) => String(row._id)));

// What the backfill's backup would hold: every batch handed over, in order.
// `during[part]` runs once, inside the first call for that part, before it returns.
const recorder = (during = {}) => {
  const calls = [];
  const copy = async (part, rows) => {
    calls.push({ part, rows: rows.map((row) => JSON.parse(JSON.stringify(row))) });
    const run = during[part];
    if (run) {
      delete during[part];
      await run(rows);
    }
  };
  const copied = (part) => new Set(calls.filter((call) => call.part === part).flatMap((call) => call.rows)
    .map((row) => String(row._id)));
  return { copy, calls, copied };
};

// A write admitted before the delete, landing while it runs: inside the
// cascade's first Post delete, before that delete itself.
const landDuringPosts = (write) => {
  const real = Post.deleteMany.bind(Post);
  jest.spyOn(Post, 'deleteMany').mockImplementationOnce(async (filter) => {
    await write();
    return real(filter);
  });
};

describe("a pod's delete takes what lands while it runs, and copies what it removes (F755)", () => {
  const SETTLE = soloPodSettle.ms;
  beforeAll(async () => {
    soloPodSettle.ms = 0;
    await setupMongoDb();
  });
  afterAll(async () => {
    soloPodSettle.ms = SETTLE;
    await closeMongoDb();
  });
  beforeEach(async () => { await clearMongoDb(); });
  afterEach(() => { jest.restoreAllMocks(); });

  describe('a pod delete', () => {
    test('a message that lands during the delete goes with the pod', async () => {
      const pod = await makePod();
      await say(pod, 'before the delete');
      landDuringPosts(() => say(pod, 'landed during the delete'));

      await deletePodCascade(String(pod._id));

      expect(await Message.countDocuments({ podId: pod._id })).toBe(0);
      expect(await Pod.exists({ _id: pod._id })).toBeNull();
    });

    test('with a copy, every row it removes was copied first, the late ones included, and the pod row last',
      async () => {
        const pod = await makePod();
        const early = [await say(pod, 'one'), await say(pod, 'two')];
        const post = await Post.create({ podId: pod._id, userId: personId, content: 'a post' });
        const event = await mention(pod);
        const late = [];
        const { copy, calls, copied } = recorder({
          Post: async () => { late.push(await say(pod, 'landed while the posts were copied'), await mention(pod)); },
        });

        await deletePodCascade(String(pod._id), { copy, withLeftovers: true });

        expect(copied('Message')).toEqual(idsOf([...early, late[0]]));
        expect(copied('Post')).toEqual(idsOf([post]));
        expect(copied('AgentEvent')).toEqual(idsOf([event, late[1]]));
        expect(calls[calls.length - 1])
        .toEqual({ part: 'Pod', rows: [expect.objectContaining({ _id: String(pod._id) })] });
        expect(await Message.countDocuments({ podId: pod._id })).toBe(0);
        expect(await Post.countDocuments({ podId: pod._id })).toBe(0);
        expect(await AgentEvent.countDocuments({ podId: pod._id })).toBe(0);
        expect(await Pod.exists({ _id: pod._id })).toBeNull();
      });

    test('a row changed after its copy is copied again before it goes', async () => {
      const pod = await makePod();
      const message = await say(pod, 'as first copied');
      const { copy, calls } = recorder({
        Message: async () => {
          await Message.updateOne({ _id: message._id }, { $set: { content: 'edited after the copy' } });
        },
      });

      await deletePodCascade(String(pod._id), { copy });

      const versions = calls.filter((call) => call.part === 'Message').flatMap((call) => call.rows)
        .filter((row) => row._id === String(message._id)).map((row) => row.content);
      expect(versions).toEqual(['as first copied', 'edited after the copy']);
      expect(await Message.exists({ _id: message._id })).toBeNull();
    });

    test('rows too big for one delete command go in several batches, every one copied', async () => {
      const pod = await makePod();
      // 40 rows of half a megabyte: one batch's delete, which repeats each row
      // whole, would pass the 16 MB command limit.
      const big = 'x'.repeat(512 * 1024);
      const docs = Array.from({ length: 40 }, (_, i) => ({
        _id: new mongoose.Types.ObjectId(),
        podId: pod._id,
        userId: personId,
        content: `${i}${big}`,
        createdAt: new Date(),
      }));
      await Message.collection.insertMany(docs);
      const { copy, calls, copied } = recorder();

      await deletePodCascade(String(pod._id), { copy });

      expect(copied('Message')).toEqual(idsOf(docs));
      expect(calls.filter((call) => call.part === 'Message').length).toBeGreaterThan(1);
      expect(await Message.countDocuments({ podId: pod._id })).toBe(0);
    });

    test('an upload whose row changed after its copy is copied again and goes, with nothing else in the pod',
      async () => {
        const pod = await makePod();
        const fileName = `user-${personId}-${new mongoose.Types.ObjectId()}.png`;
        await getObjectStore().put(fileName, Buffer.from('png'), 'image/png');
        const file = await File.create({
          fileName, originalName: 'a.png', contentType: 'image/png', size: 3, uploadedBy: personId, podId: pod._id,
        });
        const { copy, calls } = recorder({
          File: async () => { await File.updateOne({ _id: file._id }, { $set: { originalName: 'renamed.png' } }); },
        });

        await deletePodCascade(String(pod._id), { copy });

        const names = calls.filter((call) => call.part === 'File').flatMap((call) => call.rows)
          .map((row) => row.originalName);
        expect(names).toEqual(['a.png', 'renamed.png']);
        expect(await File.exists({ _id: file._id })).toBeNull();
        expect(await getObjectStore().get(fileName)).toBeFalsy();
        expect(await Pod.exists({ _id: pod._id })).toBeNull();
      });

    test('a copy that fails keeps the rows it carried, and the pod', async () => {
      const pod = await makePod();
      const post = await Post.create({ podId: pod._id, userId: personId, content: 'a post' });
      const copy = async (part) => { if (part === 'Post') throw new Error('the backup disk is full'); };

      await expect(deletePodCascade(String(pod._id), { copy })).rejects.toThrow("1 of the pod's deletions failed");

      expect(await Post.exists({ _id: post._id })).not.toBeNull();
      expect(await Pod.exists({ _id: pod._id })).not.toBeNull();
    });
  });

  describe("account deletion's solo pods (deleteSoloPod)", () => {
    test('a message that lands during the delete goes too', async () => {
      const pod = await makePod();
      await say(pod, 'mine');
      landDuringPosts(() => say(pod, 'landed after the close'));

      expect(await deleteSoloPod(String(pod._id), String(personId))).toBe('deleted');

      expect(await Message.countDocuments({ podId: pod._id })).toBe(0);
      expect(await Pod.exists({ _id: pod._id })).toBeNull();
    });

    test('with a copy, the pod row is copied before its guarded delete, and the late rows are copied too',
      async () => {
        const pod = await makePod();
        const mine = await say(pod, 'mine');
        const late = [];
        const { copy, calls, copied } = recorder({
          Message: async () => { late.push(await say(pod, 'landed while the messages were copied')); },
        });

        expect(await deleteSoloPod(String(pod._id), String(personId), { copy })).toBe('deleted');

        expect(calls[0]).toEqual({ part: 'Pod', rows: [expect.objectContaining({ _id: String(pod._id) })] });
        expect(copied('Message')).toEqual(idsOf([mine, late[0]]));
        expect(await Message.countDocuments({ podId: pod._id })).toBe(0);
        expect(await Pod.exists({ _id: pod._id })).toBeNull();
      });

    test('a pod row changed after its copy stays, opened again, with everything in it', async () => {
      const pod = await makePod();
      await say(pod, 'mine');
      const { copy } = recorder({
        Pod: async () => { await Pod.updateOne({ _id: pod._id }, { $set: { description: 'edited after the copy' } }); },
      });

      await expect(deleteSoloPod(String(pod._id), String(personId), { copy }))
        .rejects.toBeInstanceOf(SoloPodChangedError);

      const after = await Pod.findById(pod._id).lean();
      expect(after.description).toBe('edited after the copy');
      expect(after.soloCheck.closing).toBeUndefined();
      expect(await Message.countDocuments({ podId: pod._id })).toBe(1);
    });
  });
});
