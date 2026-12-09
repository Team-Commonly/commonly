/**
 * F655: nobody approves their own agent's work on an approval card.
 *
 * An approval card is a hand-back plan or result card, or a card asked with
 * `independentReview: true`. On one, an owner of the asking agent (its
 * installer in this pod, or its ownerUserId) can't rule, unless every person
 * in the pod is an owner (a solo pod, a 1:1 room). Advisory cards are
 * unchanged: an owner may answer their own agent's question.
 *
 * Real Mongo (users, pods, installs, cards, attention rows) and the real
 * routes and auth middleware. The message store is stubbed at its edges
 * (the posted card, the ruling reply), and the hand_backs table is the
 * shipped migration on pg-mem.
 */
jest.mock('../../config/db-pg', () => {
  // eslint-disable-next-line global-require
  const { newDb } = require('pg-mem');
  const { Pool } = newDb().adapters.createPg();
  return { pool: new Pool() };
});
// Plain functions, not jest.fn(): the config's restoreMocks resets mocks before each test.
const mockEmails = [];
jest.mock('../../services/needsYouEmailService', () => ({
  sendNeedsYouEmail: async (item) => { mockEmails.push(String(item.recipientUserId)); },
}));
jest.mock('../../services/messageAgentDeliveryService', () => ({
  deliverMessageToAgents: async () => ({}),
}));
jest.mock('../../config/socket', () => ({ getIO: () => null }));

const fs = require('fs');
const path = require('path');
const express = require('express');
const mongoose = require('mongoose');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const { pool } = require('../../config/db-pg');
const User = require('../../models/User');
const Pod = require('../../models/Pod');
const DecisionRequest = require('../../models/DecisionRequest');
const AttentionItem = require('../../models/AttentionItem');
const AgentEvent = require('../../models/AgentEvent');
const { AgentInstallation } = require('../../models/AgentRegistry');
const AgentMessageService = require('../../services/agentMessageService');
const AgentIdentityService = require('../../services/agentIdentityService');
const PGMessage = require('../../models/pg/Message');
const PGPod = require('../../models/pg/Pod');
const decisions = require('../../services/decisionRequestService');
const { hash } = require('../../utils/secret');
const { setupMongoDb, closeMongoDb, clearMongoDb } = require('../utils/testUtils');

// 0041 (F765) adds the work snapshot columns the hand-back writes clear.
const MIGRATION = ['0029_hand_backs.sql', '0041_hand_back_work_snapshot.sql']
  .map((file) => fs.readFileSync(path.join(__dirname, '../../config/migrations', file), 'utf8')).join('\n');

describe('nobody approves their own agent\'s work (F655)', () => {
  let app;
  let seq = 0;
  let messageSeq = 7000;

  beforeAll(async () => {
    await setupMongoDb();
    await pool.query(MIGRATION);
    app = express();
    app.use(express.json());
    app.use('/api/agents/runtime', require('../../routes/agentsRuntime'));
    app.use('/api/activity', require('../../routes/activity'));
    app.use('/api/pods', require('../../routes/handBacks').podHandBacksRouter);
    app.use('/api/hand-backs', require('../../routes/handBacks'));
    require('../../services/handBackService').registerHandBackSubject();
  });
  afterAll(async () => { await closeMongoDb(); });
  beforeEach(() => {
    mockEmails.length = 0;
    // The message store's edges: the card's own message, and the ruling reply.
    jest.spyOn(AgentMessageService, 'postMessage').mockImplementation(async () => {
      messageSeq += 1;
      return { success: true, message: { _id: String(messageSeq) } };
    });
    jest.spyOn(PGPod, 'findById').mockImplementation(async (id) => ({ id }));
    jest.spyOn(PGMessage, 'create').mockImplementation(async (podId, userId, content) => {
      messageSeq += 1;
      return { id: messageSeq, content };
    });
    jest.spyOn(PGMessage, 'findById').mockImplementation(async (id) => ({ id, content: 'ruling' }));
  });
  afterEach(async () => {
    await clearMongoDb();
    await pool.query('DELETE FROM hand_backs');
  });

  const person = async (name) => {
    seq += 1;
    return User.create({ username: `${name}-${seq}`, email: `${name}-${seq}@example.com`, password: 'unused' });
  };
  const jwtFor = (user) => jwt.sign({ id: String(user._id) }, process.env.JWT_SECRET);
  const agent = async (name, { ownerUserId, instanceId = 'default', username, metaName = name } = {}) => {
    seq += 1;
    const raw = `cm_agent_${String(seq).padStart(4, '0')}${'e'.repeat(60)}`;
    const bot = await User.create({
      username: username || `bot${seq}${name}`, email: `bot${seq}${name}@agents.example.com`, password: 'unused', isBot: true,
      botMetadata: { agentName: metaName, instanceId, ...(ownerUserId ? { ownerUserId: String(ownerUserId) } : {}) },
      agentRuntimeTokens: [{ tokenHash: hash(raw), label: 'test', createdAt: new Date() }],
    });
    return { bot, raw };
  };
  const install = (name, pod, installedBy, instanceId = 'default') => AgentInstallation.create({
    agentName: name, instanceId, podId: pod._id, installedBy, version: '1.0.0', status: 'active',
  });

  /** alice installed claude; bob and carol are teammates. */
  const teamPod = async ({ withCarol = true, ownerUserId } = {}) => {
    const alice = await person('alice');
    const bob = await person('bob');
    const carol = withCarol ? await person('carol') : null;
    const claude = await agent('claude', ownerUserId ? { ownerUserId } : {});
    const pod = await Pod.create({
      name: `Team ${seq}`, type: 'team', createdBy: alice._id,
      members: [alice._id, bob._id, ...(carol ? [carol._id] : []), claude.bot._id],
    });
    await install('claude', pod, alice._id);
    return { alice, bob, carol, claude, pod };
  };
  const soloPod = async () => {
    const alice = await person('alice');
    const claude = await agent('claude');
    const pod = await Pod.create({
      name: `Solo ${seq}`, type: 'team', createdBy: alice._id, members: [alice._id, claude.bot._id],
    });
    await install('claude', pod, alice._id);
    return { alice, claude, pod };
  };

  const ask = (claude, pod, body = {}) => request(app)
    .post('/api/agents/runtime/decisions')
    .set('Authorization', `Bearer ${claude.raw}`)
    .send({
      podId: String(pod._id),
      decisionClass: 'implementation',
      title: `Ship it? ${messageSeq}`,
      question: `Is the migration ready to merge? ${messageSeq}`,
      options: [{ label: 'Merge' }, { label: 'Hold' }],
      ...body,
    });
  const choose = (user, decisionId, body = { value: 'Merge' }) => request(app)
    .post(`/api/activity/decisions/${decisionId}/choose`)
    .set('Authorization', `Bearer ${jwtFor(user)}`)
    .send(body);
  const closeCard = (user, decisionId) => request(app)
    .post(`/api/activity/decisions/${decisionId}/close`)
    .set('Authorization', `Bearer ${jwtFor(user)}`)
    .send({});
  const rowsFor = async (decisionId) => (await AttentionItem.find({
    'source.type': 'decision_request', 'source.id': String(decisionId),
  }).lean()).map((row) => String(row.recipientUserId)).sort();
  const sorted = (...users) => users.map((user) => String(user._id)).sort();

  describe('who may rule', () => {
    test('a hand-back plan card refuses the agent\'s owner with owner_cannot_rule; the reviewer rules', async () => {
      const { alice, bob, claude, pod } = await teamPod();
      const sent = await request(app).post(`/api/agents/runtime/pods/${pod._id}/hand-backs`)
        .set('Authorization', `Bearer ${claude.raw}`)
        .send({ reviewerUserId: String(bob._id), asked: { text: 'Fix the login flake' }, plan: 'Pin the clock.' });
      expect(sent.status).toBe(201);
      const card = await DecisionRequest.findOne({ 'subject.type': 'hand_back' }).lean();
      // The owners are stamped on the card when it is asked.
      expect(card.independentReview).toBe(true);
      expect(String(card.owners.installedBy)).toBe(String(alice._id));

      const refused = await choose(alice, card._id, { value: 'Accept', reason: 'looks fine' });
      expect(refused.status).toBe(403);
      expect(refused.body.code).toBe('owner_cannot_rule');
      expect(JSON.stringify(refused.body)).not.toContain(String(bob._id));
      expect((await DecisionRequest.findById(card._id).lean()).status).toBe('pending');

      const ruled = await choose(bob, card._id, { value: 'Accept', reason: 'plan covers it' });
      expect(ruled.status).toBe(200);
    });

    test('a reviewer who became an owner after the plan gets reviewer_ineligible on the result, and the hand-back is put back', async () => {
      const { bob, claude, pod } = await teamPod();
      const sent = await request(app).post(`/api/agents/runtime/pods/${pod._id}/hand-backs`)
        .set('Authorization', `Bearer ${claude.raw}`)
        .send({ reviewerUserId: String(bob._id), asked: { text: 'Fix the login flake' }, plan: 'Pin the clock.' });
      expect(sent.status).toBe(201);
      const plan = await DecisionRequest.findOne({ 'subject.type': 'hand_back' }).lean();
      expect((await choose(bob, plan._id, { value: 'Accept', reason: 'plan covers it' })).status).toBe(200);
      // A reinstall since the plan: the reviewer now owns the agent.
      await User.updateOne({ _id: claude.bot._id }, { $set: { 'botMetadata.ownerUserId': String(bob._id) } });
      const submission = 'SELECT status, changed, checked, unverified, handed_back_at FROM hand_backs WHERE id = $1';
      const before = (await pool.query(submission, [sent.body.handBack.id])).rows[0];
      const cards = await DecisionRequest.countDocuments();
      const posts = AgentMessageService.postMessage.mock.calls.length;

      const res = await request(app).post(`/api/agents/runtime/hand-backs/${sent.body.handBack.id}/hand-back`)
        .set('Authorization', `Bearer ${claude.raw}`)
        .send({
          changed: [{ kind: 'pr', ref: 'https://example.com/pr/1' }],
          checked: [{ what: 'the login spec', how: '50 runs' }],
          unverified: [],
        });
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({ code: 'reviewer_ineligible', reason: 'is_owner' });
      expect(res.body.message).toMatch(/withdraw this hand-back/);
      // Put back as it was: no submission left on the record, no result card,
      // no message.
      const after = (await pool.query(submission, [sent.body.handBack.id])).rows[0];
      expect(after).toEqual(before);
      expect(after.status).toBe('plan_accepted');
      expect(await DecisionRequest.countDocuments()).toBe(cards);
      expect(AgentMessageService.postMessage.mock.calls.length).toBe(posts);
    });

    // Bob asked, so Alice is refused only as the owner, not as the requester
    // (with no source message the requester falls back to the owner).
    test('a hand-back still refuses the owner as reviewer before any card is posted', async () => {
      const { alice, bob, claude, pod } = await teamPod();
      messageSeq += 1;
      const sourceMessageId = String(90000 + messageSeq);
      await AgentEvent.create({
        agentName: 'claude', instanceId: 'default', podId: pod._id, type: 'chat.mention', status: 'acked',
        payload: { messageId: sourceMessageId, userId: String(bob._id), content: '@claude fix it' },
      });
      const res = await request(app).post(`/api/agents/runtime/pods/${pod._id}/hand-backs`)
        .set('Authorization', `Bearer ${claude.raw}`)
        .send({ reviewerUserId: String(alice._id), asked: { text: 'Fix it', sourceMessageId }, plan: 'Pin the clock.' });
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({ code: 'reviewer_ineligible', reason: 'is_owner' });
      expect(await DecisionRequest.countDocuments()).toBe(0);
      expect((await pool.query('SELECT count(*)::int AS n FROM hand_backs')).rows[0].n).toBe(0);
      expect(AgentMessageService.postMessage).not.toHaveBeenCalled();
    });

    test('a card asked with independentReview refuses the installer and the ownerUserId owner; a teammate rules', async () => {
      const dave = await person('dave');
      const { alice, bob, claude, pod } = await teamPod({ ownerUserId: dave._id });
      await Pod.updateOne({ _id: pod._id }, { $push: { members: dave._id } });
      const asked = await ask(claude, pod, { independentReview: true });
      expect(asked.status).toBe(201);
      for (const owner of [alice, dave]) {
        const refused = await choose(owner, asked.body.decisionId);
        expect(refused.status).toBe(403);
        expect(refused.body.code).toBe('owner_cannot_rule');
      }
      const ruled = await choose(bob, asked.body.decisionId);
      expect(ruled.status).toBe(200);
      expect(ruled.body.decision.ruling.value).toBe('Merge');
    });

    test('independentReview must be a boolean', async () => {
      const { claude, pod } = await teamPod();
      const res = await ask(claude, pod, { independentReview: 'yes' });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('invalid_independentReview');
      expect(await DecisionRequest.countDocuments()).toBe(0);
    });

    test('an advisory card keeps today\'s rule: the owner answers their own agent\'s question', async () => {
      const { alice, claude, pod } = await teamPod();
      const asked = await ask(claude, pod, { decisionClass: 'strategy' });
      expect(asked.status).toBe(201);
      const ruled = await choose(alice, asked.body.decisionId);
      expect(ruled.status).toBe(200);
    });

    test('the owner may rule their own agent\'s approval card when they are the only person in the pod', async () => {
      const { alice, claude, pod } = await soloPod();
      const asked = await ask(claude, pod, { independentReview: true });
      expect(asked.status).toBe(201);
      const ruled = await choose(alice, asked.body.decisionId);
      expect(ruled.status).toBe(200);
      // The record shows nobody else saw the work.
      const row = await DecisionRequest.findById(asked.body.decisionId).lean();
      expect(row.owners.soloAtAsk).toBe(true);
      expect(row.ruling.byRole).toBe('owner_only_human');
      expect(ruled.body.decision.ruling.byRole).toBe('owner_only_human');
    });

    test('a teammate\'s ruling carries no owner role', async () => {
      const { bob, claude, pod } = await teamPod();
      const asked = await ask(claude, pod, { independentReview: true });
      expect((await choose(bob, asked.body.decisionId)).status).toBe(200);
      const row = await DecisionRequest.findById(asked.body.decisionId).lean();
      expect(row.owners.soloAtAsk).toBe(false);
      expect(row.ruling.byRole).toBeUndefined();
    });

    test('a teammate who joins after a solo ask does not strand the owner: the owner holds the row and can still rule', async () => {
      const { alice, claude, pod } = await soloPod();
      const asked = await ask(claude, pod, { independentReview: true });
      expect(await rowsFor(asked.body.decisionId)).toEqual(sorted(alice));
      const bob = await person('bob');
      await Pod.updateOne({ _id: pod._id }, { $push: { members: bob._id } });
      // Activity shows alice's row as rulable.
      const queue = await request(app).get('/api/activity/decision-queue')
        .query({ podId: String(pod._id), messageIds: asked.body.messageId })
        .set('Authorization', `Bearer ${jwtFor(alice)}`);
      expect(queue.body.items.find((item) => item.id === asked.body.decisionId).viewerMayRule).toBe(true);
      const ruled = await choose(alice, asked.body.decisionId);
      expect(ruled.status).toBe(200);
      expect((await DecisionRequest.findById(asked.body.decisionId).lean()).ruling.byRole).toBe('owner_only_human');
    });

    test('a teammate who leaves after a shared ask leaves the owner able to rule, and the thread shows it rulable', async () => {
      const { alice, bob, claude, pod } = await teamPod({ withCarol: false });
      const asked = await ask(claude, pod, { independentReview: true });
      expect(await rowsFor(asked.body.decisionId)).toEqual(sorted(bob));
      await Pod.updateOne({ _id: pod._id }, { $pull: { members: bob._id } });
      const waiting = await request(app).get('/api/activity/decision-waiting')
        .query({ podId: String(pod._id), messageIds: asked.body.messageId })
        .set('Authorization', `Bearer ${jwtFor(alice)}`);
      expect(waiting.body.items).toHaveLength(1);
      expect(waiting.body.items[0]).toMatchObject({ id: asked.body.decisionId, viewerMayRule: true });
      expect(waiting.body.items[0].viewerReason).toBeUndefined();
      const ruled = await choose(alice, asked.body.decisionId);
      expect(ruled.status).toBe(200);
      expect((await DecisionRequest.findById(asked.body.decisionId).lean()).ruling.byRole).toBe('owner_only_human');
    });

    test('a hand-back whose reviewer leaves stays waiting for the owner, who can still withdraw it', async () => {
      // The owner rule lets an owner who is alone through, but a hand-back
      // card names its reviewer and takes no fallback, so chooseDecision still
      // refuses them. The thread must not offer a ruling that fails; it keeps
      // the waiting state, and with it the withdraw.
      const { alice, bob, claude, pod } = await teamPod({ withCarol: false });
      const sent = await request(app).post(`/api/agents/runtime/pods/${pod._id}/hand-backs`)
        .set('Authorization', `Bearer ${claude.raw}`)
        .send({ reviewerUserId: String(bob._id), asked: { text: 'Fix the login flake' }, plan: 'Pin the clock.' });
      expect(sent.status).toBe(201);
      const card = await DecisionRequest.findOne({ 'subject.type': 'hand_back' }).lean();
      await Pod.updateOne({ _id: pod._id }, { $pull: { members: bob._id } });

      const waiting = await request(app).get('/api/activity/decision-waiting')
        .query({ podId: String(pod._id), messageIds: card.messageId })
        .set('Authorization', `Bearer ${jwtFor(alice)}`);
      expect(waiting.body.items).toHaveLength(1);
      expect(waiting.body.items[0]).toMatchObject({ id: String(card._id), viewerMayRule: false, viewerReason: 'owner' });

      const refused = await choose(alice, card._id, { value: 'Accept', reason: 'looks fine' });
      expect(refused.status).toBe(403);
      expect(refused.body.code).toBe('not_a_decider');

      // An Activity row the owner holds for it (an older card, or a failed
      // owner lookup at ask time) reads the same: waiting, not rulable.
      const rows = [{ sourceType: 'decision_request', id: String(card._id) }];
      await require('../../services/activityService').withDecisionCardRules(rows, alice._id);
      expect(rows[0].viewerMayRule).toBe(false);

      const closed = await closeCard(alice, card._id);
      expect(closed.status).toBe(200);
      expect((await DecisionRequest.findById(card._id).lean()).status).toBe('closed');
    });

    test('a reinstall after the card was asked does not change who is excluded', async () => {
      const { alice, bob, claude, pod } = await teamPod();
      const asked = await ask(claude, pod, { independentReview: true });
      // bob reinstalls claude: today's installer is bob, but the card keeps the owners it was asked with.
      await AgentInstallation.updateOne({ podId: pod._id, agentName: 'claude' }, { $set: { installedBy: bob._id } });
      expect((await choose(alice, asked.body.decisionId)).body.code).toBe('owner_cannot_rule');
      expect((await choose(bob, asked.body.decisionId)).status).toBe(200);
    });
  });

  // F732: the F643 walk's card asked a person to sign off another agent's
  // review plan, and the rule excluded only the asker's owner, so it went to
  // the owner of the agent whose work it was.
  describe("signing off another agent's work (workOf)", () => {
    /** codex joins the pod, installed by `installedBy`. */
    const codexIn = async (pod, installedBy, opts = {}) => {
      const codex = await agent('codex', opts);
      await Pod.updateOne({ _id: pod._id }, { $push: { members: codex.bot._id } });
      await install('codex', pod, installedBy, opts.instanceId);
      return codex;
    };
    /** codex installed by `installedBy` but not among the pod's members, at its canonical username. */
    const codexOutside = async (pod, installedBy, opts = {}) => {
      const username = AgentIdentityService.buildAgentUsername(AgentIdentityService.resolveAgentType('codex'), 'default');
      const codex = await agent('codex', { ...opts, username });
      await install('codex', pod, installedBy);
      return codex;
    };

    test('a work agent on a legacy mixed-case instance: its installer and its owner are still refused', async () => {
      const dave = await person('dave');
      const { alice, bob, claude, pod } = await teamPod();
      await Pod.updateOne({ _id: pod._id }, { $push: { members: dave._id } });
      const codex = await codexIn(pod, bob._id, { instanceId: 'ReviewSeat' });
      // Its own record spells the instance in lower case, and names its owner.
      await User.updateOne({ _id: codex.bot._id }, {
        $set: { 'botMetadata.instanceId': 'reviewseat', 'botMetadata.ownerUserId': String(dave._id) },
      });
      const asked = await ask(claude, pod, { workOf: '@codex-reviewseat' });
      expect(asked.status).toBe(201);
      const card = await DecisionRequest.findById(asked.body.decisionId).lean();
      expect(card.owners).toMatchObject({ agentName: 'codex', instanceId: 'ReviewSeat' });
      expect(String(card.owners.installedBy)).toBe(String(bob._id));
      expect(String(card.owners.ownerUserId)).toBe(String(dave._id));
      for (const owner of [bob, dave]) {
        // eslint-disable-next-line no-await-in-loop
        expect((await choose(owner, asked.body.decisionId)).body.code).toBe('owner_cannot_rule');
      }
      expect((await choose(alice, asked.body.decisionId)).status).toBe(200);
    });

    // F759: two bot users in the pod answer to the work agent (case variants
    // of its instance). The card names the older one's owner, whatever order
    // the two were stored in, as the install read takes the oldest row.
    test.each([
      ['the older stored first', ['older', 'newer']],
      ['the newer stored first', ['newer', 'older']],
    ])('two bot users answer to the work agent: the card names the older one\'s owner, with %s', async (_why, order) => {
      const dave = await person('dave');
      const erin = await person('erin');
      const { bob, claude, pod } = await teamPod();
      const now = Math.floor(Date.now() / 1000);
      const bots = {
        older: { _id: mongoose.Types.ObjectId.createFromTime(now - 3600), instanceId: 'ReviewSeat', owner: dave },
        newer: { _id: mongoose.Types.ObjectId.createFromTime(now - 60), instanceId: 'reviewseat', owner: erin },
      };
      for (const which of order) {
        const { _id, instanceId, owner } = bots[which];
        seq += 1;
        // eslint-disable-next-line no-await-in-loop
        await User.collection.insertOne({
          _id, username: `bot${seq}codex`, email: `bot${seq}codex@agents.example.com`, password: 'unused', isBot: true,
          botMetadata: { agentName: 'codex', instanceId, ownerUserId: String(owner._id) },
        });
        // eslint-disable-next-line no-await-in-loop
        await Pod.updateOne({ _id: pod._id }, { $push: { members: _id } });
      }
      await install('codex', pod, bob._id, 'ReviewSeat');
      const asked = await ask(claude, pod, { workOf: '@codex-reviewseat' });
      expect(asked.status).toBe(201);
      const card = await DecisionRequest.findById(asked.body.decisionId).lean();
      expect(String(card.owners.installedBy)).toBe(String(bob._id));
      expect(String(card.owners.ownerUserId)).toBe(String(dave._id));
    });

    // Two bots stored oldest first come back oldest first unsorted (the _id
    // index serves the read), so the case above passes without the sort. Here
    // the unsorted read returns the newer bot first, as an index on
    // botMetadata.* would, and only the read's own sort keeps the older one.
    test('the in-pod read asks for the oldest bot, so a read that returns the newer first still names the older one\'s owner', async () => {
      const dave = await person('dave');
      const erin = await person('erin');
      const { bob, claude, pod } = await teamPod();
      const now = Math.floor(Date.now() / 1000);
      for (const [_id, instanceId, owner] of [
        [mongoose.Types.ObjectId.createFromTime(now - 3600), 'ReviewSeat', dave],
        [mongoose.Types.ObjectId.createFromTime(now - 60), 'reviewseat', erin],
      ]) {
        seq += 1;
        // eslint-disable-next-line no-await-in-loop
        await User.collection.insertOne({
          _id, username: `bot${seq}codex`, email: `bot${seq}codex@agents.example.com`, password: 'unused', isBot: true,
          botMetadata: { agentName: 'codex', instanceId, ownerUserId: String(owner._id) },
        });
        // eslint-disable-next-line no-await-in-loop
        await Pod.updateOne({ _id: pod._id }, { $push: { members: _id } });
      }
      await install('codex', pod, bob._id, 'ReviewSeat');
      const realFindOne = User.findOne;
      const newestFirst = jest.spyOn(User, 'findOne').mockImplementation(function findOne(filter, ...rest) {
        const query = realFindOne.call(this, filter, ...rest);
        // A later sort on the same key replaces this one.
        return filter?._id?.$in && filter['botMetadata.agentName'] ? query.sort({ _id: -1 }) : query;
      });
      try {
        const asked = await ask(claude, pod, { workOf: '@codex-reviewseat' });
        expect(asked.status).toBe(201);
        const card = await DecisionRequest.findById(asked.body.decisionId).lean();
        expect(String(card.owners.ownerUserId)).toBe(String(dave._id));
        expect(newestFirst).toHaveBeenCalledWith(expect.objectContaining({ 'botMetadata.agentName': expect.anything() }));
      } finally {
        newestFirst.mockRestore();
      }
    });

    // A row from before instance ids were stored has none, or null. Every
    // other reader (loadPodMentionMap, rowInPod) takes it as the default
    // instance, so the owner lookup must too, or the card names no owner.
    test.each([
      ['no instance at all', {}],
      ['a null instance', { instanceId: null }],
    ])('a work agent whose install row has %s: its installer is still refused, and may close a second card', async (_why, instance) => {
      const { alice, bob, carol, claude, pod } = await teamPod();
      const codex = await agent('codex');
      await Pod.updateOne({ _id: pod._id }, { $push: { members: codex.bot._id } });
      await AgentInstallation.collection.insertOne({
        agentName: 'codex', podId: pod._id, installedBy: bob._id, version: '1.0.0', status: 'active',
        createdAt: new Date(), ...instance,
      });
      const asked = await ask(claude, pod, { workOf: '@codex' });
      expect(asked.status).toBe(201);
      const card = await DecisionRequest.findById(asked.body.decisionId).lean();
      expect(String(card.owners.installedBy)).toBe(String(bob._id));
      expect(await rowsFor(asked.body.decisionId)).toEqual(sorted(alice, carol));
      expect((await choose(bob, asked.body.decisionId)).body.code).toBe('owner_cannot_rule');
      expect((await choose(alice, asked.body.decisionId)).status).toBe(200);

      // The owner close (F655) reads the same lookup: on a second card, still
      // pending, the installer may close it and the asker's owner may not.
      const second = await ask(claude, pod, { workOf: '@codex' });
      expect(second.status).toBe(201);
      const refused = await closeCard(alice, second.body.decisionId);
      expect(refused.status).toBe(403);
      expect(refused.body.code).toBe('not_agent_owner');
      expect((await DecisionRequest.findById(second.body.decisionId).lean()).status).toBe('pending');
      expect((await closeCard(bob, second.body.decisionId)).status).toBe(200);
      expect((await DecisionRequest.findById(second.body.decisionId).lean()).status).toBe('closed');
    });

    test('an asker on a mixed-case instance naming itself is the asker: its own installer is refused', async () => {
      const alice = await person('alice');
      const bob = await person('bob');
      const claude = await agent('claude', { instanceId: 'MySeat' });
      await User.updateOne({ _id: claude.bot._id }, { $set: { agentRuntimeTokens: [] } });
      const pod = await Pod.create({
        name: `Team ${seq}`, type: 'team', createdBy: alice._id, members: [alice._id, bob._id, claude.bot._id],
      });
      // A legacy mixed-case install signs in with its own installation token.
      const raw = `cm_agent_${'f'.repeat(64)}`;
      await AgentInstallation.create({
        agentName: 'claude', instanceId: 'MySeat', podId: pod._id, installedBy: alice._id, version: '1.0.0',
        status: 'active', runtimeTokens: [{ tokenHash: hash(raw), label: 'legacy', createdAt: new Date() }],
      });
      const asked = await ask({ raw }, pod, { workOf: '@claude-myseat' });
      expect(asked.status).toBe(201);
      const card = await DecisionRequest.findById(asked.body.decisionId).lean();
      expect(String(card.owners.installedBy)).toBe(String(alice._id));
      expect(card.owners.agentName).toBeUndefined();
      expect((await choose(alice, asked.body.decisionId)).body.code).toBe('owner_cannot_rule');
      expect((await choose(bob, asked.body.decisionId)).status).toBe(200);
    });

    test("a work agent outside the pod's members: its identity's owner gets no row and can't rule", async () => {
      const dave = await person('dave');
      const { alice, bob, carol, claude, pod } = await teamPod();
      await Pod.updateOne({ _id: pod._id }, { $push: { members: dave._id } });
      await codexOutside(pod, bob._id, { ownerUserId: dave._id });
      const asked = await ask(claude, pod, { workOf: '@codex' });
      expect(asked.status).toBe(201);
      expect(await rowsFor(asked.body.decisionId)).toEqual(sorted(alice, carol));
      expect((await choose(dave, asked.body.decisionId)).body.code).toBe('owner_cannot_rule');
      expect((await choose(carol, asked.body.decisionId)).status).toBe(200);
    });

    test("the canonical username's bot counts only when its record names the work agent", async () => {
      const erin = await person('erin');
      const { bob, claude, pod } = await teamPod();
      await Pod.updateOne({ _id: pod._id }, { $push: { members: erin._id } });
      // A sibling's bot holds codex's canonical username: its owner isn't codex's.
      await codexOutside(pod, bob._id, { ownerUserId: erin._id, metaName: 'sibling-agent' });
      const asked = await ask(claude, pod, { workOf: '@codex' });
      expect(asked.status).toBe(201);
      const card = await DecisionRequest.findById(asked.body.decisionId).lean();
      expect(card.owners.ownerUserId == null).toBe(true);
      expect((await choose(bob, asked.body.decisionId)).body.code).toBe('owner_cannot_rule');
      expect((await choose(erin, asked.body.decisionId)).status).toBe(200);
    });

    test("refuses the owner of the agent whose work it is, and the asker's owner rules", async () => {
      const { alice, bob, carol, claude, pod } = await teamPod();
      await codexIn(pod, bob._id);
      const asked = await ask(claude, pod, { workOf: '@codex' });
      expect(asked.status).toBe(201);
      const card = await DecisionRequest.findById(asked.body.decisionId).lean();
      expect(card.independentReview).toBe(true);
      expect(String(card.owners.installedBy)).toBe(String(bob._id));
      expect(card.owners).toMatchObject({ agentName: 'codex', instanceId: 'default' });
      // codex's owner holds no row and can't rule; claude's owner can.
      expect(await rowsFor(asked.body.decisionId)).toEqual(sorted(alice, carol));
      const refused = await choose(bob, asked.body.decisionId);
      expect(refused.status).toBe(403);
      expect(refused.body.code).toBe('owner_cannot_rule');
      expect((await choose(alice, asked.body.decisionId)).status).toBe(200);
    });

    test("the work agent's ownerUserId is refused too, read from its identity in the pod", async () => {
      const dave = await person('dave');
      const { alice, bob, claude, pod } = await teamPod();
      await Pod.updateOne({ _id: pod._id }, { $push: { members: dave._id } });
      await codexIn(pod, bob._id, { ownerUserId: dave._id });
      const asked = await ask(claude, pod, { workOf: 'codex' });
      expect(asked.status).toBe(201);
      for (const owner of [bob, dave]) {
        // eslint-disable-next-line no-await-in-loop
        expect((await choose(owner, asked.body.decisionId)).body.code).toBe('owner_cannot_rule');
      }
      expect((await choose(alice, asked.body.decisionId)).status).toBe(200);
    });

    test("naming the work agent's owner as decider is refused; the asker's owner may be named", async () => {
      const { alice, bob, claude, pod } = await teamPod();
      await codexIn(pod, bob._id);
      const refused = await ask(claude, pod, { workOf: '@codex', deciderUserIds: [String(bob._id)] });
      expect(refused.status).toBe(400);
      expect(refused.body.code).toBe('decider_is_owner');
      expect(await DecisionRequest.countDocuments()).toBe(0);
      expect((await ask(claude, pod, { workOf: '@codex', deciderUserIds: [String(alice._id)] })).status).toBe(201);
    });

    test("the work agent's owner may close it, as F655's owner close; the asker's owner rules instead", async () => {
      const { alice, bob, claude, pod } = await teamPod();
      await codexIn(pod, bob._id);
      const asked = await ask(claude, pod, { workOf: '@codex' });
      const refused = await closeCard(alice, asked.body.decisionId);
      expect(refused.status).toBe(403);
      expect(refused.body.code).toBe('not_agent_owner');
      // The refused close changed nothing: still pending, with no ruling.
      const untouched = await DecisionRequest.findById(asked.body.decisionId).lean();
      expect(untouched.status).toBe('pending');
      expect(untouched.ruling).toBeUndefined();
      expect((await closeCard(bob, asked.body.decisionId)).status).toBe(200);
      expect((await DecisionRequest.findById(asked.body.decisionId).lean()).status).toBe('closed');
    });

    test('naming the asker itself works as independentReview', async () => {
      const { alice, bob, claude, pod } = await teamPod();
      const asked = await ask(claude, pod, { workOf: '@claude' });
      expect(asked.status).toBe(201);
      const card = await DecisionRequest.findById(asked.body.decisionId).lean();
      expect(String(card.owners.installedBy)).toBe(String(alice._id));
      expect(card.owners.agentName).toBeUndefined();
      expect((await choose(alice, asked.body.decisionId)).body.code).toBe('owner_cannot_rule');
      expect((await choose(bob, asked.body.decisionId)).status).toBe(200);
    });

    test('in a pod where the work agent\'s owner is the only person, they still may rule', async () => {
      const { alice, claude, pod } = await soloPod();
      await codexIn(pod, alice._id);
      const asked = await ask(claude, pod, { workOf: '@codex' });
      expect(asked.status).toBe(201);
      expect((await DecisionRequest.findById(asked.body.decisionId).lean()).owners.soloAtAsk).toBe(true);
      expect((await choose(alice, asked.body.decisionId)).status).toBe(200);
    });

    test.each([
      ['a handle no agent in the pod answers to', { workOf: '@nobody' }, 'work_agent_not_found'],
      ['a handle that is not a string', { workOf: 42 }, 'invalid_workOf'],
      ['an empty handle', { workOf: '@' }, 'invalid_workOf'],
      ['independentReview turned off beside it', { workOf: '@codex', independentReview: false }, 'invalid_workOf'],
    ])('refuses %s and creates nothing', async (_case, body, code) => {
      const { bob, claude, pod } = await teamPod();
      await codexIn(pod, bob._id);
      const res = await ask(claude, pod, body);
      expect(res.status).toBe(400);
      expect(res.body.code).toBe(code);
      expect(await DecisionRequest.countDocuments()).toBe(0);
      expect(AgentMessageService.postMessage).not.toHaveBeenCalled();
    });

    test('a failed read of who the handle reaches answers 503 and creates nothing', async () => {
      const { bob, claude, pod } = await teamPod();
      await codexIn(pod, bob._id);
      // eslint-disable-next-line global-require
      const mentions = require('../../services/agentMentionService');
      jest.spyOn(mentions, 'loadPodMentionMap').mockRejectedValueOnce(new Error('mongo timeout'));
      const res = await ask(claude, pod, { workOf: '@codex' });
      expect(res.status).toBe(503);
      expect(res.body.code).toBe('owner_lookup_failed');
      expect(await DecisionRequest.countDocuments()).toBe(0);
    });
  });

  describe('naming deciders', () => {
    test('independentReview must be true or false: null is refused and nothing is posted', async () => {
      const { claude, pod } = await teamPod();
      const res = await ask(claude, pod, { independentReview: null });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('invalid_independentReview');
      expect(await DecisionRequest.countDocuments()).toBe(0);
      expect(AgentMessageService.postMessage).not.toHaveBeenCalled();
    });

    test('an approval card that names an owner as decider is refused up front with decider_is_owner', async () => {
      const dave = await person('dave');
      const { alice, bob, claude, pod } = await teamPod({ ownerUserId: dave._id });
      await Pod.updateOne({ _id: pod._id }, { $push: { members: dave._id } });
      for (const owner of [alice, dave]) {
        const res = await ask(claude, pod, { independentReview: true, deciderUserIds: [String(owner._id), String(bob._id)] });
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('decider_is_owner');
      }
      expect(await DecisionRequest.countDocuments()).toBe(0);
      expect(AgentMessageService.postMessage).not.toHaveBeenCalled();
      // Naming the teammate is fine, and an advisory card may still name the owner.
      expect((await ask(claude, pod, { independentReview: true, deciderUserIds: [String(bob._id)] })).status).toBe(201);
      expect((await ask(claude, pod, { deciderUserIds: [String(alice._id)] })).status).toBe(201);
    });

    test('deciderFallback none with an owner decider is refused too; in a solo pod the owner may be named', async () => {
      const { alice, claude, pod } = await teamPod();
      const base = {
        podId: String(pod._id), agentUserId: String(claude.bot._id), agentName: 'claude', instanceId: 'default',
        decisionClass: 'implementation', title: 'Review', question: 'Accept the plan?',
        options: [{ label: 'Accept' }, { label: 'Refuse' }], independentReview: true,
      };
      await expect(decisions.requestDecision({
        ...base, deciderUserIds: [String(alice._id)], internal: { deciderFallback: 'none' },
      })).rejects.toMatchObject({ status: 400, code: 'decider_is_owner' });

      const solo = await soloPod();
      const named = await decisions.requestDecision({
        ...base, podId: String(solo.pod._id), agentUserId: String(solo.claude.bot._id),
        deciderUserIds: [String(solo.alice._id)], internal: { deciderFallback: 'none' },
      });
      expect(named.decisionId).toBeTruthy();
      expect((await choose(solo.alice, named.decisionId, { value: 'Accept' })).status).toBe(200);
    });

    test('an owner named while alone keeps the card after a teammate joins, so it never strands', async () => {
      const { alice, claude, pod } = await soloPod();
      const asked = await ask(claude, pod, { independentReview: true, deciderUserIds: [String(alice._id)] });
      expect(asked.status).toBe(201);
      const bob = await person('bob');
      await Pod.updateOne({ _id: pod._id }, { $push: { members: bob._id } });
      expect((await choose(bob, asked.body.decisionId)).body.code).toBe('not_a_decider');
      expect((await choose(alice, asked.body.decisionId)).status).toBe(200);
    });

    test('with no named decider, the fallback goes to the teammates, never the owner', async () => {
      const { alice, bob, carol, claude, pod } = await teamPod();
      const asked = await ask(claude, pod, { independentReview: true });
      expect((await choose(alice, asked.body.decisionId)).status).toBe(403);
      expect((await choose(carol, asked.body.decisionId)).status).toBe(200);
      expect(String(bob._id)).toBeTruthy();
    });
  });

  describe('when the owner lookup fails or is old', () => {
    const askInput = (claude, pod) => ({
      podId: String(pod._id), agentUserId: String(claude.bot._id), agentName: 'claude', instanceId: 'default',
      decisionClass: 'implementation', title: `Review ${messageSeq}`, question: `Accept the plan? ${messageSeq}`,
      options: [{ label: 'Accept' }, { label: 'Refuse' }], independentReview: true,
    });
    const failOnce = () => jest.spyOn(AgentInstallation, 'findOne').mockImplementationOnce(() => ({
      select: () => ({ lean: () => Promise.reject(new Error('mongo timeout')) }),
    }));

    test('a failed lookup at ask time answers 503 owner_lookup_failed and creates nothing; a retry works and still excludes the owner', async () => {
      const { alice, bob, claude, pod } = await teamPod();
      failOnce();
      await expect(decisions.requestDecision(askInput(claude, pod)))
        .rejects.toMatchObject({ status: 503, code: 'owner_lookup_failed' });
      expect(await DecisionRequest.countDocuments()).toBe(0);
      expect(AgentMessageService.postMessage).not.toHaveBeenCalled();

      const retried = await decisions.requestDecision(askInput(claude, pod));
      expect(String((await DecisionRequest.findById(retried.decisionId).lean()).owners.installedBy)).toBe(String(alice._id));
      expect((await choose(alice, retried.decisionId, { value: 'Accept' })).body.code).toBe('owner_cannot_rule');
      expect((await choose(bob, retried.decisionId, { value: 'Accept' })).status).toBe(200);
    });

    const legacyHandBackCard = async (pod, claude, reviewer) => {
      messageSeq += 1;
      return DecisionRequest.create({
        podId: pod._id, agentUserId: claude.bot._id, agentName: 'claude', instanceId: 'default',
        decisionClass: 'implementation', title: 'Plan for review', question: 'Pin the clock.',
        options: [{ label: 'Accept' }, { label: 'Refuse' }], status: 'pending', messageId: String(messageSeq),
        deciders: [{ userId: reviewer._id, username: reviewer.username }], deciderFallback: 'none',
        allowedValues: [{ value: 'Accept', reasonRequired: true }, { value: 'Refuse', reasonRequired: true }],
        subject: { type: 'hand_back', id: '00000000-0000-4000-8000-000000000001', stage: 'plan' },
      });
    };

    test('a hand-back card stored before the snapshot resolves its owners live', async () => {
      const { alice, bob, claude, pod } = await teamPod();
      const card = await legacyHandBackCard(pod, claude, bob);
      expect(card.toObject().owners).toBeUndefined();
      const refused = await choose(alice, card._id, { value: 'Accept', reason: 'fine' });
      expect(refused.body.code).toBe('owner_cannot_rule');
      // The reviewer is past the owner rule (the stage check is what stops this orphan card).
      const ruled = await choose(bob, card._id, { value: 'Accept', reason: 'fine' });
      expect(ruled.status).toBe(409);
      expect(ruled.body.code).toBe('subject_stage_mismatch');
    });

    test('a failed live lookup at ruling answers 503 and never lets the ruling through', async () => {
      const { alice, bob, claude, pod } = await teamPod();
      const card = await legacyHandBackCard(pod, claude, bob);
      failOnce();
      const res = await choose(alice, card._id, { value: 'Accept', reason: 'fine' });
      expect(res.status).toBe(503);
      expect(res.body.code).toBe('owner_lookup_failed');
      expect((await DecisionRequest.findById(card._id).lean()).status).toBe('pending');
    });

    test('an agent with no human owner stores an empty snapshot that excludes nobody', async () => {
      const alice = await person('alice');
      const bob = await person('bob');
      const claude = await agent('claude');
      const pod = await Pod.create({
        name: 'Ownerless', type: 'team', createdBy: alice._id, members: [alice._id, bob._id, claude.bot._id],
      });
      // ADR-004 C1: the installation names the agent itself, which is not a person.
      await install('claude', pod, claude.bot._id);
      const asked = await ask(claude, pod, { independentReview: true });
      expect(asked.status).toBe(201);
      const row = await DecisionRequest.findById(asked.body.decisionId).lean();
      expect(row.owners).toMatchObject({ installedBy: null, ownerUserId: null, soloAtAsk: false });
      expect(await rowsFor(asked.body.decisionId)).toEqual(sorted(alice, bob));
      expect((await choose(alice, asked.body.decisionId)).status).toBe(200);
    });

    test('a channel reply from the owner is refused through the real ruling path', async () => {
      const { alice, claude, pod } = await teamPod();
      const asked = await ask(claude, pod, { independentReview: true });
      // eslint-disable-next-line global-require
      const { resolveDecisionCardReply } = require('../../services/decisionCardReply');
      const result = await resolveDecisionCardReply({
        integrationId: '0123456789abcdef01234567',
        linkedUserId: String(alice._id),
        cards: [{ podMessageId: asked.body.messageId, externalMessageId: 'ext-1', sentAt: new Date() }],
        provider: 'slack',
        text: '1',
        replyToExternalId: 'ext-1',
      });
      expect(result.handled).toBe(true);
      expect(result.confirmation).toContain('someone else in the pod decides it');
      expect((await DecisionRequest.findById(asked.body.decisionId).lean()).status).toBe('pending');
    });
  });

  describe('who hears about it', () => {
    test('no email to the excluded owner; every teammate gets the Needs-you row; nobody is emailed', async () => {
      const { alice, bob, carol, claude, pod } = await teamPod();
      const asked = await ask(claude, pod, { independentReview: true });
      expect(await rowsFor(asked.body.decisionId)).toEqual(sorted(bob, carol));
      expect(mockEmails).toEqual([]);
      expect(mockEmails).not.toContain(String(alice._id));
    });

    // A chat linked to the owner gets the line as ordinary chat, not a card
    // whose reply could only be refused (the relay reads excludedUserIds).
    test('the card sent to linked chats names the owner as excluded; a pod of owners excludes nobody', async () => {
      const posts = AgentMessageService.postMessage.mock.calls;
      const { alice, claude, pod } = await teamPod();
      expect((await ask(claude, pod, { independentReview: true })).status).toBe(201);
      expect(posts.at(-1)[0].relayCard.excludedUserIds).toEqual([String(alice._id)]);

      const solo = await Pod.create({ name: 'Solo', type: 'team', createdBy: alice._id, members: [alice._id, claude.bot._id] });
      await install('claude', solo, alice._id);
      expect((await ask(claude, solo, { independentReview: true })).status).toBe(201);
      expect(posts.at(-1)[0].relayCard.excludedUserIds).toBeUndefined();
    });

    test('a named teammate decider is emailed, and only they get the row', async () => {
      const { bob, claude, pod } = await teamPod();
      const asked = await ask(claude, pod, { independentReview: true, deciderUserIds: [String(bob._id)] });
      expect(await rowsFor(asked.body.decisionId)).toEqual(sorted(bob));
      expect(mockEmails).toEqual([String(bob._id)]);
    });

    test('a hand-back card emails its reviewer, never the owner', async () => {
      const { alice, bob, claude, pod } = await teamPod();
      await request(app).post(`/api/agents/runtime/pods/${pod._id}/hand-backs`)
        .set('Authorization', `Bearer ${claude.raw}`)
        .send({ reviewerUserId: String(bob._id), asked: { text: 'Fix it' }, plan: 'Pin the clock.' });
      const card = await DecisionRequest.findOne({ 'subject.type': 'hand_back' }).lean();
      expect(await rowsFor(card._id)).toEqual(sorted(bob));
      expect(mockEmails).toEqual([String(bob._id)]);
      expect(mockEmails).not.toContain(String(alice._id));
    });

    test('a pod where every person is an owner falls back to the solo rule: the owners get rows and may rule', async () => {
      const dave = await person('dave');
      const alice = await person('alice');
      const claude = await agent('claude', { ownerUserId: dave._id });
      const pod = await Pod.create({
        name: 'Owners', type: 'team', createdBy: alice._id, members: [alice._id, dave._id, claude.bot._id],
      });
      await install('claude', pod, alice._id);
      const asked = await ask(claude, pod, { independentReview: true });
      expect(asked.status).toBe(201);
      expect(await rowsFor(asked.body.decisionId)).toEqual(sorted(alice, dave));
      // The installer can act, so the email is today's.
      expect(mockEmails).toEqual([String(alice._id)]);
      expect((await choose(dave, asked.body.decisionId)).status).toBe(200);
    });

    test('an advisory card is unchanged: the owner gets the row and the email', async () => {
      const { alice, bob, carol, claude, pod } = await teamPod();
      const asked = await ask(claude, pod);
      expect(await rowsFor(asked.body.decisionId)).toEqual(sorted(alice, bob, carol));
      expect(mockEmails).toEqual([String(alice._id)]);
    });
  });

  describe('what the viewer reads', () => {
    // A lookup failure must not read as "nothing waiting": the thread would drop
    // the owner's card, and with it the withdraw. It answers 500, and the
    // shell keeps what it last showed.
    test('a waiting read whose eligibility check fails answers 500, never an empty list', async () => {
      const { alice, claude, pod } = await teamPod();
      const asked = await ask(claude, pod, { independentReview: true });
      // eslint-disable-next-line global-require
      const owners = require('../../services/agentOwnerService');
      const lookup = jest.spyOn(owners, 'humanMemberIds').mockRejectedValueOnce(new Error('mongo timeout'));
      try {
        const waiting = await request(app).get('/api/activity/decision-waiting')
          .query({ podId: String(pod._id), messageIds: asked.body.messageId })
          .set('Authorization', `Bearer ${jwtFor(alice)}`);
        expect(lookup).toHaveBeenCalled();
        expect(waiting.status).toBe(500);
        expect(waiting.body.items).toBeUndefined();
      } finally {
        lookup.mockRestore();
      }
    });

    test('the owner reads the card as waiting on a teammate, without anyone\'s ids; a teammate reads it rulable', async () => {
      const { alice, bob, claude, pod } = await teamPod();
      const asked = await ask(claude, pod, { independentReview: true });
      const { messageId, decisionId } = asked.body;
      const waiting = await request(app).get('/api/activity/decision-waiting')
        .query({ podId: String(pod._id), messageIds: messageId })
        .set('Authorization', `Bearer ${jwtFor(alice)}`);
      expect(waiting.status).toBe(200);
      expect(waiting.body.items).toHaveLength(1);
      expect(waiting.body.items[0]).toMatchObject({
        id: decisionId, kind: 'decision', messageId, viewerMayRule: false, viewerReason: 'owner',
      });
      expect(waiting.body.items[0].options.map((option) => option.label)).toEqual(['Merge', 'Hold']);
      const body = JSON.stringify(waiting.body);
      expect(body).not.toContain(String(alice._id));
      expect(body).not.toContain(String(bob._id));

      const teammate = await request(app).get('/api/activity/decision-waiting')
        .query({ podId: String(pod._id), messageIds: messageId })
        .set('Authorization', `Bearer ${jwtFor(bob)}`);
      expect(teammate.body.items).toEqual([]);
      const queue = await request(app).get('/api/activity/decision-queue')
        .query({ podId: String(pod._id), messageIds: messageId })
        .set('Authorization', `Bearer ${jwtFor(bob)}`);
      const item = queue.body.items.find((entry) => entry.id === decisionId);
      expect(item.viewerMayRule).toBe(true);
    });

    test('a person outside the pod reads nothing', async () => {
      const { claude, pod } = await teamPod();
      const asked = await ask(claude, pod, { independentReview: true });
      const outsider = await person('outsider');
      const res = await request(app).get('/api/activity/decision-waiting')
        .query({ podId: String(pod._id), messageIds: asked.body.messageId })
        .set('Authorization', `Bearer ${jwtFor(outsider)}`);
      expect(res.status).toBe(403);
    });

    // F709: someone who may see the pod without being in it (an agent DM's
    // shared-pod fan-out) owns no card there. An empty answer, not a refusal,
    // lets the thread show that pod's open cards read-only.
    test('someone who may see the pod without being in it reads an empty list, not a refusal', async () => {
      const observer = await person('observer');
      const { bot: scribe } = await agent('scribe', { ownerUserId: observer._id });
      const { bot: critic } = await agent('critic');
      const dm = await Pod.create({
        name: 'scribe-critic', type: 'agent-dm', createdBy: scribe._id, members: [scribe._id, critic._id],
      });
      await DecisionRequest.create({
        podId: dm._id, agentUserId: scribe._id, agentName: 'scribe', instanceId: 'default',
        decisionClass: Object.values(DecisionRequest.schema.path('decisionClass').enumValues)[0],
        title: 'Merge the migration?', question: 'Merge it?', options: [{ label: 'Merge' }, { label: 'Hold' }],
        status: 'pending', messageId: '9001', independentReview: true,
      });
      const waiting = () => request(app).get('/api/activity/decision-waiting')
        .query({ podId: String(dm._id), messageIds: '9001' })
        .set('Authorization', `Bearer ${jwtFor(observer)}`);
      // Not yet sharing a pod with either agent: no view, so refused.
      expect((await waiting()).status).toBe(403);
      await Pod.create({
        name: 'shared', type: 'chat', createdBy: observer._id, members: [observer._id, scribe._id],
      });
      const res = await waiting();
      expect(res.status).toBe(200);
      expect(res.body.items).toEqual([]);
    });
  });

  describe('the owner closes a stuck card', () => {
    test('the owner closes it; the close resolves the rows and nobody can rule after', async () => {
      const { alice, bob, claude, pod } = await teamPod();
      const asked = await ask(claude, pod, { independentReview: true });
      const closed = await closeCard(alice, asked.body.decisionId);
      expect(closed.status).toBe(200);
      const row = await DecisionRequest.findById(asked.body.decisionId).lean();
      expect(row.status).toBe('closed');
      expect(row.closedAt).toBeTruthy();
      const open = await AttentionItem.countDocuments({ 'source.id': String(asked.body.decisionId), status: 'open' });
      expect(open).toBe(0);
      expect((await choose(bob, asked.body.decisionId)).body.code).toBe('decision_closed');
    });

    // F735: B read "This card was withdrawn" on a card A had closed.
    const closedHistory = (user, pod) => request(app)
      .get('/api/activity/decision-history')
      .query({ podId: String(pod._id), include: 'closed' })
      .set('Authorization', `Bearer ${jwtFor(user)}`);

    test('a card its owner closed names them to the pod, and reads as theirs to the owner (F735)', async () => {
      const { alice, bob, claude, pod } = await teamPod();
      await User.updateOne({ _id: alice._id }, { $set: { displayName: 'Alice Chen' } });
      const asked = await ask(claude, pod, { independentReview: true });
      expect((await closeCard(alice, asked.body.decisionId)).status).toBe(200);
      const row = await DecisionRequest.findById(asked.body.decisionId).lean();
      expect(String(row.closedBy.userId)).toBe(String(alice._id));
      expect(row.closedBy.username).toBe(alice.username);

      const repliesBefore = PGMessage.create.mock.calls.length;
      const refused = await choose(bob, asked.body.decisionId);
      expect(refused.status).toBe(409);
      expect(refused.body.code).toBe('decision_closed');
      expect(refused.body.decision.closedBy).toEqual({ name: 'Alice Chen' });
      // The refusal changed nothing: still closed, unruled, alice's, and no ruling reply.
      await expectStillClosed(asked.body.decisionId, { closer: alice, repliesBefore });

      const forBob = await closedHistory(bob, pod);
      expect(forBob.body.items).toEqual([
        expect.objectContaining({ status: 'closed', closedBy: { name: 'Alice Chen' } }),
      ]);
      const forAlice = await closedHistory(alice, pod);
      expect(forAlice.body.items).toEqual([expect.objectContaining({ closedBy: { name: 'Alice Chen', you: true } })]);
    });

    // A refused ruling leaves the card exactly as it was and posts no ruling reply.
    const expectStillClosed = async (decisionId, { closer, repliesBefore }) => {
      const after = await DecisionRequest.findById(decisionId).lean();
      expect(after.status).toBe('closed');
      expect(after.ruling?.value).toBeUndefined();
      if (closer) {
        expect(String(after.closedBy.userId)).toBe(String(closer._id));
        expect(after.closedBy.username).toBe(closer.username);
      } else {
        expect(after.closedBy).toBeUndefined();
      }
      expect(PGMessage.create.mock.calls.length).toBe(repliesBefore);
    };

    const sendHandBack = (claude, pod, reviewer) => request(app)
      .post(`/api/agents/runtime/pods/${pod._id}/hand-backs`)
      .set('Authorization', `Bearer ${claude.raw}`)
      .send({ reviewerUserId: String(reviewer._id), asked: { text: 'Fix it' }, plan: 'Pin the clock.' });

    test('a hand-back card names the person who withdrew it (F735)', async () => {
      const { alice, bob, claude, pod } = await teamPod();
      await sendHandBack(claude, pod, bob);
      const card = await DecisionRequest.findOne({ 'subject.type': 'hand_back' }).lean();
      expect((await closeCard(alice, card._id)).status).toBe(200);
      const row = await DecisionRequest.findById(card._id).lean();
      expect(row.status).toBe('closed');
      expect(String(row.closedBy.userId)).toBe(String(alice._id));
      expect(row.closedBy.username).toBe(alice.username);
      const forBob = await closedHistory(bob, pod);
      expect(forBob.body.items[0].closedBy).toEqual({ name: alice.username });
    });

    test('the owner\'s close hands the withdraw their own handle, so it needs no lookup of its own (F735)', async () => {
      const { alice, bob, claude, pod } = await teamPod();
      await sendHandBack(claude, pod, bob);
      const card = await DecisionRequest.findOne({ 'subject.type': 'hand_back' }).lean();
      // eslint-disable-next-line global-require
      const HandBackService = require('../../services/handBackService');
      const withdraw = jest.spyOn(HandBackService, 'withdraw');
      try {
        expect((await closeCard(alice, card._id)).status).toBe(200);
        expect(withdraw).toHaveBeenCalledTimes(1);
        const { caller } = withdraw.mock.calls[0][0];
        expect(caller.kind).toBe('human');
        expect(String(caller.userId)).toBe(String(alice._id));
        expect(caller.username).toBe(alice.username);
      } finally {
        withdraw.mockRestore();
      }
      expect((await DecisionRequest.findById(card._id).lean()).closedBy.username).toBe(alice.username);
    });

    test('a person who withdraws a hand-back stays named by the stored handle when the name lookup fails (F735)', async () => {
      const { alice, bob, claude, pod } = await teamPod();
      await User.updateOne({ _id: alice._id }, { $set: { displayName: 'Alice Chen' } });
      const sent = await sendHandBack(claude, pod, bob);
      const withdrawn = await request(app).post(`/api/hand-backs/${sent.body.handBack.id}/withdraw`)
        .set('Authorization', `Bearer ${jwtFor(alice)}`).send({ reason: 'Not needed after all' });
      expect(withdrawn.status).toBe(200);
      const row = await DecisionRequest.findOne({ 'subject.type': 'hand_back' }).lean();
      expect(String(row.closedBy.userId)).toBe(String(alice._id));
      expect(row.closedBy.username).toBe(alice.username);

      // The read-side name lookup (displayName) fails; the card names the stored handle.
      const realFind = User.find.bind(User);
      const lookup = jest.spyOn(User, 'find').mockImplementation((...args) => {
        const query = realFind(...args);
        const realSelect = query.select.bind(query);
        query.select = (fields, ...rest) => (fields === 'username displayName'
          ? { lean: () => Promise.reject(new Error('mongo timeout')) }
          : realSelect(fields, ...rest));
        return query;
      });
      try {
        const forBob = await closedHistory(bob, pod);
        expect(forBob.body.items[0].closedBy).toEqual({ name: alice.username });
        const refused = await choose(bob, row._id, { value: 'Accept' });
        expect(refused.body.decision.closedBy).toEqual({ name: alice.username });
      } finally {
        lookup.mockRestore();
      }
      const forBob = await closedHistory(bob, pod);
      expect(forBob.body.items[0].closedBy).toEqual({ name: 'Alice Chen' });
    });

    test('a person\'s withdraw looks up their handle before it takes the card\'s ruling lock, so a slow read never holds the lock (F735)', async () => {
      const { alice, bob, claude, pod } = await teamPod();
      const sent = await sendHandBack(claude, pod, bob);
      // eslint-disable-next-line global-require
      const decisions = require('../../services/decisionRequestService');
      const claim = jest.spyOn(decisions, 'claimRulingLock');
      // The withdraw's own read of Alice's handle (the route passes no
      // username) is held open until the test lets it go.
      let letGo;
      const gate = new Promise((resolve) => { letGo = resolve; });
      let reached;
      const lookupReached = new Promise((resolve) => { reached = resolve; });
      const realFind = User.find.bind(User);
      const lookup = jest.spyOn(User, 'find').mockImplementation((filter, ...args) => {
        const query = realFind(filter, ...args);
        const ids = (filter?._id?.$in || []).map(String);
        if (!ids.includes(String(alice._id))) return query;
        const realSelect = query.select.bind(query);
        query.select = (fields, ...rest) => {
          const selected = realSelect(fields, ...rest);
          if (fields !== '_id username displayName isBot botMetadata') return selected;
          const realLean = selected.lean.bind(selected);
          selected.lean = async (...a) => {
            reached();
            await gate;
            return realLean(...a);
          };
          return selected;
        };
        return query;
      });
      let withdrawn;
      let lockedWhileLooking;
      try {
        const pending = request(app).post(`/api/hand-backs/${sent.body.handBack.id}/withdraw`)
          .set('Authorization', `Bearer ${jwtFor(alice)}`).send({})
          .then((res) => res);
        await lookupReached;
        lockedWhileLooking = claim.mock.calls.length;
        // Let the read go whatever the count says, so a lock taken too early
        // fails the expectation below instead of leaving the request hanging.
        letGo();
        withdrawn = await pending;
      } finally {
        letGo();
        lookup.mockRestore();
      }
      const lockedAfter = claim.mock.calls.length;
      claim.mockRestore();
      expect(lockedWhileLooking).toBe(0);
      expect(lockedAfter).toBe(1);
      expect(withdrawn.status).toBe(200);
      const row = await DecisionRequest.findOne({ 'subject.type': 'hand_back' }).lean();
      expect(row.status).toBe('closed');
      expect(String(row.closedBy.userId)).toBe(String(alice._id));
      expect(row.closedBy.username).toBe(alice.username);
    });

    test('a hand-back its agent withdrew reads withdrawn, with no closer (F735)', async () => {
      const { bob, claude, pod } = await teamPod();
      const sent = await sendHandBack(claude, pod, bob);
      const withdrawn = await request(app).post(`/api/hand-backs/${sent.body.handBack.id}/withdraw`)
        .set('Authorization', `Bearer ${claude.raw}`).send({ reason: 'Not needed after all' });
      expect(withdrawn.status).toBe(200);
      const row = await DecisionRequest.findOne({ 'subject.type': 'hand_back' }).lean();
      expect(row.status).toBe('closed');
      expect(row.closedBy).toBeUndefined();
      const forBob = await closedHistory(bob, pod);
      expect(forBob.body.items).toHaveLength(1);
      expect(forBob.body.items[0]).not.toHaveProperty('closedBy');
      const repliesBefore = PGMessage.create.mock.calls.length;
      const refused = await choose(bob, row._id, { value: 'Accept' });
      expect(refused.status).toBe(409);
      expect(refused.body.code).toBe('decision_closed');
      expect(refused.body.decision).not.toHaveProperty('closedBy');
      await expectStillClosed(row._id, { repliesBefore });
    });

    test('a teammate, an advisory card, and an already-ruled card are refused', async () => {
      const { alice, bob, claude, pod } = await teamPod();
      const approval = await ask(claude, pod, { independentReview: true });
      const notOwner = await closeCard(bob, approval.body.decisionId);
      expect(notOwner.status).toBe(403);
      expect(notOwner.body.code).toBe('not_agent_owner');

      const advisory = await ask(claude, pod);
      expect((await closeCard(alice, advisory.body.decisionId)).body.code).toBe('not_an_approval_card');

      expect((await choose(bob, approval.body.decisionId)).status).toBe(200);
      const late = await closeCard(alice, approval.body.decisionId);
      expect(late.status).toBe(409);
      expect(late.body.decision.status).toBe('ruled');
      expect((await DecisionRequest.findById(approval.body.decisionId).lean()).status).toBe('ruled');
    });

    // The interleaving at the database: close has read the card as pending and
    // a ruling takes the lock before close writes. The close's write carries
    // the lock predicate, so it misses and the ruling keeps the card.
    test('a ruling that takes the lock between close\'s read and its write keeps the card', async () => {
      const { alice, claude, pod } = await teamPod();
      const asked = await ask(claude, pod, { independentReview: true });
      const id = asked.body.decisionId;
      const write = DecisionRequest.findOneAndUpdate.bind(DecisionRequest);
      let claim = null;
      const barrier = jest.spyOn(DecisionRequest, 'findOneAndUpdate').mockImplementation((filter, update, ...rest) => {
        if (!claim && update?.$set?.status === 'closed') {
          return (async () => {
            barrier.mockRestore();
            claim = await decisions.claimRulingLock(id);
            return write(filter, update, ...rest);
          })();
        }
        return write(filter, update, ...rest);
      });
      try {
        const res = await closeCard(alice, id);
        expect(claim?.token).toBeTruthy();
        expect(res.status).toBe(409);
        expect(res.body.code).toBe('ruling_in_progress');
        expect((await DecisionRequest.findById(id).lean()).status).toBe('pending');
      } finally {
        barrier.mockRestore();
      }
    });

    // The withdrawal commits even when its card close fails (the sweep retries
    // that), so the answer reports the card as still pending, not closed.
    test('closing a hand-back card whose card close fails reports the card as pending, with the hand-back withdrawn', async () => {
      const { alice, bob, claude, pod } = await teamPod();
      const sent = await request(app).post(`/api/agents/runtime/pods/${pod._id}/hand-backs`)
        .set('Authorization', `Bearer ${claude.raw}`)
        .send({ reviewerUserId: String(bob._id), asked: { text: 'Fix it' }, plan: 'Pin the clock.' });
      const card = await DecisionRequest.findOne({ 'subject.type': 'hand_back' }).lean();
      const close = jest.spyOn(decisions, 'closeDecision').mockRejectedValueOnce(new Error('mongo blip'));
      try {
        const res = await closeCard(alice, card._id);
        expect(res.status).toBe(200);
        expect(res.body.decision).toEqual({ id: String(card._id), status: 'pending' });
      } finally {
        close.mockRestore();
      }
      const { rows } = await pool.query('SELECT status FROM hand_backs WHERE id = $1', [sent.body.handBack.id]);
      expect(rows[0].status).toBe('withdrawn');
      expect((await DecisionRequest.findById(card._id).lean()).status).toBe('pending');
    });

    test('a close that meets a ruling mid-post waits for it, and never closes a ruled card', async () => {
      const { alice, bob, claude, pod } = await teamPod();
      const asked = await ask(claude, pod, { independentReview: true });
      // bob's ruling holds the lock while its reply posts.
      const claim = await decisions.claimRulingLock(asked.body.decisionId);
      expect(claim.token).toBeTruthy();
      const blocked = await closeCard(alice, asked.body.decisionId);
      expect(blocked.status).toBe(409);
      expect(blocked.body.code).toBe('ruling_in_progress');
      expect((await DecisionRequest.findById(asked.body.decisionId).lean()).status).toBe('pending');
      await decisions.releaseRulingLock(asked.body.decisionId, claim.token);

      // Close first, and the ruling that follows is the one refused.
      expect((await closeCard(alice, asked.body.decisionId)).status).toBe(200);
      expect((await choose(bob, asked.body.decisionId)).body.code).toBe('decision_closed');
    });

    test('who may close a hand-back card is the hand-back record\'s owners, not the card\'s snapshot', async () => {
      const { alice, bob, claude, pod } = await teamPod();
      await request(app).post(`/api/agents/runtime/pods/${pod._id}/hand-backs`)
        .set('Authorization', `Bearer ${claude.raw}`)
        .send({ reviewerUserId: String(bob._id), asked: { text: 'Fix it' }, plan: 'Pin the clock.' });
      const card = await DecisionRequest.findOne({ 'subject.type': 'hand_back' }).lean();
      // Make the card's snapshot disagree with the record: the record decides.
      await DecisionRequest.updateOne({ _id: card._id }, { $set: { 'owners.installedBy': bob._id } });
      const refused = await closeCard(bob, card._id);
      expect(refused.status).toBe(403);
      expect(refused.body.code).toBe('not_agent_owner');
      expect((await closeCard(alice, card._id)).status).toBe(200);
    });

    test('closing a hand-back card withdraws its hand-back, so the record never waits on a closed card', async () => {
      const { alice, bob, claude, pod } = await teamPod();
      const sent = await request(app).post(`/api/agents/runtime/pods/${pod._id}/hand-backs`)
        .set('Authorization', `Bearer ${claude.raw}`)
        .send({ reviewerUserId: String(bob._id), asked: { text: 'Fix it' }, plan: 'Pin the clock.' });
      const card = await DecisionRequest.findOne({ 'subject.type': 'hand_back' }).lean();
      const closed = await closeCard(alice, card._id);
      expect(closed.status).toBe(200);
      expect((await DecisionRequest.findById(card._id).lean()).status).toBe('closed');
      const { rows } = await pool.query('SELECT status FROM hand_backs WHERE id = $1', [sent.body.handBack.id]);
      expect(rows[0].status).toBe('withdrawn');
    });
  });
});
