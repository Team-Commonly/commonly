/* eslint-disable global-require -- the routes load after the database environment is set */
/**
 * Deleting a message by hand, through the real routes: the message, the decision it
 * answered, the request it made to an agent, and its files. Real Mongo and Postgres,
 * since the claims are about what is left in each of them. Only the agent's poster
 * and the event queue are stood in for.
 */
const express = require('express');
const request = require('supertest');
const mongoose = require('mongoose');
const {
  setupMongoDb, closeMongoDb, clearMongoDb, setupPgDb, closePgDb, generateTestToken,
} = require('../utils/testUtils');

const mockEmit = jest.fn();
const mockEnqueue = jest.fn();
const mockPostMessage = jest.fn();
jest.mock('../../config/socket', () => ({
  getIO: () => ({ to: (room) => ({ emit: (...args) => mockEmit(room, ...args) }) }),
}));
jest.mock('../../services/agentEventService', () => ({ enqueue: (...args) => mockEnqueue(...args) }));
jest.mock('../../services/agentMessageService', () => ({ postMessage: (...args) => mockPostMessage(...args) }));

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';

const PGMessage = require('../../models/pg/Message');
const User = require('../../models/User');
const Pod = require('../../models/Pod');
const File = require('../../models/File');
const Post = require('../../models/Post');
const Task = require('../../models/Task');
const PodAsset = require('../../models/PodAsset');
const Announcement = require('../../models/Announcement');
const ExternalLink = require('../../models/ExternalLink');
const DecisionRequest = require('../../models/DecisionRequest');
const ApprovalAction = require('../../models/ApprovalAction');
const AttentionItem = require('../../models/AttentionItem');
const { AgentInstallation, AgentRegistry } = require('../../models/AgentRegistry');
const { getObjectStore } = require('../../services/objectStore');
const { signAttachmentToken } = require('../../services/attachmentAccess');
const { holdRunRequest } = require('../../services/runRequestService');
const { resolveApproval, sweepUntoldRequests } = require('../../services/approvalActionService');
const { sweepLeavingFiles } = require('../../services/messageFileService');
const { sweepDeletions } = require('../../services/messageDeletionService');
const { chooseDecision } = require('../../services/decisionRequestService');
const { registerDecisionSubject } = require('../../services/decisionSubjectRegistry');
const { updateDecisionAnswer } = require('../../services/decisionAnswerText');
const ActivityService = require('../../services/activityService');

const d = process.env.INTEGRATION_TEST === 'true' ? describe : describe.skip;

jest.setTimeout(60_000);

const WORDS = 'the staging password is hunter2';
const GONE = 'This message was deleted.';
const ROUTES = ['/api/messages', '/api/pg/messages'];

const app = express();
app.use(express.json());
app.use('/api/messages', require('../../routes/messages'));
app.use('/api/pg/messages', require('../../routes/pg-messages'));
app.use('/api/uploads', require('../../routes/uploads'));

d('deleting a message by hand', () => {
  let pool;
  let owner;
  let asker;
  let pod;
  let seq = 0;

  const person = async (name) => {
    seq += 1;
    const user = await User.create({ username: `${name}${seq}`, email: `${name}${seq}@example.test`, password: 'Password123!' });
    await pool.query('INSERT INTO users (_id, username) VALUES ($1, $2)', [String(user._id), name]);
    return user;
  };
  const newPod = async (...members) => {
    const created = await Pod.create({ name: 'Launch', type: 'team', createdBy: owner._id, members: members.map((user) => user._id) });
    await pool.query('INSERT INTO pods (id, name, type, created_by) VALUES ($1, $2, $3, $4)',
      [String(created._id), 'Launch', 'team', String(owner._id)]);
    return created;
  };
  const say = async (user, content = WORDS, { type = 'text', payload = null, replyTo = null, root = null, at = new Date(), podId = pod._id } = {}) => {
    const { rows } = await pool.query(
      `INSERT INTO messages (pod_id, user_id, content, message_type, payload, reply_to_message_id, thread_root_id, created_at)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8) RETURNING id`,
      [String(podId), String(user._id), content, type, payload && JSON.stringify(payload), replyTo, root, at],
    );
    return String(rows[0].id);
  };
  const row = async (id) => (await pool.query('SELECT * FROM messages WHERE id = $1', [id])).rows[0];
  const as = (user) => ['Authorization', `Bearer ${generateTestToken(user._id)}`];
  const del = (id, user, route = ROUTES[0]) => request(app).delete(`${route}/${id}`).set(...as(user));
  const ask = (id, user) => request(app).get(`/api/messages/${id}/deletion`).set(...as(user));
  const MINUTE = 60 * 1000;
  const HOUR = 60 * MINUTE;
  // Stands still where the message goes, until it is resumed: a delete that is only slow.
  const slowDelete = async (id, user) => {
    const real = PGMessage.delete.bind(PGMessage);
    let resume;
    let reached;
    const there = new Promise((resolve) => { reached = resolve; });
    const held = new Promise((resolve) => { resume = resolve; });
    jest.spyOn(PGMessage, 'delete').mockImplementationOnce(async (...args) => { reached(); await held; return real(...args); });
    const answer = del(id, user).then((res) => res);
    await there;
    return () => { resume(); return answer; };
  };
  const deletedEvents = () => mockEmit.mock.calls.filter(([, name]) => name === 'messageDeleted').map(([room, , body]) => [room, body]);

  const marker = (name) => `[[upload:${name}|plan.pdf|3|pdf]]`;
  const upload = async (by, podId = pod._id) => {
    const name = `user-${by._id}-${new mongoose.Types.ObjectId()}.pdf`;
    await getObjectStore().put(name, Buffer.from('pdf'), 'application/pdf');
    await File.create({ fileName: name, originalName: 'plan.pdf', contentType: 'application/pdf', size: 3, uploadedBy: by._id, podId });
    return name;
  };
  // Straight from the collection: what is there, not what a reader is shown.
  const fileRow = (name) => File.collection.findOne({ fileName: name });
  const stored = async (name) => ({ bytes: Boolean(await getObjectStore().get(name)), row: Boolean(await fileRow(name)) });

  beforeAll(async () => {
    await setupMongoDb();
    pool = await setupPgDb();
  });
  beforeEach(async () => {
    await clearMongoDb();
    await pool.query('TRUNCATE TABLE messages, pod_members, pods, users RESTART IDENTITY CASCADE');
    ['log', 'info', 'warn', 'error'].forEach((level) => jest.spyOn(console, level).mockImplementation(() => {}));
    [mockEmit, mockEnqueue, mockPostMessage].forEach((fn) => fn.mockReset());
    owner = await person('ana');
    asker = await person('ben');
    pod = await newPod(owner, asker);
  });
  afterEach(() => jest.restoreAllMocks());
  afterAll(async () => {
    const { pool: modelPool } = require('../../config/db-pg');
    if (modelPool?.end) await modelPool.end();
    await closePgDb();
    await closeMongoDb();
  });

  describe.each(ROUTES)('DELETE %s/:id', (route) => {
    test("somebody else's message is refused, and nothing about it changes", async () => {
      const name = await upload(owner);
      const id = await say(owner, `${WORDS} ${marker(name)}`);
      const before = await row(id);
      expect((await del(id, asker, route)).status).toBe(401);
      expect(await row(id)).toEqual(before);
      expect(await stored(name)).toEqual({ bytes: true, row: true });
      expect(deletedEvents()).toEqual([]);
    });

    test('a message nobody replied to goes completely, for everyone who has the pod open', async () => {
      const id = await say(asker);
      const res = await del(id, asker, route);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ msg: 'Message deleted', message: null, files: [] });
      expect(await row(id)).toBeUndefined();
      expect(deletedEvents()).toEqual([[`pod_${pod._id}`, { podId: String(pod._id), messageId: id, message: null }]]);
      expect((await del(id, asker, route)).status).toBe(404);
    });

    test('one with a reply keeps its place, without its words', async () => {
      const root = await say(owner, 'root');
      const id = await say(asker, WORDS, { replyTo: root, root, payload: { note: WORDS } });
      const reply = await say(owner, 'thanks', { replyTo: id, root });
      await pool.query('INSERT INTO message_reactions (message_id, user_id, emoji) VALUES ($1, $2, $3)', [id, String(owner._id), '👍']);
      await pool.query('UPDATE messages SET summary = $2 WHERE id = $1', [id, WORDS]);
      const before = await row(id);

      const res = await del(id, asker, route);
      expect(res.status).toBe(200);
      expect(res.body.message).toMatchObject({ id, content: GONE, message_type: 'system' });

      const left = await row(id);
      expect(JSON.stringify(left)).not.toContain('hunter2');
      expect(left).toMatchObject({
        content: GONE, message_type: 'system', payload: { kind: 'system-action', action: 'message-deleted' },
        pod_id: before.pod_id, user_id: before.user_id, created_at: before.created_at,
        thread_root_id: before.thread_root_id, reply_to_message_id: before.reply_to_message_id,
      });
      expect((await pool.query('SELECT * FROM message_reactions WHERE message_id = $1', [id])).rows).toEqual([]);
      expect(await row(reply)).toMatchObject({ content: 'thanks', reply_to_message_id: Number(id), thread_root_id: Number(root) });
      expect(deletedEvents()).toEqual([[`pod_${pod._id}`, {
        podId: String(pod._id), messageId: id, message: expect.objectContaining({ id, content: GONE, message_type: 'system' }),
      }]]);

      const listed = await request(app).get(`/api/messages/${pod._id}`).set(...as(owner));
      expect(JSON.stringify(listed.body)).not.toContain('hunter2');
      expect((listed.body.messages || listed.body).find((message) => message.id === reply).replyTo)
        .toMatchObject({ id, content: GONE, deleted: true });

      // Nothing can put words back in its place, and it can't be deleted twice.
      expect((await request(app).put(`/api/pg/messages/${id}`).set(...as(asker)).send({ content: WORDS })).status).toBe(403);
      await PGMessage.updatePayload(id, { note: WORDS });
      for (const user of [asker, owner]) {
        expect((await del(id, user, route)).status).toBe(404);
        expect((await ask(id, user)).status).toBe(404);
      }
      expect(await row(id)).toEqual(left);
    });

    test('open screens are told even when the row in its place cannot be read back', async () => {
      const id = await say(asker);
      await say(owner, 'on it', { root: id });
      const read = PGMessage.findById.bind(PGMessage);
      jest.spyOn(PGMessage, 'findById').mockImplementationOnce(read).mockRejectedValueOnce(new Error('store down'));
      const res = await del(id, asker, route);
      expect(res.status).toBe(200);
      expect(res.body.message).toBeNull();
      expect(deletedEvents()).toEqual([[`pod_${pod._id}`, { podId: String(pod._id), messageId: id, message: null }]]);
      expect((await row(id)).content).toBe(GONE);
    });

    test('the start of a thread keeps its place while the thread has messages', async () => {
      const id = await say(asker);
      const inThread = await say(owner, 'on it', { root: id });
      expect((await del(id, asker, route)).status).toBe(200);
      expect((await row(id)).content).toBe(GONE);
      expect((await row(inThread)).thread_root_id).toBe(Number(id));
    });
  });

  test('of two deletes at once, one deletes it and the other finds nothing', async () => {
    // With a reply the row stays, so the second one still finds something under this id.
    const id = await say(asker);
    await say(owner, 'on it', { replyTo: id });
    const real = PGMessage.delete.bind(PGMessage);
    let release;
    const bothHere = new Promise((resolve) => { release = resolve; });
    let waiting = 0;
    jest.spyOn(PGMessage, 'delete').mockImplementation(async (...args) => {
      waiting += 1;
      if (waiting === 2) release();
      await bothHere;
      return real(...args);
    });
    const answers = await Promise.all([del(id, asker), del(id, asker)]);
    expect(waiting).toBe(2);
    expect(answers.map((res) => res.status).sort()).toEqual([200, 404]);
    expect(deletedEvents()).toHaveLength(1);
    expect((await row(id)).content).toBe(GONE);
  });

  describe('POST /api/messages/:podId/deleted, for a page that was offline', () => {
    const which = (ids, user = owner, podId = pod._id) => (
      request(app).post(`/api/messages/${podId}/deleted`).set(...as(user)).send({ ids }));

    test('names the ones that went, and the row in the place of one that has replies', async () => {
      const [kept, gone, root] = [await say(asker), await say(asker), await say(asker)];
      await say(owner, 'on it', { root });
      for (const id of [gone, root]) expect((await del(id, asker)).status).toBe(200);
      const res = await which([kept, gone, root]);
      expect(res.status).toBe(200);
      expect(res.body.deleted).toHaveLength(2);
      expect(res.body.deleted).toEqual(expect.arrayContaining([
        { messageId: gone, message: null },
        { messageId: root, message: expect.objectContaining({ id: root, content: GONE, message_type: 'system', thread_root_id: null }) },
      ]));
    });

    test('knows a copied message by the id the page holds', async () => {
      const [kept, gone] = [new mongoose.Types.ObjectId(), new mongoose.Types.ObjectId()].map(String);
      await pool.query('UPDATE messages SET legacy_mongo_id = $2 WHERE id = $1', [await say(asker), kept]);
      expect((await which([kept, gone])).body).toEqual({ deleted: [{ messageId: gone, message: null }] });
    });

    test('says nothing about an id it does not know, such as a message still being sent', async () => {
      const id = await say(asker);
      expect((await which([id, 'temp-1735467000000', '1735467000000123', '', null, { $gt: '' }])).body).toEqual({ deleted: [] });
      expect((await which([])).body).toEqual({ deleted: [] });
    });

    test('answers for this pod only, and only to someone who can read it', async () => {
      const elsewhere = await newPod(asker);
      const secret = await say(asker, WORDS, { podId: elsewhere._id });
      // The same answer as for a number no message ever had.
      expect((await which([secret])).body).toEqual({ deleted: [{ messageId: secret, message: null }] });
      const stranger = await person('cy');
      expect((await which([await say(asker)], stranger)).status).toBe(401);
      expect((await request(app).post(`/api/messages/${pod._id}/deleted`).send({ ids: [] })).status).toBe(401);
      expect((await which(['1'], owner, new mongoose.Types.ObjectId())).status).toBe(404);
    });

    test('refuses a list it would not read whole', async () => {
      expect((await which(Array.from({ length: 501 }, (_, i) => String(i + 1)))).status).toBe(400);
      expect((await which('1')).status).toBe(400);
    });

    test('a store that cannot answer is an error, never "all deleted"', async () => {
      const id = await say(asker);
      const { pool: modelPool } = require('../../config/db-pg');
      jest.spyOn(modelPool, 'query').mockRejectedValue(new Error('store down'));
      const res = await which([id]);
      expect(res.status).toBe(503);
      expect(res.body.code).toBe('MESSAGE_STORE_UNAVAILABLE');
    });
  });

  describe('a decision it answered', () => {
    let agent;
    beforeEach(async () => {
      agent = await User.create({
        username: 'nova', email: 'nova@example.test', password: 'x'.repeat(12),
        isBot: true, botMetadata: { agentName: 'nova', instanceId: 'default' },
      });
      await pool.query('INSERT INTO users (_id, username) VALUES ($1, $2)', [String(agent._id), 'nova']);
    });
    const ask = async (more = {}) => {
      const messageId = await say(agent, 'Which one?');
      return DecisionRequest.create({
        podId: pod._id, agentUserId: agent._id, agentName: 'nova', instanceId: 'default', decisionClass: 'strategy',
        title: 'Pick one', question: 'Which one?', options: [{ label: 'Ship' }, { label: 'Hold' }], messageId, ...more,
      });
    };
    const rule = async (card, answer) => {
      const res = await chooseDecision({ decisionId: String(card._id), callerUserId: String(asker._id), ...answer });
      expect(res.status).toBe(200);
      // Its reply is still there once no delete can be going on any more, so nothing changes.
      await answerLater(card, 13 * HOUR);
      await sweepDeletions();
      const ruled = await DecisionRequest.findById(card._id).lean();
      expect(ruled.ruling).not.toHaveProperty('replyLeavingSince');
      return ruled;
    };
    const ruling = async (card) => (await DecisionRequest.findById(card._id).lean()).ruling;
    // Only makes an existing mark older: a test must not leave one that the code forgot.
    const answerLater = async (card, ago = 5 * MINUTE) => {
      const { matchedCount } = await DecisionRequest.collection.updateOne(
        { _id: card._id, 'ruling.replyLeavingSince': { $exists: true } },
        { $set: { 'ruling.replyLeavingSince': new Date(Date.now() - ago) } },
      );
      expect(matchedCount).toBe(1);
    };
    const edit = (id, content) => request(app).put(`/api/pg/messages/${id}`).set(...as(asker)).send({ content });
    const accepts = { allowedValues: [{ value: 'Accept', reasonRequired: true }, { value: 'Refuse', reasonRequired: true }] };
    const history = async () => (await ActivityService.getDecisionHistory(String(owner._id), { podId: String(pod._id) })).items;

    test.each(ROUTES)('DELETE %s/:id takes the words, and leaves who decided and when', async (route) => {
      const card = await ask();
      const before = await rule(card, { value: WORDS });
      expect((await history())[0].ruling.value).toBe(WORDS);

      expect((await del(before.ruling.messageId, asker, route)).status).toBe(200);
      const after = await DecisionRequest.findById(card._id).lean();
      expect(JSON.stringify(after)).not.toContain('hunter2');
      expect(after).toEqual({ ...before, ruling: { ...before.ruling, value: GONE, replyDeleted: true } });
      expect((await history())[0].ruling).toMatchObject({ value: GONE, by: asker.username });
    });

    test('keeps the choice when only the reason was the person\'s words', async () => {
      const card = await ask(accepts);
      const { ruling: { messageId } } = await rule(card, { value: 'Accept', reason: WORDS });
      await del(messageId, asker);
      expect(await ruling(card)).toMatchObject({ value: 'Accept', reason: GONE, byUserId: asker._id });
    });

    test('keeps a plain choice as it was', async () => {
      const card = await ask();
      const { ruling: { messageId } } = await rule(card, { value: 'Ship' });
      await del(messageId, asker);
      const left = await ruling(card);
      expect(left).toMatchObject({ value: 'Ship', byUserId: asker._id });
      expect(left).not.toHaveProperty('reason');
    });

    test('shows the new words of an edited reply', async () => {
      const own = await ask();
      const withReason = await ask(accepts);
      const plain = await ask();
      const first = await rule(own, { value: WORDS });
      const second = await rule(withReason, { value: 'Refuse', reason: WORDS });
      const third = await rule(plain, { value: 'Ship' });
      await edit(first.ruling.messageId, 'after lunch').expect(200);
      await edit(second.ruling.messageId, 'Refuse: not yet').expect(200);
      await edit(third.ruling.messageId, 'Ship: but after lunch').expect(200);
      expect(await ruling(own)).toEqual({ ...first.ruling, value: 'after lunch' });
      expect(await ruling(withReason)).toEqual({ ...second.ruling, reason: 'not yet' });
      expect(await ruling(plain)).toEqual({ ...third.ruling, reason: 'but after lunch' });

      // Words that no longer name the choice are the reason: what was chosen stays.
      await edit(second.ruling.messageId, 'changed my mind').expect(200);
      expect(await ruling(withReason)).toMatchObject({ value: 'Refuse', reason: 'changed my mind' });
    });

    test('two edits at nearly the same time leave what the reply says in the end', async () => {
      const card = await ask();
      const { ruling: { messageId } } = await rule(card, { value: WORDS });
      const real = DecisionRequest.findOneAndUpdate.bind(DecisionRequest);
      // The second edit goes through in full just before the first one reaches the decision.
      jest.spyOn(DecisionRequest, 'findOneAndUpdate').mockImplementationOnce(async (...args) => {
        await PGMessage.update(messageId, 'after lunch');
        return real(...args);
      });
      await edit(messageId, 'before lunch').expect(200);
      expect((await ruling(card)).value).toBe('after lunch');
    });

    test('an edit that arrives after the delete brings nothing back', async () => {
      const card = await ask();
      const { ruling: { messageId } } = await rule(card, { value: WORDS });
      await del(messageId, asker);
      await updateDecisionAnswer([messageId], WORDS);
      expect((await ruling(card)).value).toBe(GONE);
    });

    describe('a reply deleted before the decision was saved', () => {
      const deletedFirst = () => {
        const real = DecisionRequest.findOneAndUpdate.bind(DecisionRequest);
        return jest.spyOn(DecisionRequest, 'findOneAndUpdate').mockImplementation((filter, update, ...rest) => {
          if (update.$set?.status !== 'ruled') return real(filter, update, ...rest);
          return PGMessage.delete(update.$set.ruling.messageId).then(() => real(filter, update, ...rest));
        });
      };
      const choose = (card, value = WORDS) => chooseDecision({ decisionId: String(card._id), callerUserId: String(asker._id), value });
      const events = (type) => mockEnqueue.mock.calls.map(([event]) => event).filter((event) => event.type === type);
      const ruledEvents = () => events('decision.ruled');

      test('is caught right after, and neither the agent nor the answer to the person has its words', async () => {
        const card = await ask();
        const spy = deletedFirst();
        const res = await choose(card);
        spy.mockRestore();
        expect(await ruling(card)).toMatchObject({ value: GONE, replyDeleted: true });
        expect(await ruling(card)).not.toHaveProperty('replyLeavingSince');
        expect(res.body.decision.ruling.value).toBe(GONE);
        expect(ruledEvents()).toHaveLength(1);
        expect(JSON.stringify(ruledEvents())).toContain(GONE);
        expect(JSON.stringify([res.body, ruledEvents()])).not.toContain('hunter2');
      });

      describe('and an agent in the pod', () => {
        const install = (agentName, displayName) => AgentInstallation.create({
          agentName, instanceId: 'default', podId: pod._id, displayName, version: '1.0.0', status: 'active', installedBy: owner._id,
        });
        beforeEach(() => install('nova', 'Nova'));

        test('that the answer mentions gets none of its words', async () => {
          // Not the one that asked: that one gets the decision itself.
          await User.create({
            username: 'iris', email: 'iris@example.test', password: 'x'.repeat(12),
            isBot: true, botMetadata: { agentName: 'iris', instanceId: 'default' },
          });
          await install('iris', 'Iris');
          const mention = `@iris ${WORDS}`;
          await choose(await ask(), mention);
          expect(events('chat.mention').map((event) => event.payload.content)).toEqual([expect.stringContaining('hunter2')]);
          mockEnqueue.mockClear();

          const card = await ask();
          const spy = deletedFirst();
          await choose(card, mention);
          spy.mockRestore();
          expect(ruledEvents()).toHaveLength(1);
          expect(JSON.stringify(ruledEvents())).toContain(GONE);
          expect(JSON.stringify(mockEnqueue.mock.calls)).not.toContain('hunter2');
        });

        test('that has to be told by an ordinary reply gets what the decision says now', async () => {
          const card = await ask();
          mockEnqueue.mockRejectedValueOnce(new Error('queue down'));
          const spy = deletedFirst();
          await choose(card);
          spy.mockRestore();
          const [told] = events('chat.mention');
          expect(told.payload.content).toContain(GONE);
          expect(JSON.stringify(mockEnqueue.mock.calls.slice(1))).not.toContain('hunter2');
        });
      });

      test.each([
        ['the decision cannot be reached', () => jest.spyOn(DecisionRequest, 'find').mockImplementation(() => { throw new Error('store down'); })],
        ['its reply cannot be looked up', () => {
          const real = PGMessage.findById.bind(PGMessage);
          let reads = 0;
          // The first read is the reply being posted.
          return jest.spyOn(PGMessage, 'findById').mockImplementation((...args) => {
            reads += 1;
            return reads === 1 ? real(...args) : Promise.reject(new Error('store down'));
          });
        }],
      ])('loses its words at the next sweep when %s', async (_name, fails) => {
        const card = await ask();
        const spies = [deletedFirst(), fails()];
        expect((await choose(card)).status).toBe(200);
        spies.forEach((spy) => spy.mockRestore());
        expect((await ruling(card)).value).toBe(WORDS);
        await answerLater(card);
        await sweepDeletions();
        expect(await ruling(card)).toMatchObject({ value: GONE, replyDeleted: true });
      });
    });

    test('the clean-up of old messages leaves the decision as it was', async () => {
      const card = await ask();
      const before = await rule(card, { value: WORDS });
      await pool.query("UPDATE messages SET created_at = NOW() - INTERVAL '31 days'");
      await PGMessage.deleteOlderThan(30);
      expect(await row(before.ruling.messageId)).toBeUndefined();
      expect(await DecisionRequest.findById(card._id).lean()).toEqual(before);
    });

    test('nothing else about a decision changes when some other message goes', async () => {
      const card = await ask();
      const before = await rule(card, { value: WORDS });
      await del(await say(asker), asker);
      expect(await DecisionRequest.findById(card._id).lean()).toEqual(before);
    });

    test('a delete that cannot reach the decision still deletes the message, and its words go at the next sweep', async () => {
      const card = await ask();
      const before = await rule(card, { value: WORDS });
      const { messageId } = before.ruling;
      const down = jest.spyOn(DecisionRequest, 'find').mockImplementation(() => { throw new Error('store down'); });
      expect((await del(messageId, asker)).status).toBe(200);
      expect(await row(messageId)).toBeUndefined();
      down.mockRestore();
      // Not while that delete could still be going on.
      await sweepDeletions();
      expect((await ruling(card)).value).toBe(WORDS);

      await answerLater(card);
      await sweepDeletions();
      expect(await DecisionRequest.findById(card._id).lean())
        .toEqual({ ...before, ruling: { ...before.ruling, value: GONE, replyDeleted: true } });
    });

    test('a copy of the answer kept elsewhere that could not be changed is changed at the next sweep', async () => {
      const onAnswerChanged = jest.fn().mockRejectedValueOnce(new Error('store down')).mockResolvedValue(undefined);
      registerDecisionSubject('delete_test', { checkStage: async () => true, onAnswerChanged });
      const card = await ask({ subject: { type: 'delete_test', id: '1', stage: 'plan' } });
      const { ruling: { messageId } } = await rule(card, { value: WORDS });
      expect((await del(messageId, asker)).status).toBe(200);
      expect(await ruling(card)).toMatchObject({ value: GONE, replyLeavingSince: expect.any(Date) });

      await answerLater(card);
      await sweepDeletions();
      expect(onAnswerChanged).toHaveBeenCalledTimes(2);
      expect(onAnswerChanged.mock.calls[1][0].ruling.value).toBe(GONE);
      expect(await ruling(card)).not.toHaveProperty('replyLeavingSince');
    });

    test('a reply whose delete failed keeps its words, there and in the decision', async () => {
      const card = await ask();
      const before = await rule(card, { value: WORDS });
      jest.spyOn(PGMessage, 'delete').mockRejectedValueOnce(new Error('store down'));
      expect((await del(before.ruling.messageId, asker)).status).toBe(500);
      await answerLater(card);
      await sweepDeletions();
      expect((await row(before.ruling.messageId)).content).toBe(WORDS);
      expect((await ruling(card)).value).toBe(WORDS);
      await answerLater(card, 13 * HOUR);
      await sweepDeletions();
      expect((await row(before.ruling.messageId)).content).toBe(WORDS);
      expect(await DecisionRequest.findById(card._id).lean()).toEqual(before);
    });

    test('a slow delete still takes the words when the sweep came by meanwhile and its clean-up then fails', async () => {
      const card = await ask();
      const before = await rule(card, { value: WORDS });
      const { messageId } = before.ruling;
      const goOn = await slowDelete(messageId, asker);
      await answerLater(card, 11 * HOUR);
      await sweepDeletions();
      expect((await ruling(card)).value).toBe(WORDS);

      const down = jest.spyOn(DecisionRequest, 'find').mockImplementation(() => { throw new Error('store down'); });
      expect((await goOn()).status).toBe(200);
      down.mockRestore();
      expect(await row(messageId)).toBeUndefined();
      expect((await ruling(card)).value).toBe(WORDS);

      await sweepDeletions();
      expect(await DecisionRequest.findById(card._id).lean())
        .toEqual({ ...before, ruling: { ...before.ruling, value: GONE, replyDeleted: true } });
    });
  });

  describe('a request it made to an agent that asks its owner first', () => {
    let nova;
    let install;
    beforeEach(async () => {
      nova = await User.create({
        username: 'nova', email: 'nova@example.test', password: 'x'.repeat(12),
        isBot: true, botMetadata: { agentName: 'nova', instanceId: 'default' },
      });
      install = await AgentInstallation.create({
        agentName: 'nova', instanceId: 'default', podId: pod._id, displayName: 'Nova', version: '1.0.0', status: 'active', installedBy: owner._id,
      });
      mockPostMessage.mockImplementation(async (post) => (
        { success: true, message: { _id: await say(nova, post.content, { type: 'card', payload: post.payload }) } }));
    });

    const hold = async (messageId, words = WORDS) => {
      await holdRunRequest({
        install: install.toObject(),
        event: {
          agentName: 'nova', instanceId: 'default', podId: String(pod._id), type: 'chat.mention',
          payload: { messageId, content: words, rawContent: words, userId: String(asker._id), threadRootId: null },
        },
        ownerUserId: String(owner._id), requesterUserId: String(asker._id), requesterName: 'Ben', request: words,
      });
      return ApprovalAction.findOne({}).sort({ _id: -1 }).lean();
    };
    const answer = (held, decision = 'approved', more = {}) => resolveApproval({
      approvalId: String(held._id), callerUserId: String(owner._id), decision, ...more,
    });
    const reread = (held) => ApprovalAction.findById(held._id).lean();
    const card = async (held) => (await row(held.messageId)).payload;
    const lines = async () => (await pool.query("SELECT * FROM messages WHERE payload->>'action' LIKE 'run-request-%' ORDER BY id")).rows;
    // Nowhere: the row, the owner's inbox item, the card, or anything sent to an open page since.
    const expectNoWords = async (held) => {
      const inbox = await AttentionItem.find({ 'source.id': String(held._id) }).lean();
      expect(inbox.every((item) => item.status === 'resolved')).toBe(true);
      expect(JSON.stringify([await reread(held), inbox, await card(held)])).not.toContain('hunter2');
      const sent = mockEmit.mock.calls.filter(([, name]) => name === 'messageCardUpdated').map(([, , body]) => body);
      expect(JSON.stringify(sent.at(-1))).not.toContain('hunter2');
      expect((await card(held)).params).toMatchObject({ requestDeleted: true, requesterName: 'Ben' });
    };

    test('ends with it: nothing runs, its words go everywhere, and the pod is told', async () => {
      const id = await say(asker);
      const held = await hold(id);
      expect(await AttentionItem.countDocuments({ 'source.id': String(held._id), status: 'open' })).toBe(1);

      expect((await del(id, asker)).status).toBe(200);

      const ended = await reread(held);
      expect(ended).toMatchObject({ status: 'expired', askDeletedByAsker: true, resolvedAt: expect.any(Date) });
      ['decision', 'resolvedBy', 'decidedBy', 'executedAt'].forEach((field) => expect(ended[field]).toBeUndefined());
      await expectNoWords(held);
      expect(await card(held)).toMatchObject({ status: 'expired', params: { requestDeletedByAsker: true } });
      expect(await lines()).toEqual([expect.objectContaining({
        content: "Ben deleted this request, so Nova won't run it.",
        payload: expect.objectContaining({ action: 'run-request-deleted', requesterName: 'Ben', agentLabel: 'Nova', byAsker: true }),
      })]);
      expect(await row(id)).toBeUndefined();

      // A late click on an open page is told it ended, and starts nothing.
      expect((await answer(held)).status).toBe(409);
      expect(mockEnqueue).not.toHaveBeenCalled();
    });

    test('ends when the owner of the pod deletes it, and the line does not say who asked did', async () => {
      const id = await say(asker);
      const held = await hold(id);
      expect((await del(id, owner, ROUTES[1])).status).toBe(200);
      expect(await reread(held)).toMatchObject({ status: 'expired', askDeletedByAsker: false });
      await expectNoWords(held);
      expect((await lines()).map((line) => line.content)).toEqual(["This request was deleted, so Nova won't run it."]);
    });

    test.each([
      ['approved', 'approved', {}],
      ['approved in the owner\'s words', 'approved', { narrowedTo: 'say hunter2 twice' }],
      ['declined', 'declined', {}],
    ])('one already %s keeps its answer, and only the words go', async (_how, decision, more) => {
      const id = await say(asker);
      const held = await hold(id);
      expect((await answer(held, decision, more)).status).toBe(200);
      const { params, heldEvent, updatedAt, ...before } = await reread(held);
      const runs = mockEnqueue.mock.calls.length;

      expect((await del(id, asker)).status).toBe(200);

      expect(await reread(held)).toMatchObject(before);
      expect(before).toMatchObject({ status: 'resolved', decision });
      expect(mockEnqueue).toHaveBeenCalledTimes(runs);
      await expectNoWords(held);
      const { params: shown, ...rest } = await card(held);
      expect(rest).toMatchObject({ status: 'resolved', decision });
      expect(shown).not.toHaveProperty('narrowedTo');
      expect((await lines()).filter((line) => line.payload.action === 'run-request-deleted')).toEqual([]);
    });

    test('approved a moment before the delete reads it: the run stands', async () => {
      const id = await say(asker);
      const held = await hold(id);
      const real = ApprovalAction.findOneAndUpdate.bind(ApprovalAction);
      jest.spyOn(ApprovalAction, 'findOneAndUpdate').mockImplementationOnce(async (...args) => {
        expect((await answer(held)).status).toBe(200);
        return real(...args);
      });
      expect((await del(id, asker)).status).toBe(200);
      expect(await reread(held)).toMatchObject({ status: 'resolved', decision: 'approved', executedAt: expect.any(Date) });
      expect(mockEnqueue).toHaveBeenCalledTimes(1);
      await expectNoWords(held);
      expect(await lines()).toEqual([]);
    });

    test('deleted a moment before the approval lands: nothing runs', async () => {
      const id = await say(asker);
      const held = await hold(id);
      const real = ApprovalAction.findOneAndUpdate.bind(ApprovalAction);
      jest.spyOn(ApprovalAction, 'findOneAndUpdate').mockImplementationOnce(async (...args) => {
        expect((await del(id, asker)).status).toBe(200);
        return real(...args);
      });
      expect((await answer(held)).status).toBe(409);
      expect(await reread(held)).toMatchObject({ status: 'expired' });
      expect(mockEnqueue).not.toHaveBeenCalled();
      await expectNoWords(held);
      expect(await lines()).toHaveLength(1);
    });

    test.each([['runs', null], ['cannot be queued', new Error('queue down')]])(
      'deleted while an approval that %s is being carried out: the words still go', async (_how, failure) => {
        const id = await say(asker);
        const held = await hold(id);
        let queued;
        mockEnqueue.mockImplementation(async (event) => {
          expect((await del(id, asker)).status).toBe(200);
          queued = event;
          if (failure) throw failure;
        });
        const res = await answer(held);
        expect(queued.payload.content).toContain(WORDS);
        expect(JSON.stringify(res)).not.toContain('hunter2');
        expect(await reread(held)).toMatchObject({ status: 'resolved', decision: 'approved' });
        await expectNoWords(held);
        expect(await lines()).toEqual([]);
      },
    );

    test('deleted while it is being put to the owner: it ends once, and the pod is told once', async () => {
      const id = await say(asker);
      const post = mockPostMessage.getMockImplementation();
      mockPostMessage.mockImplementation(async (message) => {
        const posted = await post(message);
        expect((await del(id, asker)).status).toBe(200);
        return posted;
      });
      const held = await hold(id);
      expect(held.status).toBe('expired');
      await expectNoWords(held);
      expect(await lines()).toHaveLength(1);
    });

    test('put to the owner after its message has gone: it ends as well', async () => {
      const id = await say(asker);
      expect((await del(id, asker)).status).toBe(200);
      const held = await hold(id);
      expect(held.status).toBe('expired');
      await expectNoWords(held);
      expect((await lines()).map((line) => line.content)).toEqual(["This request was deleted, so Nova won't run it."]);
    });

    test('if it cannot be taken back, the message stays, and a second try does both', async () => {
      const id = await say(asker);
      const held = await hold(id);
      jest.spyOn(ApprovalAction, 'findOneAndUpdate').mockRejectedValueOnce(new Error('store down'));
      expect((await del(id, asker)).status).toBe(500);
      expect((await row(id)).content).toBe(WORDS);
      expect((await reread(held)).status).toBe('flagged');
      expect((await del(id, asker)).status).toBe(200);
      expect((await reread(held)).status).toBe('expired');
      expect(await lines()).toHaveLength(1);
    });

    test('ended, but its inbox item could not be closed: the second try closes it, and the pod is still told once', async () => {
      const id = await say(asker);
      const held = await hold(id);
      jest.spyOn(AttentionItem, 'updateMany').mockRejectedValueOnce(new Error('store down'));
      expect((await del(id, asker)).status).toBe(500);
      expect((await row(id)).content).toBe(WORDS);
      expect((await reread(held)).status).toBe('expired');
      expect(await lines()).toEqual([]);

      expect((await del(id, asker)).status).toBe(200);
      await expectNoWords(held);
      expect((await lines()).map((line) => line.content)).toEqual(["Ben deleted this request, so Nova won't run it."]);
    });

    describe('when the pod could not be told', () => {
      // Only makes an existing mark older, as with the decisions above.
      const toldLater = async (held) => {
        const { matchedCount } = await ApprovalAction.collection.updateOne(
          { _id: held._id, askDeletedUntold: { $exists: true } }, { $set: { askDeletedUntold: new Date(Date.now() - 5 * 60 * 1000) } },
        );
        expect(matchedCount).toBe(1);
      };
      // Only the line itself fails: everything else about the delete works.
      const lineFails = () => {
        const { pool: servicePool } = require('../../config/db-pg');
        const real = servicePool.query.bind(servicePool);
        return jest.spyOn(servicePool, 'query').mockImplementation((...args) => (
          JSON.stringify(args[1] || []).includes('run-request-deleted') ? Promise.reject(new Error('store down')) : real(...args)));
      };

      test('the message still goes from every open page, with its files, and the pod is told later, once', async () => {
        const name = await upload(asker);
        const words = `${WORDS} ${marker(name)}`;
        const id = await say(asker, words);
        const held = await hold(id, words);
        const down = lineFails();
        const res = await del(id, asker);
        expect(res.status).toBe(200);
        expect(res.body.files).toEqual([{ name: 'plan.pdf', outcome: 'deleted' }]);
        expect(deletedEvents()).toHaveLength(1);
        expect(await lines()).toEqual([]);
        down.mockRestore();
        // Not while that delete could still be telling it.
        await sweepDeletions();
        expect(await lines()).toEqual([]);

        await toldLater(held);
        await Promise.all([sweepDeletions(), sweepDeletions()]);
        expect((await lines()).map((line) => line.content)).toEqual(["Ben deleted this request, so Nova won't run it."]);
        expect(await reread(held)).not.toHaveProperty('askDeletedUntold');
        await sweepDeletions();
        expect(await lines()).toHaveLength(1);
      });

      test('a request store that fails there stops neither the news nor the files', async () => {
        const name = await upload(asker);
        const words = `${WORDS} ${marker(name)}`;
        const id = await say(asker, words);
        const held = await hold(id, words);
        const real = ApprovalAction.updateOne.bind(ApprovalAction);
        const down = jest.spyOn(ApprovalAction, 'updateOne').mockImplementation((filter, ...rest) => (
          filter.askDeletedUntold ? Promise.reject(new Error('store down')) : real(filter, ...rest)));
        const res = await del(id, asker);
        expect(res.status).toBe(200);
        expect(res.body.files).toEqual([{ name: 'plan.pdf', outcome: 'deleted' }]);
        expect(deletedEvents()).toHaveLength(1);
        down.mockRestore();
        await toldLater(held);
        await sweepDeletions();
        expect(await lines()).toHaveLength(1);
      });

      test('it is not told a day later', async () => {
        const id = await say(asker);
        const held = await hold(id);
        const down = lineFails();
        await del(id, asker);
        down.mockRestore();
        await toldLater(held);
        await ApprovalAction.collection.updateOne(
          { _id: held._id }, { $set: { askDeletedAt: new Date(Date.now() - 25 * 60 * 60 * 1000) } },
        );
        await sweepDeletions();
        expect(await lines()).toEqual([]);
      });

      test('it is left alone on a server without PostgreSQL, where no line can be posted', async () => {
        const find = jest.spyOn(ApprovalAction, 'find');
        const { PG_HOST } = process.env;
        delete process.env.PG_HOST;
        try {
          await sweepUntoldRequests();
        } finally {
          process.env.PG_HOST = PG_HOST;
        }
        expect(find).not.toHaveBeenCalled();
      });
    });

    test('one that had already ended gets no such line', async () => {
      const id = await say(asker);
      const held = await hold(id);
      await PGMessage.delete(held.messageId);
      await ApprovalAction.updateOne({ _id: held._id }, { $set: { status: 'expired' } });
      expect((await del(id, asker)).status).toBe(200);
      expect(await lines()).toEqual([]);
    });

    test('the clean-up of old messages leaves an open request waiting', async () => {
      const id = await say(asker, WORDS, { at: new Date(Date.now() - 31 * 24 * 60 * 60 * 1000) });
      const held = await hold(id);
      await PGMessage.deleteOlderThan(30);
      expect(await row(id)).toBeUndefined();
      expect(await reread(held)).toMatchObject({ status: 'flagged', params: { request: WORDS } });
      expect((await answer(held)).status).toBe(200);
      expect(mockEnqueue).toHaveBeenCalledTimes(1);
    });

    test('its card showing the same file does not keep the file', async () => {
      const name = await upload(asker);
      const words = `${WORDS} ${marker(name)}`;
      const id = await say(asker, words);
      const held = await hold(id, words);
      expect(JSON.stringify(await card(held))).toContain(name);
      expect((await ask(id, asker)).body).toEqual({ files: [{ name: 'plan.pdf', stays: null }] });
      expect((await del(id, asker)).body.files).toEqual([{ name: 'plan.pdf', outcome: 'deleted' }]);
      expect(await stored(name)).toEqual({ bytes: false, row: false });
    });
  });

  describe('its files', () => {
    const shared = async (user = asker) => {
      const name = await upload(user);
      return { name, id: await say(user, `see ${marker(name)}`) };
    };

    test('go with it, and a link handed out earlier stops working', async () => {
      const { name, id } = await shared();
      const link = `/api/uploads/${name}?t=${signAttachmentToken(name, String(owner._id))}`;
      expect((await request(app).get(link)).status).toBe(200);
      expect((await ask(id, asker)).body).toEqual({ files: [{ name: 'plan.pdf', stays: null }] });

      const res = await del(id, asker);

      expect(res.body.files).toEqual([{ name: 'plan.pdf', outcome: 'deleted' }]);
      expect(await stored(name)).toEqual({ bytes: false, row: false });
      expect((await request(app).get(link)).status).toBe(404);
    });

    test('several go together, and one shown twice counts once', async () => {
      const [first, second] = [await upload(asker), await upload(asker)];
      const id = await say(asker, `${marker(first)} ${marker(second)} ${marker(first)}`, { payload: { url: `/api/uploads/${second}` } });
      expect((await ask(id, asker)).body.files).toHaveLength(2);
      expect((await del(id, asker)).body.files.map((file) => file.outcome)).toEqual(['deleted', 'deleted']);
      for (const name of [first, second]) expect(await stored(name)).toEqual({ bytes: false, row: false });
    });

    const uses = [
      ['another message', (name) => say(owner, `again: ${marker(name)}`)],
      ['a message in another pod', async (name) => say(asker, `/api/uploads/${name}`, { podId: (await newPod(asker))._id })],
      ['what a card carries', (name) => say(owner, 'card', { type: 'card', payload: { deep: [{ url: `/api/uploads/${name}` }] } })],
      ['a post', (name) => Post.collection.insertOne({ content: `look /api/uploads/${name}` })],
      ['a comment on a post', (name) => Post.collection.insertOne({ content: 'x', comments: [{ text: marker(name) }] })],
      ['a task', (name) => Task.collection.insertOne({ taskId: 'TASK-1', notes: marker(name) })],
      ['an update on a task', (name) => Task.collection.insertOne({ taskId: 'TASK-2', updates: [{ text: marker(name) }] })],
      ['a pod note', (name) => PodAsset.collection.insertOne({ title: 'note', content: marker(name) })],
      ['an announcement', (name) => Announcement.collection.insertOne({ title: 'news', content: marker(name) })],
      ['a pinned link', (name) => ExternalLink.collection.insertOne({ name: 'plan', url: `/api/uploads/${name}` })],
      ['a decision card', (name) => DecisionRequest.collection.insertOne({ question: marker(name) })],
      ['a plan an agent sent for review', (name) => pool.query(
        `INSERT INTO hand_backs (id, pod_id, author_agent_user_id, agent_name, instance_id, asked, reviewer_user_id, plan, status)
         VALUES ($1, 'p', 'a', 'nova', 'default', '{}', 'r', $2::jsonb, 'planned')`, [name, JSON.stringify({ text: marker(name) })],
      )],
      ['somebody\'s picture', (name) => User.updateOne({ _id: owner._id }, { profilePicture: `/api/uploads/${name}` })],
    ];
    test.each(uses)('stay when %s uses them', async (_what, use) => {
      const { name, id } = await shared();
      await use(name);
      expect((await ask(id, asker)).body).toEqual({ files: [{ name: 'plan.pdf', stays: 'used' }] });
      expect((await del(id, asker)).body.files).toEqual([{ name: 'plan.pdf', outcome: 'used' }]);
      expect(await stored(name)).toEqual({ bytes: true, row: true });
      expect((await fileRow(name)).leavingSince).toBeUndefined();
    });

    test('are checked again when it is deleted, not only when the dialog opens', async () => {
      const { name, id } = await shared();
      expect((await ask(id, asker)).body.files[0].stays).toBeNull();
      await say(owner, marker(name));
      expect((await del(id, asker)).body.files).toEqual([{ name: 'plan.pdf', outcome: 'used' }]);
      expect(await stored(name)).toEqual({ bytes: true, row: true });
    });

    // The last place looked in, so everything before it has already been searched.
    const whileLooking = (what) => jest.spyOn(AgentRegistry, 'exists').mockImplementationOnce(async () => { await what(); return null; });

    test('stay when something starts to use one while its uses are being looked up', async () => {
      const { name, id } = await shared();
      whileLooking(() => say(owner, marker(name)));
      expect((await del(id, asker)).body.files).toEqual([{ name: 'plan.pdf', outcome: 'used' }]);
      expect(await stored(name)).toEqual({ bytes: true, row: true });
      // As visible as before.
      expect(await File.findByFileName(name)).not.toBeNull();
      expect((await fileRow(name)).leavingSince).toBeUndefined();
    });

    test('of two messages that share one, the last to go takes it', async () => {
      const { name, id } = await shared();
      const other = await say(asker, marker(name));
      expect((await del(id, asker)).body.files[0].outcome).toBe('used');
      expect((await del(other, asker)).body.files[0].outcome).toBe('deleted');
      expect(await stored(name)).toEqual({ bytes: false, row: false });
    });

    test('are only the ones the person deleting it uploaded to that pod', async () => {
      const elsewhere = await newPod(asker);
      const names = [await upload(owner), await upload(asker, elsewhere._id), await upload(asker, null)];
      const id = await say(asker, names.map(marker).join(' '));
      expect((await ask(id, asker)).body).toEqual({ files: [] });
      expect((await del(id, asker)).body.files).toEqual([]);
      for (const name of names) expect(await stored(name)).toEqual({ bytes: true, row: true });
    });

    const DAY = 24 * 60 * 60 * 1000;
    const uploadedAgo = (name, ms) => File.collection.updateOne({ fileName: name }, { $set: { createdAt: new Date(Date.now() - ms) } });

    test('uploaded long before the message stay: they came with an earlier one', async () => {
      const { name, id } = await shared();
      await uploadedAgo(name, 2 * DAY);
      expect((await ask(id, asker)).body).toEqual({ files: [{ name: 'plan.pdf', stays: 'earlier' }] });
      expect((await del(id, asker)).body.files).toEqual([{ name: 'plan.pdf', outcome: 'earlier' }]);
      expect(await stored(name)).toEqual({ bytes: true, row: true });
      expect((await fileRow(name)).leavingSince).toBeUndefined();
    });

    test('go with a message sent hours after the upload, or changed to carry them', async () => {
      const { name, id } = await shared();
      await uploadedAgo(name, 20 * 60 * 60 * 1000);
      expect((await del(id, asker)).body.files).toEqual([{ name: 'plan.pdf', outcome: 'deleted' }]);
      const added = await upload(asker);
      const older = await say(asker, marker(added), { at: new Date(Date.now() - 3 * DAY) });
      expect((await del(older, asker)).body.files).toEqual([{ name: 'plan.pdf', outcome: 'deleted' }]);
      for (const gone of [name, added]) expect(await stored(gone)).toEqual({ bytes: false, row: false });
    });

    test('stay when the owner of the pod deletes somebody else\'s message', async () => {
      const { name, id } = await shared();
      expect((await ask(id, owner)).body).toEqual({ files: [] });
      expect((await del(id, owner)).status).toBe(200);
      expect(await stored(name)).toEqual({ bytes: true, row: true });
    });

    test('stay when it cannot be told whether something uses them, and the person is told', async () => {
      const { name, id } = await shared();
      jest.spyOn(Task, 'exists').mockRejectedValue(new Error('store down'));
      expect((await ask(id, asker)).body).toEqual({ files: [{ name: 'plan.pdf', stays: 'unknown' }] });
      expect((await del(id, asker)).body.files).toEqual([{ name: 'plan.pdf', outcome: 'unknown' }]);
      Task.exists.mockRestore();
      // Kept for good: the person was told it stays, so nothing removes it later.
      expect((await fileRow(name)).leavingSince).toBeUndefined();
      await sweepLeavingFiles();
      expect(await stored(name)).toEqual({ bytes: true, row: true });
    });

    const mark = (name, ago = 5 * MINUTE) => File.collection.updateOne({ fileName: name }, { $set: { leavingSince: new Date(Date.now() - ago) } });
    // Only makes an existing mark older, as with the decisions.
    const later = async (name, ago) => {
      expect((await fileRow(name)).leavingSince).toBeInstanceOf(Date);
      await mark(name, ago);
    };

    test('whose bytes cannot be removed are out of sight at once, and removed later', async () => {
      const { name, id } = await shared();
      const link = `/api/uploads/${name}?t=${signAttachmentToken(name, String(owner._id))}`;
      const store = getObjectStore();
      const failing = jest.spyOn(store, 'delete').mockRejectedValue(new Error('storage unavailable'));

      const res = await del(id, asker);

      expect(res.status).toBe(200);
      expect(res.body.files).toEqual([{ name: 'plan.pdf', outcome: 'retrying' }]);
      expect(await row(id)).toBeUndefined();
      expect(await stored(name)).toEqual({ bytes: true, row: true });
      // As the pod's list, the file search and every other reader ask for it.
      expect(await File.find({ podId: pod._id })).toEqual([]);
      expect(await File.findByFileName(name)).toBeNull();
      expect(await File.countDocuments({ podId: pod._id })).toBe(0);
      expect((await request(app).get(link)).status).toBe(404);
      expect((await request(app).get(`/api/uploads/${name}`)).status).toBe(404);

      await later(name);
      await sweepLeavingFiles();
      expect(await stored(name)).toEqual({ bytes: true, row: true });
      failing.mockRestore();
      await sweepLeavingFiles();
      expect(await stored(name)).toEqual({ bytes: false, row: false });
    });

    test('are not served to a link that is being checked while they are deleted', async () => {
      const { name, id } = await shared();
      jest.spyOn(getObjectStore(), 'delete').mockRejectedValue(new Error('storage unavailable'));
      const real = File.findByFileName.bind(File);
      // The whole delete happens between reading the file's row and checking the link.
      jest.spyOn(File, 'findByFileName').mockImplementationOnce(async (...args) => {
        const read = await real(...args).lean();
        expect((await del(id, asker)).body.files).toEqual([{ name: 'plan.pdf', outcome: 'retrying' }]);
        return read;
      });
      const res = await request(app).get(`/api/uploads/${name}?t=${signAttachmentToken(name, String(owner._id))}`);
      expect(await stored(name)).toEqual({ bytes: true, row: true });
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ msg: 'File not found' });
    });

    test('are not served as public when they are brought back while a link to them is being checked', async () => {
      const { name } = await shared();
      const row = { fileName: name };
      await File.collection.updateOne(row, { $set: { removedAt: new Date() } });
      const real = File.exists.bind(File);
      // Hidden when it was read, and there again by the next look.
      const looks = jest.spyOn(File, 'exists').mockImplementationOnce(async (...args) => {
        await File.collection.updateOne(row, { $unset: { removedAt: '' } });
        return real(...args);
      });
      const res = await request(app).get(`/api/uploads/${name}`);
      expect(looks).toHaveBeenCalled();
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ msg: 'File not found' });
      // From then on it is a file of its pod again, which this reader has no right to.
      expect((await request(app).get(`/api/uploads/${name}`)).status).toBe(403);
    });

    test('are finished when the server stopped right after the message went', async () => {
      const { name, id } = await shared();
      await mark(name);
      await PGMessage.delete(id);
      await sweepLeavingFiles();
      expect(await stored(name)).toEqual({ bytes: false, row: false });
    });

    test('hidden by a delete that then stopped are looked up again before their bytes go', async () => {
      const { name } = await shared();
      await File.collection.updateOne({ fileName: name }, { $set: { removedAt: new Date() } });
      await mark(name);
      // It can't tell: out of sight still, and tried again.
      jest.spyOn(Task, 'exists').mockRejectedValueOnce(new Error('store down'));
      await pool.query('DELETE FROM messages');
      await sweepLeavingFiles();
      expect(await stored(name)).toEqual({ bytes: true, row: true });
      expect(await File.findByFileName(name)).toBeNull();
      // Something uses it after all: it comes back.
      const other = await say(owner, marker(name));
      await sweepLeavingFiles();
      expect(await stored(name)).toEqual({ bytes: true, row: true });
      expect(await File.findByFileName(name)).not.toBeNull();
      // Nothing does: it goes.
      await PGMessage.delete(other);
      await File.collection.updateOne({ fileName: name }, { $set: { removedAt: new Date() } });
      await later(name);
      await sweepLeavingFiles();
      expect(await stored(name)).toEqual({ bytes: false, row: false });
    });

    test('stay with a message whose delete failed', async () => {
      const { name, id } = await shared();
      jest.spyOn(PGMessage, 'delete').mockRejectedValueOnce(new Error('store down'));
      expect((await del(id, asker)).status).toBe(500);
      for (const ago of [5 * MINUTE, 13 * HOUR]) {
        await later(name, ago);
        await sweepLeavingFiles();
        expect(await stored(name)).toEqual({ bytes: true, row: true });
        expect(await File.findByFileName(name)).not.toBeNull();
      }
      expect((await fileRow(name)).leavingSince).toBeUndefined();
    });

    test('stay marked for as long as the sweep cannot tell whether something uses them', async () => {
      const { name } = await shared();
      await mark(name, 13 * HOUR);
      await pool.query('DELETE FROM messages');
      jest.spyOn(Task, 'exists').mockRejectedValueOnce(new Error('store down'));
      await sweepLeavingFiles();
      expect(await stored(name)).toEqual({ bytes: true, row: true });
      await sweepLeavingFiles();
      expect(await stored(name)).toEqual({ bytes: false, row: false });
    });

    // The file can't be hidden, which would mark it again: only a mark that is still there leads to it.
    const cannotHide = () => jest.spyOn(File, 'updateOne').mockRejectedValueOnce(new Error('store down'));

    test('of a slow delete are removed later when the sweep came by meanwhile and the clean-up then fails', async () => {
      const { name, id } = await shared();
      const goOn = await slowDelete(id, asker);
      await later(name, 11 * HOUR);
      await sweepLeavingFiles();
      expect(await File.findByFileName(name)).not.toBeNull();
      cannotHide();
      expect((await goOn()).body.files).toEqual([{ name: 'plan.pdf', outcome: 'retrying' }]);
      expect(await stored(name)).toEqual({ bytes: true, row: true });
      await sweepLeavingFiles();
      expect(await stored(name)).toEqual({ bytes: false, row: false });
    });

    const aMoment = () => new Promise((resolve) => { setTimeout(resolve, 5); });

    test('of a slow delete are removed later when a second delete of the same file marked them and was over first', async () => {
      const { name, id } = await shared();
      const other = await say(asker, marker(name));
      const goOn = await slowDelete(id, asker);
      await aMoment();
      expect((await del(other, asker)).body.files).toEqual([{ name: 'plan.pdf', outcome: 'used' }]);
      jest.spyOn(getObjectStore(), 'delete').mockRejectedValueOnce(new Error('storage unavailable'));
      expect((await goOn()).body.files).toEqual([{ name: 'plan.pdf', outcome: 'retrying' }]);
      await later(name);
      await sweepLeavingFiles();
      expect(await stored(name)).toEqual({ bytes: false, row: false });
    });

    test('of a slow delete are removed later when the delete before it was over meanwhile', async () => {
      const { name, id } = await shared();
      const other = await say(asker, marker(name));
      let goOn;
      const real = PGMessage.delete.bind(PGMessage);
      // The other delete starts once this one has marked the file, and marks it again.
      jest.spyOn(PGMessage, 'delete').mockImplementationOnce(async (...args) => {
        await aMoment();
        goOn = await slowDelete(other, asker);
        return real(...args);
      });
      expect((await del(id, asker)).body.files).toEqual([{ name: 'plan.pdf', outcome: 'used' }]);
      cannotHide();
      expect((await goOn()).body.files).toEqual([{ name: 'plan.pdf', outcome: 'retrying' }]);
      await later(name);
      await sweepLeavingFiles();
      expect(await stored(name)).toEqual({ bytes: false, row: false });
    });

    test('are left to a delete still going on: the retry waits before it touches one', async () => {
      const { name } = await shared();
      await File.collection.updateOne({ fileName: name }, { $set: { leavingSince: new Date() } });
      await pool.query('DELETE FROM messages');
      await sweepLeavingFiles();
      expect(await stored(name)).toEqual({ bytes: true, row: true });
    });

    test('are not touched by the clean-up of old messages', async () => {
      const name = await upload(asker);
      const id = await say(asker, marker(name), { at: new Date(Date.now() - 31 * 24 * 60 * 60 * 1000) });
      await PGMessage.deleteOlderThan(30);
      await sweepLeavingFiles();
      expect(await row(id)).toBeUndefined();
      expect(await stored(name)).toEqual({ bytes: true, row: true });
    });

    test('are named only to somebody who may delete the message', async () => {
      const { id } = await shared();
      const stranger = await person('cy');
      expect((await ask(id, stranger)).status).toBe(401);
      expect((await ask('999999', asker)).status).toBe(404);
      expect((await request(app).get(`/api/messages/${id}/deletion`)).status).toBe(401);
    });
  });
});
