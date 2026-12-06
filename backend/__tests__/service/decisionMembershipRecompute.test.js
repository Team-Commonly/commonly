/**
 * F675: a pending decision card's Needs-you rows follow the pod's people.
 *
 * Rows are written when a card is asked. When someone leaves the pod or is
 * removed, a card that waited on them (a named decider, or the teammate on a
 * shared approval card) can now wait on people who were never told. The leave
 * and remove paths re-record each pending card in the pod. Rows are upserts
 * keyed on card and recipient: people who already hold one keep it as it is,
 * and nobody is emailed.
 *
 * Real Mongo (users, pods, installs, cards, attention rows), with the real pod,
 * agent-runtime and activity routes and their auth. The message store is
 * stubbed at its edges.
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

const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const User = require('../../models/User');
const Pod = require('../../models/Pod');
const DecisionRequest = require('../../models/DecisionRequest');
const AttentionItem = require('../../models/AttentionItem');
const { AgentInstallation } = require('../../models/AgentRegistry');
const AgentMessageService = require('../../services/agentMessageService');
const PGMessage = require('../../models/pg/Message');
const PGPod = require('../../models/pg/Pod');
const attention = require('../../services/attentionItemService');
const { hash } = require('../../utils/secret');
const { setupMongoDb, closeMongoDb, clearMongoDb } = require('../utils/testUtils');

describe('decision rows follow the pod\'s people (F675)', () => {
  let app;
  let seq = 0;
  let messageSeq = 9000;

  beforeAll(async () => {
    await setupMongoDb();
    app = express();
    app.use(express.json());
    app.use('/api/agents/runtime', require('../../routes/agentsRuntime'));
    app.use('/api/activity', require('../../routes/activity'));
    app.use('/api/pods', require('../../routes/pods'));
    app.use('/api', require('../../routes/podInvites'));
  });
  afterAll(async () => { await closeMongoDb(); });
  beforeEach(() => {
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
  });
  afterEach(async () => { await clearMongoDb(); });

  const person = async (name) => {
    seq += 1;
    return User.create({ username: `${name}-${seq}`, email: `${name}-${seq}@example.com`, password: 'unused' });
  };
  const jwtFor = (user) => jwt.sign({ id: String(user._id) }, process.env.JWT_SECRET);
  const agent = async (name) => {
    seq += 1;
    const raw = `cm_agent_${String(seq).padStart(4, '0')}${'f'.repeat(60)}`;
    const bot = await User.create({
      username: `bot${seq}${name}`, email: `bot${seq}${name}@agents.example.com`, password: 'unused', isBot: true,
      botMetadata: { agentName: name, instanceId: 'default' },
      agentRuntimeTokens: [{ tokenHash: hash(raw), label: 'test', createdAt: new Date() }],
    });
    return { bot, raw };
  };

  /** alice made the pod and installed claude; bob and carol are teammates. */
  const teamPod = async ({ withCarol = true } = {}) => {
    const alice = await person('alice');
    const bob = await person('bob');
    const carol = withCarol ? await person('carol') : null;
    const claude = await agent('claude');
    const pod = await Pod.create({
      name: `Team ${seq}`, type: 'team', createdBy: alice._id,
      members: [alice._id, bob._id, ...(carol ? [carol._id] : []), claude.bot._id],
    });
    await AgentInstallation.create({
      agentName: 'claude', instanceId: 'default', podId: pod._id, installedBy: alice._id,
      version: '1.0.0', status: 'active',
    });
    return { alice, bob, carol, claude, pod };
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
  const leave = (user, pod) => request(app)
    .post(`/api/pods/${pod._id}/leave`)
    .set('Authorization', `Bearer ${jwtFor(user)}`)
    .send({});
  const removeMember = (by, pod, member) => request(app)
    .delete(`/api/pods/${pod._id}/members/${member._id}`)
    .set('Authorization', `Bearer ${jwtFor(by)}`);
  const choose = (user, decisionId, body = { value: 'Merge' }) => request(app)
    .post(`/api/activity/decisions/${decisionId}/choose`)
    .set('Authorization', `Bearer ${jwtFor(user)}`)
    .send(body);
  // F675 joins: a pod anyone may join, the creator adding a teammate by
  // username, and an invite link.
  const join = async (user, pod) => {
    await Pod.updateOne({ _id: pod._id }, { $set: { publicRead: true, communityListed: true } });
    return request(app).post(`/api/pods/${pod._id}/join`).set('Authorization', `Bearer ${jwtFor(user)}`).send({});
  };
  const addByUsername = async (creator, pod, user) => {
    // Adding by username takes someone the creator already shares a pod with.
    await Pod.create({
      name: `Elsewhere ${seq}`, type: 'team', createdBy: creator._id, members: [creator._id, user._id],
    });
    return request(app).post(`/api/pods/${pod._id}/members`)
      .set('Authorization', `Bearer ${jwtFor(creator)}`).send({ username: user.username });
  };
  const redeemInvite = async (creator, pod, user) => {
    const invite = await request(app).post(`/api/pods/${pod._id}/invites`)
      .set('Authorization', `Bearer ${jwtFor(creator)}`).send({});
    expect(invite.status).toBe(201);
    return request(app).post(`/api/invites/${invite.body.token}/redeem`)
      .set('Authorization', `Bearer ${jwtFor(user)}`).send({});
  };
  const resolvedRowFor = (decisionId, user) => AttentionItem.findOne({
    'source.type': 'decision_request', 'source.id': String(decisionId), recipientUserId: user._id,
  }).lean();

  const openRowsFor = async (decisionId) => (await AttentionItem.find({
    'source.type': 'decision_request', 'source.id': String(decisionId), status: 'open',
  }).lean()).map((row) => String(row.recipientUserId)).sort();
  const sorted = (...users) => users.map((user) => String(user._id)).sort();

  test('a named decider who leaves hands the card to the rest of the pod, with no email', async () => {
    const { alice, bob, carol, claude, pod } = await teamPod();
    const asked = await ask(claude, pod, { deciderUserIds: [String(bob._id)] });
    expect(asked.status).toBe(201);
    expect(await openRowsFor(asked.body.decisionId)).toEqual(sorted(bob));
    mockEmails.length = 0;

    expect((await leave(bob, pod)).status).toBe(200);

    // Advisory card: with its named decider gone it falls back to everyone,
    // the same fallback a ruling uses. Bob's own row is his to keep.
    expect(await openRowsFor(asked.body.decisionId)).toEqual(sorted(alice, bob, carol));
    expect(mockEmails).toEqual([]);
    // And the people it now waits on can rule it.
    expect((await choose(carol, asked.body.decisionId)).status).toBe(200);
  });

  test('a teammate who leaves a shared approval card hands it to the owner', async () => {
    const { alice, bob, claude, pod } = await teamPod({ withCarol: false });
    const asked = await ask(claude, pod, { independentReview: true });
    expect(asked.status).toBe(201);
    // The owner can't approve their own agent's work while a teammate can.
    expect(await openRowsFor(asked.body.decisionId)).toEqual(sorted(bob));

    expect((await leave(bob, pod)).status).toBe(200);

    expect(await openRowsFor(asked.body.decisionId)).toEqual(sorted(alice, bob));
    expect(mockEmails).toEqual([]);
  });

  test('removing a named decider re-asks the rest of the pod the same way', async () => {
    const { alice, bob, carol, claude, pod } = await teamPod();
    const asked = await ask(claude, pod, { deciderUserIds: [String(bob._id)] });
    mockEmails.length = 0;

    expect((await removeMember(alice, pod, bob)).status).toBe(200);

    expect(await openRowsFor(asked.body.decisionId)).toEqual(sorted(alice, bob, carol));
    expect(mockEmails).toEqual([]);
  });

  test('a card already ruled or closed asks nobody new', async () => {
    const { bob, carol, claude, pod } = await teamPod();
    const ruled = await ask(claude, pod, { deciderUserIds: [String(bob._id)] });
    expect((await choose(bob, ruled.body.decisionId)).status).toBe(200);
    const closed = await ask(claude, pod, { deciderUserIds: [String(carol._id)] });
    await DecisionRequest.updateOne({ _id: closed.body.decisionId }, { $set: { status: 'closed' } });
    const before = await AttentionItem.countDocuments({ 'source.type': 'decision_request' });

    expect((await leave(bob, pod)).status).toBe(200);
    expect((await leave(carol, pod)).status).toBe(200);

    expect(await AttentionItem.countDocuments({ 'source.type': 'decision_request' })).toBe(before);
  });

  test('a card that still waits on someone in the pod keeps its rows as they were', async () => {
    const { alice, bob, carol, claude, pod } = await teamPod();
    const asked = await ask(claude, pod, { deciderUserIds: [String(bob._id)] });

    expect((await leave(carol, pod)).status).toBe(200);

    expect(await openRowsFor(asked.body.decisionId)).toEqual(sorted(bob));
    expect(await openRowsFor(asked.body.decisionId)).not.toContain(String(alice._id));
  });

  /** Whether the re-ask read this pod's pending cards (through a spy on find). */
  const readPendingCards = (find, pod) => find.mock.calls
    .some(([filter]) => String(filter?.podId) === String(pod._id) && filter?.status === 'pending');

  test('a failed re-ask never fails the leave', async () => {
    const { bob, claude, pod } = await teamPod();
    await ask(claude, pod, { deciderUserIds: [String(bob._id)] });
    const find = jest.spyOn(DecisionRequest, 'find').mockImplementation(() => { throw new Error('mongo away'); });

    const res = await leave(bob, pod);

    expect(readPendingCards(find, pod)).toBe(true);
    expect(res.status).toBe(200);
    expect((await Pod.findById(pod._id).lean()).members.map(String)).not.toContain(String(bob._id));
  });

  test('the re-ask returns how many pending cards it re-recorded', async () => {
    const { bob, claude, pod } = await teamPod();
    await ask(claude, pod, { deciderUserIds: [String(bob._id)] });
    await ask(claude, pod, {});
    expect(await attention.recomputeDecisionRowsForPod(pod._id)).toBe(2);
  });

  test('a newcomer gets a row on a card that falls back to any member, and only they do', async () => {
    const { alice, bob, carol, claude, pod } = await teamPod();
    const asked = await ask(claude, pod, {});
    expect(await openRowsFor(asked.body.decisionId)).toEqual(sorted(alice, bob, carol));
    const dan = await person('dan');
    mockEmails.length = 0;
    const writes = jest.spyOn(AttentionItem, 'updateOne');

    expect((await join(dan, pod)).status).toBe(200);

    expect(await openRowsFor(asked.body.decisionId)).toEqual(sorted(alice, bob, carol, dan));
    // One new row, for the person who joined; nobody is emailed.
    expect(writes.mock.calls.map(([filter]) => String(filter.recipientUserId))).toEqual([String(dan._id)]);
    expect(mockEmails).toEqual([]);
    expect((await choose(dan, asked.body.decisionId)).status).toBe(200);
  });

  test('a newcomer gets no row on a card that waits on a named decider in the pod, or takes no fallback', async () => {
    const { bob, carol, claude, pod } = await teamPod();
    const named = await ask(claude, pod, { deciderUserIds: [String(bob._id)] });
    const noFallback = await ask(claude, pod, { deciderUserIds: [String(carol._id)] });
    await DecisionRequest.updateOne({ _id: noFallback.body.decisionId }, { $set: { deciderFallback: 'none' } });
    expect((await leave(carol, pod)).status).toBe(200);
    const dan = await person('dan');

    expect((await join(dan, pod)).status).toBe(200);

    expect(await openRowsFor(named.body.decisionId)).toEqual(sorted(bob));
    expect(await openRowsFor(noFallback.body.decisionId)).toEqual(sorted(carol));
  });

  test('joining again, or a second re-ask, changes nothing', async () => {
    const { alice, bob, carol, claude, pod } = await teamPod();
    const asked = await ask(claude, pod, {});
    const dan = await person('dan');
    expect((await join(dan, pod)).status).toBe(200);
    // Everything but the timestamp the upsert touches on each pass.
    const rows = async () => (await AttentionItem.find({ 'source.type': 'decision_request' }).sort({ _id: 1 }).lean())
      .map(({ updatedAt, ...row }) => row);
    const before = await rows();

    expect((await join(dan, pod)).status).toBe(200);
    await attention.recomputeDecisionRowsForPod(pod._id, { joinedUserId: dan._id });
    await attention.recomputeDecisionRowsForPod(pod._id);

    expect(await rows()).toEqual(before);
    expect(await openRowsFor(asked.body.decisionId)).toEqual(sorted(alice, bob, carol, dan));
  });

  // F655: on an approval card the owner of the agent that did the work never
  // gets a row while someone else in the pod could rule it, and can't rule it.
  test('a newcomer on a shared approval card gets a row; the owner gets none and still can\'t rule it', async () => {
    const { alice, bob, claude, pod } = await teamPod({ withCarol: false });
    const asked = await ask(claude, pod, { independentReview: true });
    expect(await openRowsFor(asked.body.decisionId)).toEqual(sorted(bob));
    const dan = await person('dan');

    expect((await addByUsername(alice, pod, dan)).status).toBe(200);

    expect(await openRowsFor(asked.body.decisionId)).toEqual(sorted(bob, dan));
    expect((await choose(alice, asked.body.decisionId)).status).toBe(403);
    expect((await choose(dan, asked.body.decisionId)).status).toBe(200);
  });

  test('the last named decider leaving an approval card hands it to the teammates, not the owner', async () => {
    const { alice, bob, carol, claude, pod } = await teamPod();
    const asked = await ask(claude, pod, { independentReview: true, deciderUserIds: [String(bob._id)] });
    expect(await openRowsFor(asked.body.decisionId)).toEqual(sorted(bob));

    expect((await leave(bob, pod)).status).toBe(200);

    expect(await openRowsFor(asked.body.decisionId)).toEqual(sorted(bob, carol));
    expect((await choose(alice, asked.body.decisionId)).status).toBe(403);
    expect((await choose(carol, asked.body.decisionId)).status).toBe(200);
  });

  test('an owner left alone holds the card until someone joins, and gets it back when they leave', async () => {
    const { alice, bob, claude, pod } = await teamPod({ withCarol: false });
    const asked = await ask(claude, pod, { independentReview: true });
    expect((await leave(bob, pod)).status).toBe(200);
    // Alone, the owner may rule, so the card is theirs (F655's solo rule).
    expect(await openRowsFor(asked.body.decisionId)).toEqual(sorted(alice, bob));
    const dan = await person('dan');

    expect((await redeemInvite(alice, pod, dan)).status).toBe(200);

    // With a teammate back, the owner may not rule: their row leaves the
    // queue as `membership`, never as acted on, and the newcomer has it.
    expect(await openRowsFor(asked.body.decisionId)).toEqual(sorted(bob, dan));
    expect(await resolvedRowFor(asked.body.decisionId, alice))
      .toMatchObject({ status: 'resolved', resolvedBy: 'membership' });
    expect((await choose(alice, asked.body.decisionId)).status).toBe(403);

    const beforeReturn = new Date();
    expect((await leave(dan, pod)).status).toBe(200);

    const back = await resolvedRowFor(asked.body.decisionId, alice);
    expect(back.status).toBe('open');
    expect(back.resolvedBy).toBeUndefined();
    // Restamped, so a queue read whose window opened after the ask still sees it.
    expect(new Date(back.createdAt).getTime()).toBeGreaterThanOrEqual(beforeReturn.getTime());
    const queue = await attention.getOpenQueue(alice._id, { since: beforeReturn });
    expect(queue.items.map((item) => item.attentionItemId)).toContain(String(back._id));
    expect(mockEmails).toEqual([]);
    expect((await choose(alice, asked.body.decisionId)).status).toBe(200);
  });

  test('a named decider who comes back takes the card back from the fallback members', async () => {
    const { alice, bob, carol, claude, pod } = await teamPod();
    const asked = await ask(claude, pod, { deciderUserIds: [String(bob._id)] });
    expect((await leave(bob, pod)).status).toBe(200);
    expect(await openRowsFor(asked.body.decisionId)).toEqual(sorted(alice, bob, carol));

    expect((await join(bob, pod)).status).toBe(200);

    expect(await openRowsFor(asked.body.decisionId)).toEqual(sorted(bob));
    expect(await resolvedRowFor(asked.body.decisionId, carol)).toMatchObject({ resolvedBy: 'membership' });
    expect((await choose(carol, asked.body.decisionId)).status).toBe(403);
  });

  // F655's ask-time exception: an owner who was the pod's only person when the
  // card was asked holds it, and keeps the right when a teammate joins.
  test('an owner who was alone at the ask keeps the card when a teammate joins', async () => {
    const alice = await person('alice');
    const claude = await agent('claude');
    const pod = await Pod.create({
      name: `Solo ${seq}`, type: 'team', createdBy: alice._id, members: [alice._id, claude.bot._id],
    });
    await AgentInstallation.create({
      agentName: 'claude', instanceId: 'default', podId: pod._id, installedBy: alice._id,
      version: '1.0.0', status: 'active',
    });
    const asked = await ask(claude, pod, { independentReview: true });
    expect(asked.status).toBe(201);
    expect(await openRowsFor(asked.body.decisionId)).toEqual(sorted(alice));
    const dan = await person('dan');

    expect((await join(dan, pod)).status).toBe(200);

    expect(await openRowsFor(asked.body.decisionId)).toEqual(sorted(alice, dan));
    expect((await choose(alice, asked.body.decisionId)).status).toBe(200);
  });

  test('a named decider who deletes their account hands the card to the rest of the pod', async () => {
    const { alice, bob, carol, claude, pod } = await teamPod();
    const asked = await ask(claude, pod, { deciderUserIds: [String(bob._id)] });
    mockEmails.length = 0;
    // The deletion's Postgres cleanup (chat author, record openings) is not
    // what this checks; its tables aren't in this test's database.
    // eslint-disable-next-line global-require
    jest.spyOn(require('../../config/db-pg').pool, 'query').mockResolvedValue({ rows: [], rowCount: 0 });

    // eslint-disable-next-line global-require
    await require('../../services/accountDeletionService').deleteOwnAccount(String(bob._id), jwtFor(bob), 'unused');

    expect((await Pod.findById(pod._id).lean()).members.map(String)).not.toContain(String(bob._id));
    expect(await openRowsFor(asked.body.decisionId)).toEqual(expect.arrayContaining(sorted(alice, carol)));
    expect(mockEmails).toEqual([]);
  });

  test('a failed owner read gives the card back to everyone and closes nobody\'s row', async () => {
    const { alice, bob, carol, claude, pod } = await teamPod();
    const asked = await ask(claude, pod, { independentReview: true, deciderUserIds: [String(bob._id)] });
    expect((await leave(bob, pod)).status).toBe(200);
    expect((await join(bob, pod)).status).toBe(200);
    // bob is back, so carol, the teammate the card fell back to, lost hers.
    expect(await resolvedRowFor(asked.body.decisionId, carol)).toMatchObject({ resolvedBy: 'membership' });
    // A card stored before the owner snapshot resolves owners live; make that read fail.
    await DecisionRequest.updateOne({ _id: asked.body.decisionId }, { $unset: { owners: '' } });
    jest.spyOn(AgentInstallation, 'findOne').mockImplementation(() => { throw new Error('mongo away'); });

    expect((await leave(bob, pod)).status).toBe(200);

    // The failed read asks everyone, as at the ask: carol, who can rule it, has
    // her row back, and so does the owner, whose ruling would still be refused.
    expect(await openRowsFor(asked.body.decisionId)).toEqual(sorted(alice, bob, carol));
    expect(await resolvedRowFor(asked.body.decisionId, carol)).toMatchObject({ status: 'open' });

    expect((await join(bob, pod)).status).toBe(200);

    // bob is back, but with the owners unread nobody's row closes.
    expect(await openRowsFor(asked.body.decisionId)).toEqual(sorted(alice, bob, carol));
  });

  test('a failed row write never closes the row of the one person still holding the card', async () => {
    const { alice, bob, claude, pod } = await teamPod({ withCarol: false });
    const asked = await ask(claude, pod, { independentReview: true });
    expect((await leave(bob, pod)).status).toBe(200);
    expect(await resolvedRowFor(asked.body.decisionId, alice)).toMatchObject({ status: 'open' });
    const write = AttentionItem.updateOne.bind(AttentionItem);
    const refused = jest.spyOn(AttentionItem, 'updateOne').mockImplementation((filter, update, ...rest) => {
      if (update?.$setOnInsert?.source?.type === 'decision_request') return Promise.reject(new Error('write failed'));
      return write(filter, update, ...rest);
    });
    const dan = await person('dan');

    expect((await redeemInvite(alice, pod, dan)).status).toBe(200);

    const decisionWrite = ([, update]) => update?.$setOnInsert?.source?.type === 'decision_request';
    expect(refused.mock.calls.some(decisionWrite)).toBe(true);
    // dan's row never landed, so the owner keeps theirs until it does.
    expect(await resolvedRowFor(asked.body.decisionId, alice)).toMatchObject({ status: 'open' });
    expect(await resolvedRowFor(asked.body.decisionId, dan)).toBeNull();
  });

  // Two joins in a row: the first one's write fails, and the second joiner is
  // an owner, so it writes nothing. The owner who held the card keeps it,
  // since nobody who may rule holds a row yet.
  test('a join that writes nothing never closes the last row, even after a failed one', async () => {
    const { alice, bob, claude, pod } = await teamPod({ withCarol: false });
    const asked = await ask(claude, pod, { independentReview: true });
    const erin = await person('erin');
    await DecisionRequest.updateOne({ _id: asked.body.decisionId }, { $set: { 'owners.ownerUserId': erin._id } });
    expect((await leave(bob, pod)).status).toBe(200);
    expect(await resolvedRowFor(asked.body.decisionId, alice)).toMatchObject({ status: 'open' });

    const write = AttentionItem.updateOne.bind(AttentionItem);
    const refused = jest.spyOn(AttentionItem, 'updateOne').mockImplementation((filter, update, ...rest) => {
      if (update?.$setOnInsert?.source?.type === 'decision_request') return Promise.reject(new Error('write failed'));
      return write(filter, update, ...rest);
    });
    const dan = await person('dan');
    expect((await redeemInvite(alice, pod, dan)).status).toBe(200);
    refused.mockRestore();

    expect((await redeemInvite(alice, pod, erin)).status).toBe(200);

    expect(await resolvedRowFor(asked.body.decisionId, alice)).toMatchObject({ status: 'open' });
    expect(await resolvedRowFor(asked.body.decisionId, dan)).toBeNull();
    expect(await resolvedRowFor(asked.body.decisionId, erin)).toBeNull();
  });

  test('joining the instance community pod at sign-up re-asks its cards for the newcomer', async () => {
    const { alice, bob, carol, claude, pod } = await teamPod();
    const asked = await ask(claude, pod, {});
    const dan = await person('dan');
    mockEmails.length = 0;
    const previous = process.env.COMMUNITY_POD_ID;
    process.env.COMMUNITY_POD_ID = String(pod._id);
    try {
      // eslint-disable-next-line global-require
      await require('../../services/communityPodService').ensureUserInCommunityPod(dan._id);
    } finally {
      if (previous === undefined) delete process.env.COMMUNITY_POD_ID;
      else process.env.COMMUNITY_POD_ID = previous;
    }

    expect(await openRowsFor(asked.body.decisionId)).toEqual(sorted(alice, bob, carol, dan));
    expect(mockEmails).toEqual([]);
  });

  test('a failed re-ask never fails the join', async () => {
    const { claude, pod } = await teamPod();
    await ask(claude, pod, {});
    const find = jest.spyOn(DecisionRequest, 'find').mockImplementation(() => { throw new Error('mongo away'); });
    const dan = await person('dan');

    expect((await join(dan, pod)).status).toBe(200);
    expect(readPendingCards(find, pod)).toBe(true);
    expect((await Pod.findById(pod._id).lean()).members.map(String)).toContain(String(dan._id));
  });
});
