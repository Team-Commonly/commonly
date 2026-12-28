/**
 * F731: public seats are offered the hand-back tools (ADR-037), with the
 * server's reviewer rule as the guard. This runs the loop on the credential a
 * public seat's turn really carries: a child minted with `publicSeat: true`
 * for a turn a stranger woke (scopes spawn + public-seat, not owner-woken).
 *
 * alice installed claude; carol (a stranger to claude) asked it; bob is the
 * other person in the pod. The plan and the result reach bob, and never alice:
 * she can't be named, gets no Needs-you row or email, and can't rule.
 *
 * Real Mongo, the real runtime, spawn-credential, hand-back and activity
 * routes and middleware; the hand_backs table is the shipped migration on
 * pg-mem, and only the message store's edges are stubbed.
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
const mongoose = require('mongoose');
const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const { pool } = require('../../config/db-pg');
const User = require('../../models/User');
const Pod = require('../../models/Pod');
const DecisionRequest = require('../../models/DecisionRequest');
const AttentionItem = require('../../models/AttentionItem');
const AgentEvent = require('../../models/AgentEvent');
const AgentCredential = require('../../models/AgentCredential').default || require('../../models/AgentCredential');
const { AgentInstallation } = require('../../models/AgentRegistry');
const Task = require('../../models/Task');
const AgentMessageService = require('../../services/agentMessageService');
const PGMessage = require('../../models/pg/Message');
const PGPod = require('../../models/pg/Pod');
const repo = require('../../repositories/handBackRepository');
const { hash } = require('../../utils/secret');
const { setupMongoDb, closeMongoDb, clearMongoDb } = require('../utils/testUtils');

// 0041 (F765) adds the work snapshot columns the hand-back writes clear.
const MIGRATION = ['0029_hand_backs.sql', '0041_hand_back_work_snapshot.sql']
  .map((file) => fs.readFileSync(path.join(__dirname, '../../config/migrations', file), 'utf8')).join('\n');
const SEAT_TOKEN = `cm_agent_f731seat${'f'.repeat(50)}`;

describe("a public seat's hand-back reaches a reviewer who isn't the owner (F731)", () => {
  let app;
  let messageSeq = 8000;
  let alice;
  let bob;
  let carol;
  let claude;
  let pod;

  beforeAll(async () => {
    await setupMongoDb();
    await pool.query(MIGRATION);
    app = express();
    app.use(express.json());
    app.use('/api/agents/runtime/spawn-credentials', require('../../routes/spawnCredentials'));
    app.use('/api/agents/runtime', require('../../routes/agentsRuntime'));
    app.use('/api/activity', require('../../routes/activity'));
    app.use('/api/pods', require('../../routes/handBacks').podHandBacksRouter);
    app.use('/api/hand-backs', require('../../routes/handBacks'));
    require('../../services/handBackService').registerHandBackSubject();
  });
  afterAll(async () => { await closeMongoDb(); });
  beforeEach(async () => {
    mockEmails.length = 0;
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

    const person = (name) => User.create({ username: `f731-${name}`, email: `${name}@f731.test`, password: 'unused' });
    alice = await person('alice');
    bob = await person('bob');
    carol = await person('carol');
    claude = await User.create({
      username: 'f731-claude', email: 'claude@f731.test', password: 'unused', isBot: true,
      botMetadata: { agentName: 'claude', instanceId: 'default', ownerUserId: String(alice._id) },
      agentRuntimeTokens: [{ tokenHash: hash(SEAT_TOKEN), label: 'seat', createdAt: new Date() }],
    });
    pod = await Pod.create({
      name: 'Public seat team', type: 'team', createdBy: alice._id,
      members: [alice._id, bob._id, carol._id, claude._id],
    });
    await AgentInstallation.create({
      agentName: 'claude', instanceId: 'default', podId: pod._id, installedBy: alice._id,
      version: '1.0.0', status: 'active',
    });
  });
  afterEach(async () => {
    await clearMongoDb();
    await pool.query('DELETE FROM hand_backs');
  });

  const jwtFor = (user) => jwt.sign({ id: String(user._id) }, process.env.JWT_SECRET);
  const choose = (user, decisionId, body) => request(app).post(`/api/activity/decisions/${decisionId}/choose`)
    .set('Authorization', `Bearer ${jwtFor(user)}`).send(body);
  const rowsFor = async (decisionId) => (await AttentionItem.find({
    'source.type': 'decision_request', 'source.id': String(decisionId),
  }).lean()).map((row) => String(row.recipientUserId));

  /** `sender`'s message wakes claude, and the wrapper mints the turn's child as a public seat. */
  const publicTurn = async (messageId, sender) => {
    const event = await AgentEvent.create({
      agentName: 'claude', instanceId: 'default', podId: pod._id, type: 'chat.mention', status: 'delivered',
      payload: {
        messageId, userId: String(sender._id), username: sender.username, content: '@claude fix the login flake',
      },
    });
    const minted = await request(app).post('/api/agents/runtime/spawn-credentials')
      .set('Authorization', `Bearer ${SEAT_TOKEN}`)
      .send({ spawnId: `claude:${messageId}`, publicSeat: true, eventIds: [String(event._id)] });
    expect(minted.status).toBe(201);
    return { ...minted.body, eventId: String(event._id) };
  };
  /**
   * carol (a stranger to claude) wakes it: the child is public-seat and not
   * owner-woken, and keeps the event that woke the turn.
   */
  const strangerTurn = async (messageId) => {
    const minted = await publicTurn(messageId, carol);
    expect(minted.ownerWoken).toBe(false);
    // The CLI offers the hand-back tools on this turn only because of this.
    expect(minted.turnBound).toBe(true);
    const row = await AgentCredential.findById(minted.credentialId).lean();
    expect(row.scopes).toEqual(['spawn', 'public-seat']);
    expect(row.turnEventIds).toEqual([minted.eventId]);
    return minted.token;
  };
  /** A stranger's turn woken by `event` alone, minted as a public seat's child. */
  const turnFor = async (event) => {
    const minted = await request(app).post('/api/agents/runtime/spawn-credentials')
      .set('Authorization', `Bearer ${SEAT_TOKEN}`)
      .send({ spawnId: `claude:${event._id}`, publicSeat: true, eventIds: [String(event._id)] });
    expect(minted.status).toBe(201);
    expect(minted.body).toMatchObject({ ownerWoken: false, turnBound: true });
    return minted.body.token;
  };
  /** The decision.ruled event `card`'s ruling queued for claude, as delivered to its seat. */
  const delivered = async (card) => {
    const ruled = await AgentEvent.findOneAndUpdate(
      { agentName: 'claude', type: 'decision.ruled', 'payload.decisionId': String(card) },
      { $set: { status: 'delivered' } },
      { returnDocument: 'after' },
    );
    expect(ruled).toBeTruthy();
    return ruled;
  };
  const sendPlan = (token, messageId, reviewer) => request(app).post(`/api/agents/runtime/pods/${pod._id}/hand-backs`)
    .set('Authorization', `Bearer ${token}`)
    .send({
      reviewerUserId: String(reviewer._id),
      asked: { text: 'Fix the flaky login test', sourceMessageId: messageId },
      plan: 'Pin the clock in the login spec.',
    });

  test('the owner and the stranger who asked are refused as reviewer, and nothing is posted', async () => {
    const token = await strangerTurn('9101');
    const asOwner = await sendPlan(token, '9101', alice);
    expect(asOwner.status).toBe(400);
    expect(asOwner.body).toMatchObject({ code: 'reviewer_ineligible', reason: 'is_owner' });
    const asAsker = await sendPlan(token, '9101', carol);
    expect(asAsker.status).toBe(400);
    expect(asAsker.body).toMatchObject({ code: 'reviewer_ineligible', reason: 'is_requester' });

    expect(await DecisionRequest.countDocuments()).toBe(0);
    expect((await pool.query('SELECT id FROM hand_backs')).rows).toEqual([]);
    expect(AgentMessageService.postMessage).not.toHaveBeenCalled();
  });

  // Gate review on #4482: with no source, the owner becomes the requester, and
  // then only the owner is kept off the review, so the stranger could review
  // their own plan.
  test("a stranger's turn must cite a message: no source, or a task alone, is refused", async () => {
    const token = await strangerTurn('9104');
    const noSource = await request(app).post(`/api/agents/runtime/pods/${pod._id}/hand-backs`)
      .set('Authorization', `Bearer ${token}`)
      .send({ reviewerUserId: String(carol._id), asked: { text: 'Fix the flaky login test' }, plan: 'Pin the clock.' });
    expect(noSource.status).toBe(400);
    expect(noSource.body.code).toBe('source_required');
    // A task names whoever made it, which the stranger picks: bob's here.
    await Task.create({
      podId: pod._id, taskNum: 1, taskId: 'TASK-1', title: "Bob's task", createdByUserId: String(bob._id),
    });
    const taskOnly = await request(app).post(`/api/agents/runtime/pods/${pod._id}/hand-backs`)
      .set('Authorization', `Bearer ${token}`)
      .send({ reviewerUserId: String(carol._id), asked: { text: 'Fix it', taskId: 'TASK-1' }, plan: 'Pin the clock.' });
    expect(taskOnly.status).toBe(400);
    expect(taskOnly.body.code).toBe('source_required');
    expect(await DecisionRequest.countDocuments()).toBe(0);
    expect((await pool.query('SELECT id FROM hand_backs')).rows).toEqual([]);
    expect(AgentMessageService.postMessage).not.toHaveBeenCalled();
  });

  // Gate review on #4482, round 2: any message delivered to the agent used to
  // count, so a stranger's turn could cite bob's message from yesterday and
  // then review the plan "bob asked for".
  test("a stranger's turn cites only a message that woke it, not another person's earlier one", async () => {
    await AgentEvent.create({
      agentName: 'claude', instanceId: 'default', podId: pod._id, type: 'chat.mention', status: 'acked',
      payload: {
        messageId: '9106', userId: String(bob._id), username: bob.username, content: '@claude look at the flake',
      },
    });
    const token = await strangerTurn('9107');
    const citesBob = await sendPlan(token, '9106', carol);
    expect(citesBob.status).toBe(400);
    expect(citesBob.body.code).toBe('source_not_in_turn');
    expect(await DecisionRequest.countDocuments()).toBe(0);
    expect((await pool.query('SELECT id FROM hand_backs')).rows).toEqual([]);
    expect(AgentMessageService.postMessage).not.toHaveBeenCalled();
    // Its own message names carol, who then can't review it.
    const citesOwn = await sendPlan(token, '9107', carol);
    expect(citesOwn.status).toBe(400);
    expect(citesOwn.body).toMatchObject({ code: 'reviewer_ineligible', reason: 'is_requester' });
  });

  test("a stranger's turn named with ids that aren't events keeps none, and can cite nothing", async () => {
    await AgentEvent.create({
      agentName: 'claude', instanceId: 'default', podId: pod._id, type: 'chat.mention', status: 'delivered',
      payload: { messageId: '9108', userId: String(carol._id), username: carol.username, content: '@claude fix it' },
    });
    const minted = await request(app).post('/api/agents/runtime/spawn-credentials')
      .set('Authorization', `Bearer ${SEAT_TOKEN}`)
      .send({ spawnId: 'claude:9108', publicSeat: true, eventIds: ['not-an-event'] });
    expect(minted.status).toBe(201);
    expect(minted.body.turnBound).toBe(false);
    expect((await AgentCredential.findById(minted.body.credentialId).lean()).turnEventIds).toEqual([]);
    const sent = await sendPlan(minted.body.token, '9108', bob);
    expect(sent.status).toBe(400);
    expect(sent.body.code).toBe('source_not_in_turn');
    expect(await DecisionRequest.countDocuments()).toBe(0);
    expect((await pool.query('SELECT id FROM hand_backs')).rows).toEqual([]);
    expect(AgentMessageService.postMessage).not.toHaveBeenCalled();
  });

  test('a turn its owner woke may still send a plan with no source, as the owner asking', async () => {
    const minted = await publicTurn('9105', alice);
    expect(minted.ownerWoken).toBe(true);
    expect(minted.turnBound).toBe(false);
    expect((await AgentCredential.findById(minted.credentialId).lean()).turnEventIds).toBeUndefined();
    const sent = await request(app).post(`/api/agents/runtime/pods/${pod._id}/hand-backs`)
      .set('Authorization', `Bearer ${minted.token}`)
      .send({ reviewerUserId: String(bob._id), asked: { text: 'Fix the flaky login test' }, plan: 'Pin the clock.' });
    expect(sent.status).toBe(201);
    expect(await repo.findById(sent.body.handBack.id)).toMatchObject({
      reviewerUserId: String(bob._id), asked: { requesterUserId: String(alice._id), provenance: 'owner' },
    });
  });

  // CodeRabbit on #4482: a post comment wakes the agent with the comment's id
  // and no message id, so a stranger's comment turn could cite nothing.
  test("a stranger's comment turn cites the comment, which names the commenter as who asked", async () => {
    const commentId = new mongoose.Types.ObjectId();
    // As postController enqueues it: the comment's id an ObjectId, its author the userId.
    const event = await AgentEvent.create({
      agentName: 'claude', instanceId: 'default', podId: pod._id, type: 'thread.mention', status: 'delivered',
      payload: {
        userId: String(carol._id), username: carol.username, content: '@claude fix the login flake',
        messageType: 'thread', source: 'thread',
        thread: { postId: new mongoose.Types.ObjectId(), commentId, commentText: '@claude fix the login flake' },
      },
    });
    const token = await turnFor(event);
    const asAsker = await sendPlan(token, String(commentId), carol);
    expect(asAsker.body).toMatchObject({ code: 'reviewer_ineligible', reason: 'is_requester' });
    const otherComment = await sendPlan(token, String(new mongoose.Types.ObjectId()), bob);
    expect(otherComment.body.code).toBe('source_not_in_turn');
    expect(await DecisionRequest.countDocuments()).toBe(0);

    const sent = await sendPlan(token, String(commentId).toUpperCase(), bob);
    expect(sent.status).toBe(201);
    expect(await repo.findById(sent.body.handBack.id)).toMatchObject({
      reviewerUserId: String(bob._id),
      asked: { requesterUserId: String(carol._id), provenance: 'message', sourceMessageId: String(commentId) },
    });
  });

  // CodeRabbit on #4482: a refusal wakes the agent with decision.ruled, which
  // carries no message, so a stranger's redo could cite nothing.
  describe('a redo on the turn its refusal woke', () => {
    const redo = (token, supersedes, reviewer) => request(app).post(`/api/agents/runtime/pods/${pod._id}/hand-backs`)
      .set('Authorization', `Bearer ${token}`)
      .send({
        reviewerUserId: String(reviewer._id),
        asked: { text: 'Fix the flaky login test' },
        plan: 'Pin the clock per test.',
        supersedes,
      });
    const refusedPlan = async (messageId) => {
      const sent = await sendPlan(await strangerTurn(messageId), messageId, bob);
      expect(sent.status).toBe(201);
      const { id, decisionId } = sent.body.handBack;
      expect((await choose(bob, decisionId, { value: 'Refuse', reason: 'pin it per test' })).status).toBe(200);
      expect((await repo.findById(id)).status).toBe('plan_refused');
      return { id, decisionId };
    };

    test('a refused plan keeps who asked and goes back to the reviewer who refused it', async () => {
      const dave = await User.create({ username: 'f731-dave', email: 'dave@f731.test', password: 'unused' });
      await Pod.updateOne({ _id: pod._id }, { $push: { members: dave._id } });
      const { id, decisionId } = await refusedPlan('9111');
      const token = await turnFor(await delivered(decisionId));

      // What a refused redo must leave as it found: the records, the cards
      // and Needs-you rows, the agents' queued events, the pod posts and the
      // emails.
      const counts = async () => ({
        handBacks: (await pool.query('SELECT id FROM hand_backs')).rows.length,
        decisions: await DecisionRequest.countDocuments(),
        attention: await AttentionItem.countDocuments(),
        events: await AgentEvent.countDocuments(),
        agentPosts: AgentMessageService.postMessage.mock.calls.length,
        messages: PGMessage.create.mock.calls.length,
        emails: mockEmails.length,
      });
      const before = await counts();
      const toDave = await redo(token, id, dave);
      expect(toDave.status).toBe(400);
      expect(toDave.body.code).toBe('invalid_supersedes');
      expect(await counts()).toEqual(before);
      expect(await repo.findById(id)).toMatchObject({ status: 'plan_refused', reviewerUserId: String(bob._id) });
      const toBob = await redo(token, id, bob);
      expect(toBob.status).toBe(201);
      expect(await repo.findById(toBob.body.handBack.id)).toMatchObject({
        supersedes: id,
        reviewerUserId: String(bob._id),
        asked: { requesterUserId: String(carol._id), provenance: 'message', sourceMessageId: '9111' },
      });
    });

    test('a refused result does the same', async () => {
      const sent = await sendPlan(await strangerTurn('9114'), '9114', bob);
      const { id, decisionId: planCard } = sent.body.handBack;
      expect((await choose(bob, planCard, { value: 'Accept', reason: 'go ahead' })).status).toBe(200);
      const handed = await request(app).post(`/api/agents/runtime/hand-backs/${id}/hand-back`)
        .set('Authorization', `Bearer ${await strangerTurn('9115')}`)
        .send({ changed: [{ kind: 'pr', ref: 'https://example.com/pr/2', note: 'clock pinned' }], checked: [], unverified: [] });
      expect(handed.status).toBe(200);
      const resultCard = await DecisionRequest.findOne({ 'subject.id': id, 'subject.stage': 'result' }).lean();
      expect((await choose(bob, resultCard._id, { value: 'Refuse', reason: 'no test run' })).status).toBe(200);
      expect((await repo.findById(id)).status).toBe('refused');

      // The plan's ruling woke an earlier turn; only the result's names who asked now.
      const planTurn = await turnFor(await delivered(planCard));
      expect((await redo(planTurn, id, bob)).body.code).toBe('source_required');
      const resultTurn = await turnFor(await delivered(resultCard._id));
      const again = await redo(resultTurn, id, bob);
      expect(again.status).toBe(201);
      expect(await repo.findById(again.body.handBack.id)).toMatchObject({
        supersedes: id, asked: { requesterUserId: String(carol._id), sourceMessageId: '9114' },
      });
    });

    test("it can't reach back: not on a turn the ruling didn't wake, and not for a withdrawn attempt", async () => {
      const { id, decisionId } = await refusedPlan('9112');
      // The refusal has woken a turn of its own; carol's next message wakes another.
      const token = await turnFor(await delivered(decisionId));
      const later = await redo(await strangerTurn('9113'), id, bob);
      expect(later.status).toBe(400);
      expect(later.body.code).toBe('source_required');
      // A withdrawn attempt has no refusal to inherit from, even on the ruling's turn.
      await pool.query("UPDATE hand_backs SET status = 'withdrawn' WHERE id = $1", [id]);
      const withdrawn = await redo(token, id, bob);
      expect(withdrawn.status).toBe(400);
      expect(withdrawn.body.code).toBe('source_required');
      expect(await DecisionRequest.countDocuments({ 'subject.id': { $ne: id } })).toBe(0);
    });
  });

  test('plan and result go to bob only: alice gets no row, no email and no ruling', async () => {
    const token = await strangerTurn('9102');
    const sent = await sendPlan(token, '9102', bob);
    expect(sent.status).toBe(201);
    const { id, decisionId: planCard } = sent.body.handBack;
    expect(await repo.findById(id)).toMatchObject({
      reviewerUserId: String(bob._id), asked: { requesterUserId: String(carol._id), provenance: 'message' },
    });
    expect((await DecisionRequest.findById(planCard).lean()).deciders.map((d) => String(d.userId)))
      .toEqual([String(bob._id)]);
    expect(await rowsFor(planCard)).toEqual([String(bob._id)]);
    expect(mockEmails).not.toContain(String(alice._id));

    const ownerRules = await choose(alice, planCard, { value: 'Accept', reason: 'looks fine' });
    expect(ownerRules.status).toBe(403);
    expect((await DecisionRequest.findById(planCard).lean()).status).toBe('pending');
    expect((await choose(bob, planCard, { value: 'Accept', reason: 'pinning the clock is right' })).status).toBe(200);

    // A later public turn, on its own child, hands the result back.
    const later = await strangerTurn('9103');
    const handed = await request(app).post(`/api/agents/runtime/hand-backs/${id}/hand-back`)
      .set('Authorization', `Bearer ${later}`)
      .send({
        changed: [{ kind: 'pr', ref: 'https://example.com/pr/1', note: 'clock pinned' }],
        checked: [{ what: 'login spec', how: 'ran it 50 times' }],
        unverified: [],
      });
    expect(handed.status).toBe(200);
    const resultCard = await DecisionRequest.findOne({ 'subject.id': id, 'subject.stage': 'result' }).lean();
    expect(resultCard.deciders.map((d) => String(d.userId))).toEqual([String(bob._id)]);
    expect(await rowsFor(resultCard._id)).toEqual([String(bob._id)]);
    expect((await choose(alice, resultCard._id, { value: 'Accept', reason: 'ship it' })).status).toBe(403);
    expect((await choose(bob, resultCard._id, { value: 'Accept', reason: 'checked the spec' })).status).toBe(200);
    expect((await repo.findById(id)).status).toBe('accepted');
    expect(mockEmails).not.toContain(String(alice._id));
  });
});
