// F709: GET /api/pods/:podId/decision-cards. A pod member who isn't in a
// card's decider queue (a hand-back's requester) reads the open card behind a
// message they already have, read-only, with who it waits on. Real Mongo and
// the real route, DMService.canViewPod included; only `auth` is stubbed.
const express = require('express');
const request = require('supertest');
const mongoose = require('mongoose');

jest.mock('../../middleware/auth', () => (req, res, next) => {
  const id = req.header('x-test-user');
  if (!id) return res.status(401).json({ error: 'Not signed in' });
  req.userId = id;
  req.user = { id };
  return next();
});

const User = require('../../models/User');
const Pod = require('../../models/Pod');
const DecisionRequest = require('../../models/DecisionRequest');
const router = require('../../routes/podDecisionCards');
const { setupMongoDb, closeMongoDb, clearMongoDb } = require('../utils/testUtils');

const app = express();
app.use('/api/pods', router);

let seq = 0;
const person = (extra = {}) => {
  seq += 1;
  return User.create({
    username: `p${seq}`, email: `p${seq}@example.test`, password: 'not-a-real-password-1', ...extra,
  });
};
const decisionClass = () => Object.values(DecisionRequest.schema.path('decisionClass').enumValues)[0];
const card = (pod, extra = {}) => DecisionRequest.create({
  podId: pod._id, agentUserId: new mongoose.Types.ObjectId(), agentName: 'scribe', instanceId: 'default',
  decisionClass: decisionClass(), title: 'Plan for review: fix the flaky test', question: 'Go ahead with this plan?',
  options: [{ label: 'Accept', description: 'Go ahead.', recommended: true }, { label: 'Refuse' }],
  allowedValues: [{ value: 'Accept', reasonRequired: true }, { value: 'Refuse', reasonRequired: true }],
  status: 'pending', messageId: '501',
  subject: { type: 'hand_back', id: 'hb-1', stage: 'plan' },
  ...extra,
});
const read = (pod, viewer, messageIds = '501') => request(app)
  .get(`/api/pods/${pod._id}/decision-cards`)
  .query({ messageIds })
  .set('x-test-user', String(viewer._id));

describe('open decision cards for a pod member who is not the decider (F709)', () => {
  let requester;
  let reviewer;
  let pod;
  beforeAll(setupMongoDb);
  afterAll(closeMongoDb);
  beforeEach(async () => {
    requester = await person({ displayName: 'Carl' });
    reviewer = await person({ displayName: 'Bea Ruiz' });
    pod = await Pod.create({
      name: 'Launch', type: 'chat', createdBy: requester._id, members: [requester._id, reviewer._id],
    });
  });
  afterEach(clearMongoDb);

  test('a member reads the open card behind a message: read-only, with who it waits on by name', async () => {
    const row = await card(pod, { deciders: [{ userId: reviewer._id, username: reviewer.username }] });
    const res = await read(pod, requester);
    expect(res.status).toBe(200);
    expect(res.body.items).toEqual([{
      id: String(row._id),
      kind: 'decision',
      podId: String(pod._id),
      messageId: '501',
      actorName: 'scribe',
      title: 'Plan for review: fix the flaky test',
      detail: 'Go ahead with this plan?',
      options: [{ label: 'Accept', description: 'Go ahead.', recommended: true }, { label: 'Refuse' }],
      status: 'pending',
      subject: { type: 'hand_back', id: 'hb-1', stage: 'plan' },
      waitingOn: ['Bea Ruiz'],
      readOnly: true,
      createdAt: row.createdAt.toISOString(),
    }]);
    // Nothing that rules: the allowed values stay with the decider's queue.
    expect(res.body.items[0]).not.toHaveProperty('allowedValues');
  });

  test('a decider gone from the user table still reads by the handle stored on the card', async () => {
    const goneId = new mongoose.Types.ObjectId();
    await Pod.updateOne({ _id: pod._id }, { $push: { members: goneId } });
    await card(pod, { deciders: [{ userId: goneId, username: 'gone-reviewer' }] });
    expect((await read(pod, requester)).body.items[0].waitingOn).toEqual(['gone-reviewer']);
  });

  // The same count the ruling check makes: a decider who left the pod no
  // longer gates the card, so it doesn't wait on them. With them all gone and
  // a fallback, any member may rule, so it isn't read-only for the requester.
  test('it waits on the deciders still in the pod; with them all gone, on anyone, unless no fallback', async () => {
    const left = await person({ displayName: 'Dan Left' });
    await card(pod, {
      messageId: '501',
      deciders: [{ userId: left._id, username: left.username }, { userId: reviewer._id, username: reviewer.username }],
    });
    await card(pod, { messageId: '502', deciders: [{ userId: left._id, username: left.username }] });
    await card(pod, {
      messageId: '503', deciders: [{ userId: left._id, username: left.username }], deciderFallback: 'none',
    });
    await card(pod, { messageId: '504', deciders: [] });
    const items = (await read(pod, requester, '501,502,503,504')).body.items;
    const waiting = Object.fromEntries(items.map((item) => [item.messageId, item.waitingOn]));
    expect(waiting).toEqual({ 501: ['Bea Ruiz'], 503: ['Dan Left'] });
  });

  // The card is created before its queue rows are written, so a read in
  // between must not show a decider their own card read-only: whether they
  // may rule is decided now, by the ruling check's rule, not by their row.
  test('a card the viewer may rule is not read-only for them, with or without a queue row', async () => {
    await card(pod, { messageId: '501', deciders: [{ userId: reviewer._id, username: reviewer.username }] });
    expect((await read(pod, reviewer)).body.items).toEqual([]);
    expect((await read(pod, requester)).body.items.map((item) => item.messageId)).toEqual(['501']);
  });

  // An owner the owner rule sets aside (F655) may not rule their agent's
  // approval card while someone else can, so they read it read-only.
  test('an owner of the asking agent reads its approval card read-only', async () => {
    await card(pod, {
      messageId: '501', deciders: [], owners: { installedBy: requester._id, ownerUserId: null, at: new Date() },
    });
    expect((await read(pod, requester)).body.items.map((item) => item.waitingOn)).toEqual([[]]);
    expect((await read(pod, reviewer)).body.items).toEqual([]);
  });

  test('only open cards, only in this pod, only for the messages asked', async () => {
    const other = await Pod.create({ name: 'Other', type: 'chat', createdBy: requester._id, members: [requester._id] });
    // Bea decides these, so they're read-only for the requester.
    const byBea = { deciders: [{ userId: reviewer._id, username: reviewer.username }] };
    await card(pod, { messageId: '501', ...byBea });
    await card(pod, {
      messageId: '502',
      status: 'ruled',
      ruling: { value: 'Accept', byUserId: reviewer._id, byUsername: 'bea', at: new Date() },
    });
    await card(pod, { messageId: '503', status: 'closed', ...byBea });
    await card(pod, { messageId: '504', ...byBea });
    await card(other, { messageId: '501', ...byBea });
    const res = await read(pod, requester, '501,502,503');
    expect(res.body.items.map((item) => item.messageId)).toEqual(['501']);
    expect(res.body.items[0].podId).toBe(String(pod._id));
  });

  test('someone outside the pod reads nothing, and the pod reads as not found', async () => {
    await card(pod);
    const outsider = await person();
    const res = await read(pod, outsider);
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'Pod not found', code: 'pod_not_found' });
  });

  test('an agent DM is readable from a pod with both agents, and not from one with only one', async () => {
    const agentA = await person({ isBot: true });
    const agentB = await person({ isBot: true });
    const dm = await Pod.create({
      name: 'a-b', type: 'agent-dm', createdBy: agentA._id, members: [agentA._id, agentB._id],
    });
    await card(dm);
    await Pod.updateOne({ _id: pod._id }, { $push: { members: agentA._id } });
    expect((await read(dm, requester)).status).toBe(404);
    await Pod.updateOne({ _id: pod._id }, { $push: { members: agentB._id } });
    expect((await read(dm, requester)).status).toBe(200);
    const stranger = await person();
    expect((await read(dm, stranger)).status).toBe(404);
  });

  // canViewPod's read-only admin access, as the hand-back read beside this one
  // has. Listing surfaces drop it; this read lists nothing.
  test('an admin who is not a member reads it through canViewPod\'s admin access', async () => {
    await card(pod);
    const admin = await person({ role: 'admin' });
    expect((await read(pod, admin)).body.items).toHaveLength(1);
  });

  test('bad input is refused before any read', async () => {
    const noIds = await request(app)
      .get(`/api/pods/${pod._id}/decision-cards`)
      .set('x-test-user', String(requester._id));
    expect(noIds.status).toBe(400);
    expect((await read({ _id: 'not-an-id' }, requester)).status).toBe(404);
    const many = Array.from({ length: 201 }, (_, i) => String(i)).join(',');
    expect((await read(pod, requester, many)).status).toBe(400);
    expect((await read(pod, requester, ' , ')).body).toEqual({ items: [] });
    expect((await request(app).get(`/api/pods/${pod._id}/decision-cards?messageIds=501`)).status).toBe(401);
  });
});
