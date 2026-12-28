/**
 * F781 PR B: an invite can name one thing the inviter's agent did in the pod.
 * The client sends only `{ kind, refId }`; the server checks it against this
 * pod and this inviter on create AND on every read, and the anonymous preview
 * never carries a title.
 */
const express = require('express');
const request = require('supertest');
const { setupMongoDb, closeMongoDb } = require('../../utils/testUtils');

jest.mock('../../../middleware/auth', () => (req, res, next) => {
  if (!req.get('x-user')) return res.sendStatus(401);
  req.userId = req.get('x-user');
  req.user = { id: req.userId, role: 'user' };
  return next();
});
jest.mock('../../../services/outsiderGrantAgentJoinPolicy', () => ({ assertInstalledAgentMayJoinPod: jest.fn() }));

const User = require('../../../models/User');
const Pod = require('../../../models/Pod');
const Task = require('../../../models/Task').default;
const File = require('../../../models/File').default;
const { AgentInstallation } = require('../../../models/AgentRegistry');
const { PodInvite } = require('../../../models/PodInvite');
const inviteHighlight = require('../../../services/inviteHighlight');
const inviteRoutes = require('../../../routes/podInvites');

let app;
let ana;
let ben;
let reader;
let helper;
let benbot;
let pod;
let otherPod;
let taskNum = 0;
// Invite reads and writes are rate limited per key. A header of its own per
// request keys each one apart, so a 429 never reads as "no highlight".
let readKey = 0;
const ownKey = () => `test-read-${(readKey += 1)}`;

const bot = (name, display) => User.create({
  username: name, email: `${name}@bots.invalid`, password: 'test-password-123', isBot: true,
  botMetadata: { agentName: name, instanceId: 'default', ...(display ? { displayName: display } : {}) },
});
const installIn = (target, agentName, installedBy, extra = {}) => AgentInstallation.create({
  agentName, instanceId: 'default', podId: target._id, version: '1', installedBy: installedBy._id, status: 'active', ...extra,
});
const task = (target, fields = {}) => {
  taskNum += 1;
  return Task.create({
    podId: target._id, taskNum, taskId: `TASK-${taskNum}`, title: 'Draft the pricing page copy', status: 'done', ...fields,
  });
};
const file = (target, uploader, fields = {}) => File.create({
  fileName: `user-${uploader.id}-${Date.now()}-${Math.random()}.pdf`, originalName: 'launch-checklist.pdf',
  contentType: 'application/pdf', size: 100, uploadedBy: uploader._id, podId: target._id, ...fields,
});
const mint = (highlight, user = ana, target = pod) => request(app)
  .post(`/api/pods/${target.id}/invites`).set('x-user', user.id).set('authorization', ownKey())
  .send({ source: 'first-agent-post', highlight });
const preview = (token) => request(app).get(`/api/invites/${token}/preview`).set('authorization', ownKey()).expect(200);
const resolve = (token, user = reader) => request(app).get(`/api/invites/${token}`)
  .set('x-user', user.id).set('authorization', ownKey()).expect(200);
const stored = async (token) => (await PodInvite.findOne({ token }).lean()).highlight;

beforeAll(async () => {
  await setupMongoDb();
  app = express(); app.use(express.json());
  app.use('/api', inviteRoutes);
});
afterAll(closeMongoDb);

beforeEach(async () => {
  await Promise.all([User.deleteMany({}), Pod.deleteMany({}), PodInvite.deleteMany({}), Task.deleteMany({}),
    File.deleteMany({}), AgentInstallation.deleteMany({})]);
  ana = await User.create({ username: 'ana-inviter', email: 'ana@example.invalid', password: 'test-password-123' });
  ben = await User.create({ username: 'ben-member', email: 'ben@example.invalid', password: 'test-password-123' });
  reader = await User.create({ username: 'cy-reader', email: 'cy@example.invalid', password: 'test-password-123' });
  helper = await bot('helper', 'Helper');
  benbot = await bot('benbot');
  pod = await Pod.create({
    name: 'Launch prep', type: 'team', createdBy: ana._id, members: [ana._id, ben._id, helper._id, benbot._id],
  });
  otherPod = await Pod.create({ name: 'Elsewhere', type: 'team', createdBy: ana._id, members: [ana._id, helper._id] });
  await installIn(pod, 'helper', ana);
  await installIn(pod, 'benbot', ben);
  await installIn(otherPod, 'helper', ana);
});

describe('an invite that names what the inviter\'s agent did (F781)', () => {
  test('a finished task: the preview names the agent and kind only; a signed-in read adds the title', async () => {
    const done = await task(pod, { assignee: 'helper' });
    const res = await mint({ kind: 'task-done', refId: done.taskId });
    expect(res.status).toBe(201);
    expect(await stored(res.body.token)).toEqual({ kind: 'task-done', refId: done.taskId, agentUserId: helper._id });
    // The answer says what was stored, never the agent's id.
    expect(res.body.highlight).toEqual({ kind: 'task-done', refId: done.taskId });
    const anon = await preview(res.body.token);
    expect(anon.body.highlight).toEqual({ kind: 'task-done', agentName: 'Helper' });
    expect(JSON.stringify(anon.body)).not.toContain('pricing');
    expect((await resolve(res.body.token)).body.highlight).toEqual({
      kind: 'task-done', agentName: 'Helper', title: 'Draft the pricing page copy',
    });
  });

  test('a shared file works the same way, and the list shows the kind and ref but no agent id', async () => {
    const shared = await file(pod, helper);
    const res = await mint({ kind: 'file-shared', refId: shared.fileName });
    expect((await preview(res.body.token)).body.highlight).toEqual({ kind: 'file-shared', agentName: 'Helper' });
    expect((await resolve(res.body.token)).body.highlight.title).toBe('launch-checklist.pdf');
    const list = await request(app).get(`/api/pods/${pod.id}/invites`).set('x-user', ana.id).expect(200);
    expect(list.body.find((row) => row.token === res.body.token).highlight)
      .toEqual({ kind: 'file-shared', refId: shared.fileName });
    // Only its maker's card reads it: another member's list carries none.
    const theirs = await request(app).get(`/api/pods/${pod.id}/invites`).set('x-user', ben.id)
      .set('authorization', ownKey()).expect(200);
    expect(theirs.body.find((row) => row.token === res.body.token).highlight).toBeNull();
    expect(theirs.body.find((row) => row.token === res.body.token)).not.toHaveProperty('highlighted');
    expect(list.body.find((row) => row.token === res.body.token).highlighted).toBe(true);
  });

  test('the list re-checks only the maker\'s five newest highlighted links; every one says it named work', async () => {
    const done = await task(pod, { assignee: 'helper' });
    const tokens = [];
    for (let i = 0; i < 7; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      const { token } = (await mint({ kind: 'task-done', refId: done.taskId })).body;
      // Distinct times, oldest first; the model's timestamps would refuse this write.
      // eslint-disable-next-line no-await-in-loop
      await PodInvite.collection.updateOne({ token }, { $set: { createdAt: new Date(Date.UTC(2026, 11, 1, 0, i)) } });
      tokens.push(token);
    }
    const plain = (await mint(undefined)).body.token;
    const bens = (await mint({ kind: 'task-done', refId: done.taskId }, ben)).body.token;

    const rechecks = jest.spyOn(inviteHighlight, 'showHighlight');
    let list;
    try {
      list = await request(app).get(`/api/pods/${pod.id}/invites`).set('x-user', ana.id)
        .set('authorization', ownKey()).expect(200);
      // Seven of the caller's links name work; one list request re-checks five.
      expect(rechecks).toHaveBeenCalledTimes(5);
    } finally {
      rechecks.mockRestore();
    }
    const row = (token) => list.body.find((entry) => entry.token === token);
    tokens.slice(2).forEach((token) => expect(row(token)).toMatchObject({
      highlight: { kind: 'task-done', refId: done.taskId }, highlighted: true,
    }));
    tokens.slice(0, 2).forEach((token) => expect(row(token)).toMatchObject({ highlight: null, highlighted: true }));
    expect(row(plain).highlight).toBeNull();
    expect(row(plain)).not.toHaveProperty('highlighted');
    expect(row(bens)).not.toHaveProperty('highlighted');
  });

  test('only links the card could reuse count toward the five: used-up links and other placements don\'t', async () => {
    const done = await task(pod, { assignee: 'helper' });
    const at = (token, minute, extra = {}) => PodInvite.collection.updateOne(
      { token }, { $set: { createdAt: new Date(Date.UTC(2026, 11, 1, 0, minute)), ...extra } },
    );
    const usable = [];
    for (let i = 0; i < 5; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      const { token } = (await mint({ kind: 'task-done', refId: done.taskId })).body;
      // eslint-disable-next-line no-await-in-loop
      await at(token, i);
      usable.push(token);
    }
    // Newer than all five, but no card can reuse them: one is used up, one
    // was made for another placement.
    const usedUp = (await mint({ kind: 'task-done', refId: done.taskId })).body.token;
    await at(usedUp, 10, { maxUses: 1, useCount: 1 });
    const elsewhere = (await mint({ kind: 'task-done', refId: done.taskId })).body.token;
    await at(elsewhere, 11, { source: 'solo-pod' });

    const rechecks = jest.spyOn(inviteHighlight, 'showHighlight');
    let list;
    try {
      list = await request(app).get(`/api/pods/${pod.id}/invites?source=first-agent-post`).set('x-user', ana.id)
        .set('authorization', ownKey()).expect(200);
      expect(rechecks).toHaveBeenCalledTimes(5);
    } finally {
      rechecks.mockRestore();
    }
    const row = (token) => list.body.find((entry) => entry.token === token);
    usable.forEach((token) => expect(row(token).highlight).toEqual({ kind: 'task-done', refId: done.taskId }));
    [usedUp, elsewhere].forEach((token) => expect(row(token)).toMatchObject({ highlight: null, highlighted: true }));
  });

  test.each([
    ['an unknown placement', '?source=bogus'],
    ['a repeated placement', '?source=first-agent-post&source=first-agent-post'],
  ])('%s names none, so links for every placement count toward the five', async (_label, query) => {
    const done = await task(pod, { assignee: 'helper' });
    const at = (token, minute, extra = {}) => PodInvite.collection.updateOne(
      { token }, { $set: { createdAt: new Date(Date.UTC(2026, 11, 1, 0, minute)), ...extra } },
    );
    const here = [];
    for (let i = 0; i < 5; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      const { token } = (await mint({ kind: 'task-done', refId: done.taskId })).body;
      // eslint-disable-next-line no-await-in-loop
      await at(token, i);
      here.push(token);
    }
    // The newest link is for another placement. Named, the placement would
    // leave it out; unnamed, it takes the fifth slot from the oldest link here.
    const elsewhere = (await mint({ kind: 'task-done', refId: done.taskId })).body.token;
    await at(elsewhere, 11, { source: 'solo-pod' });

    const list = await request(app).get(`/api/pods/${pod.id}/invites${query}`).set('x-user', ana.id)
      .set('authorization', ownKey()).expect(200);
    const row = (token) => list.body.find((entry) => entry.token === token);
    expect(row(elsewhere).highlight).toEqual({ kind: 'task-done', refId: done.taskId });
    expect(row(here[0])).toMatchObject({ highlight: null, highlighted: true });
    here.slice(1).forEach((token) => expect(row(token).highlight).toEqual({ kind: 'task-done', refId: done.taskId }));
  });

  test('links made in the same instant are taken newest first, so the fifth is never arbitrary', async () => {
    const done = await task(pod, { assignee: 'helper' });
    const same = new Date(Date.UTC(2026, 11, 1));
    const tokens = [];
    for (let i = 0; i < 7; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      const { token } = (await mint({ kind: 'task-done', refId: done.taskId })).body;
      // eslint-disable-next-line no-await-in-loop
      await PodInvite.collection.updateOne({ token }, { $set: { createdAt: same } });
      tokens.push(token);
    }
    const list = await request(app).get(`/api/pods/${pod.id}/invites`).set('x-user', ana.id)
      .set('authorization', ownKey()).expect(200);
    // Made in order by one process, so here the later id is the newer link.
    // Across servers the tie-break is only fixed, not by time.
    expect(list.body.map((entry) => entry.token)).toEqual([...tokens].reverse());
    const row = (token) => list.body.find((entry) => entry.token === token);
    tokens.slice(2).forEach((token) => expect(row(token).highlight).toEqual({ kind: 'task-done', refId: done.taskId }));
    tokens.slice(0, 2).forEach((token) => expect(row(token)).toMatchObject({ highlight: null, highlighted: true }));
  });

  // The card sends the highlight it would reuse a link for: the work it names
  // (`<kind>:<refId>`), or `none`. Only links stored with that highlight take
  // a re-check, so newer links for other work never push its own past the cap.
  describe('the card sends its highlight with the list read', () => {
    const at = (token, minute) => PodInvite.collection.updateOne(
      { token }, { $set: { createdAt: new Date(Date.UTC(2026, 11, 1, 0, minute)) } },
    );
    let mine;
    let mineToken;
    let others;
    beforeEach(async () => {
      mine = await task(pod, { assignee: 'helper' });
      mineToken = (await mint({ kind: 'task-done', refId: mine.taskId })).body.token;
      await at(mineToken, 0);
      const other = await task(pod, { assignee: 'helper' });
      others = [];
      for (let i = 0; i < 5; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        const { token } = (await mint({ kind: 'task-done', refId: other.taskId })).body;
        // eslint-disable-next-line no-await-in-loop
        await at(token, i + 1);
        others.push(token);
      }
    });
    const list = async (query) => {
      const rechecks = jest.spyOn(inviteHighlight, 'showHighlight');
      try {
        const res = await request(app).get(`/api/pods/${pod.id}/invites${query}`).set('x-user', ana.id)
          .set('authorization', ownKey()).expect(200);
        const row = (token) => res.body.find((entry) => entry.token === token);
        return { row, rechecks: rechecks.mock.calls.length };
      } finally {
        rechecks.mockRestore();
      }
    };

    test('five newer links for other work don\'t push the card\'s own work link out', async () => {
      const { row, rechecks } = await list(
        `?source=first-agent-post&highlight=${encodeURIComponent(`task-done:${mine.taskId}`)}`,
      );
      expect(row(mineToken)).toMatchObject({ highlight: { kind: 'task-done', refId: mine.taskId }, highlighted: true });
      others.forEach((token) => expect(row(token)).toMatchObject({ highlight: null, highlighted: true }));
      expect(rechecks).toBe(1);
    });

    test('`none` re-checks no highlighted link, and every one still says it named work', async () => {
      const { row, rechecks } = await list('?source=first-agent-post&highlight=none');
      expect(rechecks).toBe(0);
      [mineToken, ...others].forEach((token) => expect(row(token))
        .toMatchObject({ highlight: null, highlighted: true }));
    });

    test('no key keeps today\'s behaviour: the five newest are re-checked and the oldest falls out', async () => {
      const { row, rechecks } = await list('?source=first-agent-post');
      expect(rechecks).toBe(5);
      expect(row(mineToken)).toMatchObject({ highlight: null, highlighted: true });
      others.forEach((token) => expect(row(token).highlight).not.toBeNull());
    });

    test.each([
      ['an operator object', '&highlight[$ne]=x'],
      ['an array', `&highlight=none&highlight=${encodeURIComponent('task-done:TASK-1')}`],
      ['an unknown kind', `&highlight=${encodeURIComponent('task-open:TASK-1')}`],
      ['no ref', `&highlight=${encodeURIComponent('task-done:')}`],
      ['a ref past the length cap', `&highlight=task-done:${'a'.repeat(201)}`],
      ['no separator', '&highlight=task-done'],
    ])('a malformed key (%s) is ignored, as no key', async (_label, query) => {
      const { row, rechecks } = await list(`?source=first-agent-post${query}`);
      expect(rechecks).toBe(5);
      expect(row(mineToken)).toMatchObject({ highlight: null, highlighted: true });
    });

    test('the key keeps the placement rule: a link for another placement is not re-checked', async () => {
      await PodInvite.collection.updateOne({ token: mineToken }, { $set: { source: 'solo-pod' } });
      const { row, rechecks } = await list(
        `?source=first-agent-post&highlight=${encodeURIComponent(`task-done:${mine.taskId}`)}`,
      );
      expect(rechecks).toBe(0);
      expect(row(mineToken)).toMatchObject({ highlight: null, highlighted: true });
    });
  });

  test('a long title is capped at 80 characters', async () => {
    const done = await task(pod, { assignee: 'helper', title: 'x'.repeat(200) });
    const res = await mint({ kind: 'task-done', refId: done.taskId });
    const { title } = (await resolve(res.body.token)).body.highlight;
    expect(title.length).toBeLessThanOrEqual(80);
    expect(title.endsWith('…')).toBe(true);
  });

  describe('refuses a ref that is not the inviter\'s agent\'s work in this pod, and still makes the invite', () => {
    const refused = async (highlight, user = ana) => {
      const res = await mint(highlight, user);
      expect(res.status).toBe(201);
      // The answer says the highlight was dropped, so the card can stop promising it.
      expect(res.body.highlight).toBeNull();
      expect(await stored(res.body.token)).toBeUndefined();
      expect((await preview(res.body.token)).body.highlight).toBeUndefined();
    };
    test('a task in another pod', async () => {
      const elsewhere = await task(otherPod, { assignee: 'helper' });
      await refused({ kind: 'task-done', refId: elsewhere.taskId });
    });
    test('a task not done yet', async () => {
      const open = await task(pod, { assignee: 'helper', status: 'pending' });
      await refused({ kind: 'task-done', refId: open.taskId });
    });
    test('a task done by an agent someone else installed', async () => {
      const bens = await task(pod, { assignee: 'benbot' });
      await refused({ kind: 'task-done', refId: bens.taskId });
    });
    test('a task assigned to a person', async () => {
      const mine = await task(pod, { assignee: 'ben-member' });
      await refused({ kind: 'task-done', refId: mine.taskId });
    });
    test('a file a person uploaded', async () => {
      const bens = await file(pod, ben);
      await refused({ kind: 'file-shared', refId: bens.fileName });
    });
    test('a file a person uploaded, even when their row carries an installed agent\'s metadata', async () => {
      // A person account is never the agent, whatever stale bot fields it holds.
      const lookalike = await User.create({
        username: 'helper-lookalike', email: 'lookalike@example.invalid', password: 'test-password-123', isBot: false,
        botMetadata: { agentName: 'helper', instanceId: 'default' },
      });
      const theirs = await file(pod, lookalike);
      await refused({ kind: 'file-shared', refId: theirs.fileName });
    });
    test('a file in another pod', async () => {
      const elsewhere = await file(otherPod, helper);
      await refused({ kind: 'file-shared', refId: elsewhere.fileName });
    });
    test('a file another person\'s agent shared', async () => {
      const bens = await file(pod, benbot);
      await refused({ kind: 'file-shared', refId: bens.fileName });
    });
    test('an unknown kind, a missing or non-string ref, a ref that does not exist', async () => {
      const done = await task(pod, { assignee: 'helper' });
      await refused({ kind: 'message', refId: done.taskId });
      await refused({ kind: 'task-done' });
      await refused({ kind: 'task-done', refId: { $ne: null } });
      await refused({ kind: 'task-done', refId: 'TASK-999' });
      await refused('task-done');
    });
    test('a ref the inviter passes for someone else\'s agent, even as that agent\'s installer\'s pod-mate', async () => {
      const bens = await task(pod, { assignee: 'benbot' });
      await refused({ kind: 'task-done', refId: bens.taskId }, ana);
      const helpers = await task(pod, { assignee: 'helper' });
      await refused({ kind: 'task-done', refId: helpers.taskId }, ben);
    });
  });

  describe('re-checks on every read, and drops the line when the work no longer checks out', () => {
    let done;
    let token;
    beforeEach(async () => {
      done = await task(pod, { assignee: 'helper' });
      ({ token } = (await mint({ kind: 'task-done', refId: done.taskId })).body);
      expect((await preview(token)).body.highlight).toBeDefined();
    });
    test('the task was reopened', async () => {
      await Task.updateOne({ _id: done._id }, { status: 'pending' });
      expect((await preview(token)).body.highlight).toBeUndefined();
      expect((await resolve(token)).body.highlight).toBeUndefined();
    });
    test('the task was deleted', async () => {
      await Task.deleteOne({ _id: done._id });
      expect((await preview(token)).body.highlight).toBeUndefined();
    });
    test('the task was reassigned to another person\'s agent', async () => {
      await Task.updateOne({ _id: done._id }, { assignee: 'benbot' });
      expect((await resolve(token)).body.highlight).toBeUndefined();
      // The maker's own list drops it too, so their card makes a new link, and
      // says the link named work, so a card naming none doesn't reuse it.
      const list = await request(app).get(`/api/pods/${pod.id}/invites`).set('x-user', ana.id)
        .set('authorization', ownKey()).expect(200);
      expect(list.body.find((row) => row.token === token).highlight).toBeNull();
      expect(list.body.find((row) => row.token === token).highlighted).toBe(true);
    });
    test('the link is past its date', async () => {
      await PodInvite.updateOne({ token }, { expiresAt: new Date(Date.now() - 1000) });
      const list = await request(app).get(`/api/pods/${pod.id}/invites`).set('x-user', ana.id)
        .set('authorization', ownKey()).expect(200);
      expect(list.body.find((row) => row.token === token).highlight).toBeNull();
    });
    test('the agent was uninstalled from the pod', async () => {
      await AgentInstallation.updateOne({ podId: pod._id, agentName: 'helper' }, { status: 'uninstalled' });
      expect((await preview(token)).body.highlight).toBeUndefined();
    });
    test('a stored highlight that points at a different agent than the one recorded', async () => {
      await PodInvite.updateOne({ token }, { 'highlight.agentUserId': benbot._id });
      expect((await preview(token)).body.highlight).toBeUndefined();
    });
  });
});
