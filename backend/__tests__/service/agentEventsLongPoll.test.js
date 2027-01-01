/**
 * F597: `GET /api/agents/runtime/events?waitMs=` holds an empty poll open.
 *
 * An idle BYO agent polled every ~5 s, each poll paying auth plus an inbox
 * read. The long-poll lets it ask about once per 25 s. These cases pin the
 * contract: an event present answers at once; an empty inbox is held; an
 * enqueue wakes the hold promptly; a row that arrives without the in-process
 * signal (another backend process, a direct insert) is still found by the
 * periodic recheck; a client that goes away frees its hold and claims
 * nothing; and with no waitMs the verb behaves exactly as before.
 *
 * Real Mongo and the real install + token path, as in duplicateAnswer.test.js.
 */
process.env.PG_HOST = '';

jest.mock('express-rate-limit', () => {
  const actual = jest.requireActual('express-rate-limit');
  const pass = () => (_req, _res, next) => next();
  return Object.assign(pass, actual, { default: pass, rateLimit: pass });
});

const http = require('http');
const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const { setupMongoDb, closeMongoDb } = require('../utils/testUtils');

const User = require('../../models/User');
const Pod = require('../../models/Pod');
const AgentEvent = require('../../models/AgentEvent');
const { AgentRegistry, AgentInstallation } = require('../../models/AgentRegistry');
const AgentEventService = require('../../services/agentEventService');
const waiters = require('../../services/agentEventWaiters');

const JWT_SECRET = 'long-poll-test-only';
jest.setTimeout(60000);

let app;
let server;
let baseUrl;
let person;
let personToken;
let pod;
let seatToken;

const manifest = (name) => ({
  agentName: name,
  displayName: name,
  description: 'long-poll agent',
  registry: 'commonly-official',
  verified: true,
  manifest: {
    name,
    version: '1.0.0',
    capabilities: [{ name: 'memory', description: 'memory' }],
    context: { required: ['context:read'] },
    runtime: { type: 'standalone', connection: 'rest' },
  },
  latestVersion: '1.0.0',
  versions: [{ version: '1.0.0', publishedAt: new Date() }],
});

const install = async (agentName) => {
  const installed = await request(app).post('/api/registry/install').set('Authorization', `Bearer ${personToken}`)
    .send({ agentName, podId: pod._id.toString(), scopes: ['context:read'] });
  expect(installed.status === 200 ? 200 : installed.body).toBe(200);
  const res = await request(app).post(`/api/registry/pods/${pod._id}/agents/${agentName}/runtime-tokens`)
    .set('Authorization', `Bearer ${personToken}`).send({ label: `${agentName} token` });
  expect(res.status).toBe(200);
  return res.body.token;
};

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

const poll = (query = '', token = seatToken) => request(app)
  .get(`/api/agents/runtime/events${query}`)
  .set('Authorization', `Bearer ${token}`);

const timed = async (promise) => {
  const started = Date.now();
  const res = await promise;
  return { res, ms: Date.now() - started };
};

const enqueue = (content = 'hello') => AgentEventService.enqueue({
  agentName: 'alice',
  instanceId: 'default',
  podId: pod._id,
  type: 'chat.mention',
  payload: { content, messageId: `m-${Math.random()}` },
});

// Until the hold has registered: the request is in flight before the wake.
const untilHeld = async (count = 1) => {
  for (let i = 0; i < 200 && waiters.waiterCount() < count; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await sleep(10);
  }
  expect(waiters.waiterCount()).toBe(count);
};

beforeAll(async () => {
  process.env.JWT_SECRET = JWT_SECRET;
  await setupMongoDb();
  app = express();
  app.use(express.json());
  // Test hook: a request with this header loses its socket at the moment the
  // route calls res.json, so the answer never finishes (`close` without
  // `finish`), the window between the answer and its delivery.
  app.use((req, res, next) => {
    if (req.headers['x-test-drop-answer']) {
      const json = res.json.bind(res);
      res.json = (body) => {
        req.socket.destroy();
        return json(body);
      };
    }
    next();
  });
  app.use('/api/registry', require('../../routes/registry'));
  app.use('/api/agents/runtime', require('../../routes/agentsRuntime'));
  server = http.createServer(app);
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  person = await User.create({ username: 'lp-person', email: 'lp-person@test.com', password: 'password123' });
  personToken = jwt.sign({ id: person._id.toString() }, JWT_SECRET);
  await AgentRegistry.create(manifest('alice'));
});

afterAll(async () => {
  await new Promise((resolve) => { server.close(resolve); });
  await closeMongoDb();
});

beforeEach(async () => {
  await Promise.all([AgentInstallation.deleteMany({}), AgentEvent.deleteMany({})]);
  await User.updateMany({ isBot: true }, { $set: { agentRuntimeTokens: [] } });
  pod = await Pod.create({
    name: 'Long', type: 'chat', createdBy: person._id, members: [person._id], 
  });
  seatToken = await install('alice');
  await AgentEvent.deleteMany({});
});

afterEach(() => {
  expect(waiters.waiterCount()).toBe(0);
  expect(waiters.heldSlotCount()).toBe(0);
  // Shutdown waits on this count (hostedShutdownService): it must not leak.
  expect(waiters.heldPollCount()).toBe(0);
});

describe('clampWaitMs', () => {
  test('absent, zero, negative or junk means no hold; large values clamp to 25s', () => {
    expect(waiters.clampWaitMs(undefined)).toBe(0);
    expect(waiters.clampWaitMs('')).toBe(0);
    expect(waiters.clampWaitMs('0')).toBe(0);
    expect(waiters.clampWaitMs('-5')).toBe(0);
    expect(waiters.clampWaitMs('abc')).toBe(0);
    expect(waiters.clampWaitMs(['1000'])).toBe(0);
    expect(waiters.clampWaitMs('1500')).toBe(1500);
    expect(waiters.clampWaitMs('600000')).toBe(waiters.MAX_WAIT_MS);
    expect(waiters.MAX_WAIT_MS).toBe(25000);
  });
});

describe('GET /events?waitMs', () => {
  test('an event already pending answers at once, claimed as before', async () => {
    const event = await enqueue('already here');
    const { res, ms } = await timed(poll('?waitMs=5000'));
    expect(res.status).toBe(200);
    expect(ms).toBeLessThan(1000);
    expect(res.body.events.map((e) => String(e._id))).toEqual([String(event._id)]);
    const row = await AgentEvent.findById(event._id).lean();
    expect(row.status).toBe('delivered');
    expect(res.body.events[0].payload.deliveryId).toBe(row.deliveryNonce);
  });

  test('an empty inbox is held, and an enqueue during the hold answers promptly', async () => {
    const pending = timed(poll('?waitMs=10000'));
    await untilHeld();
    await sleep(300);
    const event = await enqueue('arrived mid-hold');
    const { res, ms } = await pending;
    expect(res.status).toBe(200);
    expect(ms).toBeGreaterThanOrEqual(300);
    expect(ms).toBeLessThan(2000);
    expect(res.body.events.map((e) => String(e._id))).toEqual([String(event._id)]);
    expect((await AgentEvent.findById(event._id).lean()).status).toBe('delivered');
  });

  test('F662: a BYO seat\'s held answer carries payload.accountUse', async () => {
    await AgentInstallation.updateMany(
      { agentName: 'alice' },
      { $set: { 'config.runtime': { runtimeType: 'webhook', host: 'byo' } } },
    );
    await User.updateOne(
      { isBot: true, 'botMetadata.agentName': 'alice' },
      { $set: { 'botMetadata.ownerUserId': person._id } },
    );
    const pending = timed(poll('?waitMs=10000'));
    await untilHeld();
    await AgentEventService.enqueue({
      agentName: 'alice',
      instanceId: 'default',
      podId: pod._id,
      type: 'chat.mention',
      payload: { content: 'from the owner', messageId: 'm-owner', userId: String(person._id) },
    });
    const { res } = await pending;
    expect(res.status).toBe(200);
    expect(res.body.events[0].payload.accountUse).toEqual({
      v: 1,
      ownerUserId: String(person._id),
      ownerName: 'lp-person',
      requesterUserIds: [String(person._id)],
      requesterKind: 'human',
      pod: { type: 'chat', publicRead: false, communityListed: false, joinPolicy: 'open' },
      requesterSharesTeamPod: null,
    });
  });

  test('an empty hold that times out answers empty after about waitMs', async () => {
    const { res, ms } = await timed(poll('?waitMs=700'));
    expect(res.status).toBe(200);
    expect(res.body.events).toEqual([]);
    expect(ms).toBeGreaterThanOrEqual(650);
    expect(ms).toBeLessThan(2500);
  });

  test('a row inserted without the in-process signal is found by the recheck', async () => {
    const pending = timed(poll('?waitMs=10000'));
    await untilHeld();
    // Another backend process's enqueue: a row lands, nothing here is told.
    const row = await AgentEvent.create({
      agentName: 'alice',
      instanceId: 'default',
      podId: pod._id,
      type: 'chat.mention',
      payload: { content: 'from another process' },
    });
    const { res, ms } = await pending;
    expect(res.body.events.map((e) => String(e._id))).toEqual([String(row._id)]);
    expect(ms).toBeLessThan(waiters.RECHECK_INTERVAL_MS + 1500);
  });

  test('a digest-only inbox does not end the hold (it is not a wake)', async () => {
    const pending = timed(poll('?waitMs=800'));
    await untilHeld();
    await AgentEventService.enqueue({
      agentName: 'alice',
      instanceId: 'default',
      podId: pod._id,
      type: 'chat.mention',
      payload: { content: 'ambient', messageId: 'digest-1' },
      deliveryMode: 'digest',
    });
    const { res, ms } = await pending;
    expect(res.body.events).toEqual([]);
    expect(ms).toBeGreaterThanOrEqual(750);
  });

  test('a client that disconnects frees its hold and claims nothing', async () => {
    const req = http.get(`${baseUrl}/api/agents/runtime/events?waitMs=10000`, {
      headers: { Authorization: `Bearer ${seatToken}` },
    });
    req.on('error', () => {});
    await untilHeld();
    req.destroy();
    for (let i = 0; i < 100 && waiters.waiterCount() > 0; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await sleep(10);
    }
    expect(waiters.waiterCount()).toBe(0);
    expect(waiters.heldSlotCount()).toBe(0);
    const event = await enqueue('after the client left');
    await sleep(200);
    // Nobody returned it, so nobody may have marked it delivered.
    expect((await AgentEvent.findById(event._id).lean()).status).toBe('pending');
  });

  test('a claim the client left before receiving is put back exactly (unclaimUnsent)', async () => {
    const event = await enqueue('claimed, never sent');
    const res = await poll('');
    expect(res.body.events).toHaveLength(1);
    const before = await AgentEvent.findById(event._id).lean();
    expect(before).toMatchObject({ status: 'delivered', attempts: 1 });
    expect(await AgentEventService.unclaimUnsent(res.body.events)).toBe(1);
    const after = await AgentEvent.findById(event._id).lean();
    expect(after).toMatchObject({ status: 'pending', attempts: 0, deliveryNonce: null });
    // Fenced on the nonce: a second put-back, or one for a re-claimed row, is a no-op.
    expect(await AgentEventService.unclaimUnsent(res.body.events)).toBe(0);
    const again = await poll('');
    expect(again.body.events.map((e) => String(e._id))).toEqual([String(event._id)]);
    expect(await AgentEventService.unclaimUnsent(res.body.events)).toBe(0);
    expect((await AgentEvent.findById(event._id).lean()).status).toBe('delivered');
  });

  test('a row left off the page gets its attempt back once, whoever writes first (returnAttempts)', async () => {
    const event = await enqueue('claimed, left off the page');
    const row = () => AgentEvent.findById(event._id).lean();
    const { body: { events } } = await poll('');
    await AgentEventService.returnAttempts(events);
    expect(await row()).toMatchObject({ status: 'delivered', attempts: 0, deliveryNonce: null });
    // The client leaves now, and the hold puts back the page it claimed.
    expect(await AgentEventService.unclaimUnsent(events)).toBe(0);
    expect(await row()).toMatchObject({ status: 'delivered', attempts: 0 });

    await AgentEvent.updateOne({ _id: event._id }, { $set: { status: 'pending' } });
    const { body: { events: again } } = await poll('');
    expect(await AgentEventService.unclaimUnsent(again)).toBe(1);
    await AgentEventService.returnAttempts(again);
    expect(await row()).toMatchObject({ status: 'pending', attempts: 0 });
  });

  test('the answer to a row left off a page marks nothing read that only that page held (returnAttempts)', async () => {
    const wake = await enqueue('left off the page');
    const unread = await AgentEvent.create({
      agentName: 'alice',
      instanceId: 'default',
      podId: pod._id,
      type: 'message.posted',
      deliveryMode: 'digest',
      payload: { content: 'ambient', messageId: 'digest-2' },
    });
    const row = (event) => AgentEvent.findById(event._id).lean();
    const { body: { events } } = await poll('');
    expect(events.map((event) => String(event._id))).toEqual([String(wake._id), String(unread._id)]);
    expect((await row(wake)).digestSnapshotAt).toBeInstanceOf(Date);
    await AgentEventService.returnAttempts(events);

    // The requeue reaches the wake a pass before the context it was claimed with.
    await AgentEvent.updateOne({ _id: wake._id }, { $set: { status: 'pending' } });
    const { body: { events: again } } = await poll('');
    expect(again.map((event) => String(event._id))).toEqual([String(wake._id)]);
    const ack = await request(app).post(`/api/agents/runtime/events/${wake._id}/ack`)
      .set('Authorization', `Bearer ${seatToken}`)
      .send({ result: { outcome: 'posted' }, deliveryId: again[0].payload.deliveryId });
    expect(ack.status).toBe(200);
    expect((await row(wake)).status).toBe('acked');
    expect((await row(unread)).status).toBe('delivered');
  });

  test('a released delivery wakes a held poll', async () => {
    const event = await enqueue('handed back');
    const first = await poll('');
    const { deliveryId } = first.body.events[0].payload;
    const pending = timed(poll('?waitMs=10000'));
    await untilHeld();
    expect(await AgentEventService.releaseDelivery(String(event._id), 'alice', 'default', deliveryId)).toBe('released');
    const { res, ms } = await pending;
    expect(res.body.events.map((e) => String(e._id))).toEqual([String(event._id)]);
    expect(ms).toBeLessThan(1500);
  });

  test('a token holds at most MAX_WAITERS_PER_TOKEN polls; the next answers at once', async () => {
    const held = [];
    for (let i = 0; i < waiters.MAX_WAITERS_PER_TOKEN; i += 1) held.push(poll('?waitMs=1500'));
    // supertest sends lazily: .then() starts each request.
    const settled = held.map((p) => p.then((r) => r));
    await untilHeld(waiters.MAX_WAITERS_PER_TOKEN);
    const { res, ms } = await timed(poll('?waitMs=1500'));
    expect(res.status).toBe(200);
    expect(res.body.events).toEqual([]);
    expect(ms).toBeLessThan(1000);
    await Promise.all(settled);
  });

  test('only the hold that returns an event claims it: one event, two holds, one delivery', async () => {
    const otherToken = (await request(app).post(`/api/registry/pods/${pod._id}/agents/alice/runtime-tokens`)
      .set('Authorization', `Bearer ${personToken}`).send({ label: 'second' })).body.token;
    // Both holds reach the DB claim together: each post-wake claim waits at a
    // barrier until the other has arrived, then both race the real claim.
    const real = AgentEventService.listInboxPage.bind(AgentEventService);
    let arrived = 0;
    let openBarrier;
    const barrier = new Promise((resolve) => { openBarrier = resolve; });
    let held = false;
    const spy = jest.spyOn(AgentEventService, 'listInboxPage').mockImplementation(async (options) => {
      if (held) {
        arrived += 1;
        if (arrived === 2) openBarrier();
        await barrier;
      }
      return real(options);
    });
    try {
      const a = timed(poll('?waitMs=3000'));
      const b = timed(poll('?waitMs=3000', otherToken));
      await untilHeld(2);
      held = true;
      const event = await enqueue('one for two');
      const [ra, rb] = await Promise.all([a, b]);
      expect(arrived).toBeGreaterThanOrEqual(2);
      const returned = [...ra.res.body.events, ...rb.res.body.events];
      expect(returned.map((e) => String(e._id))).toEqual([String(event._id)]);
      const row = await AgentEvent.findById(event._id).lean();
      expect(row.status).toBe('delivered');
      expect(row.attempts).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });

  test('a carry refresh (onlyIds) is never held', async () => {
    const { res, ms } = await timed(poll('?waitMs=5000&onlyIds=0123456789abcdef01234567'));
    expect(res.body.events).toEqual([]);
    expect(ms).toBeLessThan(1000);
  });
});

describe('F662: the DM team-pod check runs on real Mongo', () => {
  // The unit tests stub Pod.aggregate; this runs the pipeline itself, where
  // aggregate skips schema casting and $setIntersection compares ObjectIds.
  test('a teammate shares a team pod; a stranger who shares only a publicRead pod does not', async () => {
    // eslint-disable-next-line global-require
    const { stampAccountUse } = require('../../services/accountUseStamp');
    const mk = (u, extra = {}) => User.create({
      username: u, email: `${u}@test.com`, password: 'password123', ...extra,
    });
    const owner = await mk('f662-owner');
    const mate = await mk('f662-mate');
    const stranger = await mk('f662-stranger');
    const bot = await mk('f662-bot', {
      isBot: true, botMetadata: { agentName: 'f662-bot', instanceId: 'default', ownerUserId: owner._id },
    });
    await Pod.create({ name: 'team', type: 'chat', createdBy: owner._id, members: [owner._id, mate._id, bot._id] });
    await Pod.create({
      name: 'open', type: 'chat', createdBy: owner._id, members: [stranger._id, bot._id], publicRead: true,
    });
    const mateRoom = await Pod.create({
      name: 'mate-room', type: 'agent-room', createdBy: mate._id, members: [mate._id, bot._id],
    });
    const strangerRoom = await Pod.create({
      name: 'stranger-room', type: 'agent-room', createdBy: stranger._id, members: [stranger._id, bot._id],
    });
    const events = [
      { type: 'chat.mention', podId: String(mateRoom._id), payload: { userId: String(mate._id) } },
      { type: 'chat.mention', podId: String(strangerRoom._id), payload: { userId: String(stranger._id) } },
    ];
    await stampAccountUse(events, {
      agentUser: bot.toObject(),
      credential: { ownerUserId: owner._id },
      installations: [{ config: { runtime: { runtimeType: 'webhook', host: 'byo' } } }],
    });
    expect(events[0].payload.accountUse.requesterSharesTeamPod).toBe(true);
    expect(events[0].payload.accountUse.pod.type).toBe('agent-room');
    expect(events[1].payload.accountUse.requesterSharesTeamPod).toBe(false);
  });
});

describe('GET /events without waitMs', () => {
  test('an empty inbox answers at once, with no hold, exactly as before', async () => {
    const { res, ms } = await timed(poll(''));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ events: [], inboxCount: 0 });
    expect(ms).toBeLessThan(1000);
    expect(waiters.waiterCount()).toBe(0);
  });

  test('waitMs=0 is the same as absent', async () => {
    const { res, ms } = await timed(poll('?waitMs=0'));
    expect(res.body).toEqual({ events: [], inboxCount: 0 });
    expect(ms).toBeLessThan(1000);
  });
});

describe('the enqueue path wakes holds', () => {
  test('notifyAgentEventWaiters fires for the enqueued identity only', async () => {
    const woken = [];
    const end = waiters.waitForAgentEvent({
      agentName: 'Alice',
      instanceId: 'default',
      timeoutMs: 2000,
      hasPending: async () => false,
      onClose: () => () => {},
    }).then((o) => woken.push(['alice', o]));
    const other = waiters.waitForAgentEvent({
      agentName: 'bob',
      instanceId: 'default',
      timeoutMs: 300,
      hasPending: async () => false,
      onClose: () => () => {},
    }).then((o) => woken.push(['bob', o]));
    await enqueue('for alice');
    await Promise.all([end, other]);
    expect(woken).toEqual(expect.arrayContaining([['alice', 'woken'], ['bob', 'timeout']]));
  });

  test('endAllWaits answers every hold and refuses new ones until reset', async () => {
    const pending = timed(poll('?waitMs=10000'));
    await untilHeld();
    waiters.endAllWaits();
    const { res, ms } = await pending;
    expect(res.body.events).toEqual([]);
    expect(ms).toBeLessThan(1500);
    const after = await timed(poll('?waitMs=10000'));
    expect(after.ms).toBeLessThan(1000);
    waiters.resetWaitersForTests();
  });
});

describe('a hold re-checks its credential before the claim a wake leads to', () => {
  // eslint-disable-next-line global-require
  const { hash } = require('../../utils/secret');
  // eslint-disable-next-line global-require
  const { revokeRuntimeTokenEverywhere } = require('../../routes/registry/tokens');

  test('a token revoked mid-hold is refused, and the event stays pending for a valid poll', async () => {
    const pending = timed(poll('?waitMs=8000'));
    await untilHeld();
    await revokeRuntimeTokenEverywhere(hash(seatToken));
    const event = await enqueue('arrived after the revoke');
    const { res, ms } = await pending;
    expect(res.status).toBe(401);
    expect(res.body.events).toBeUndefined();
    expect(ms).toBeLessThan(2000);
    expect((await AgentEvent.findById(event._id).lean()).status).toBe('pending');
    // A fresh request with the revoked token is refused the same way.
    expect((await poll('')).status).toBe(401);
    const freshToken = (await request(app).post(`/api/registry/pods/${pod._id}/agents/alice/runtime-tokens`)
      .set('Authorization', `Bearer ${personToken}`).send({ label: 'fresh' })).body.token;
    const next = await poll('', freshToken);
    expect(next.body.events.map((e) => String(e._id))).toEqual([String(event._id)]);
  });

  test('an installation made inactive mid-hold is refused, with nothing claimed', async () => {
    const pending = timed(poll('?waitMs=8000'));
    await untilHeld();
    await AgentInstallation.updateMany({ agentName: 'alice' }, { $set: { status: 'uninstalled' } });
    const event = await enqueue('arrived after the uninstall');
    const { res } = await pending;
    expect(res.status).toBe(401);
    expect((await AgentEvent.findById(event._id).lean()).status).toBe('pending');
    expect((await poll('')).status).toBe(401);
  });

  test('a still-valid token claims as before after the re-check', async () => {
    const pending = timed(poll('?waitMs=8000'));
    await untilHeld();
    const event = await enqueue('still allowed');
    const { res } = await pending;
    expect(res.status).toBe(200);
    expect(res.body.events.map((e) => String(e._id))).toEqual([String(event._id)]);
  });
});

describe('shutdown reaches a hold that is mid-claim', () => {
  test('a woken hold whose row a sibling won does not wait again once shutdown began', async () => {
    const real = AgentEventService.listInboxPage.bind(AgentEventService);
    let calls = 0;
    const spy = jest.spyOn(AgentEventService, 'listInboxPage').mockImplementation(async (options) => {
      calls += 1;
      if (calls === 2) {
        // Shutdown fires while this hold is claiming, and a sibling won the row.
        waiters.endAllWaits();
        return { events: [], inboxCount: 0 };
      }
      return real(options);
    });
    try {
      const pending = timed(poll('?waitMs=8000'));
      await untilHeld();
      waiters.notifyAgentEventWaiters('alice', 'default');
      const { res, ms } = await pending;
      expect(res.status).toBe(200);
      expect(res.body.events).toEqual([]);
      expect(ms).toBeLessThan(1500);
    } finally {
      spy.mockRestore();
      waiters.resetWaitersForTests();
    }
  });
});

describe('after a wake the hold claims from the scope a fresh request would have', () => {
  // eslint-disable-next-line global-require
  const { hash } = require('../../utils/secret');

  const enqueueIn = (podId, content) => AgentEventService.enqueue({
    agentName: 'alice', instanceId: 'default', podId, type: 'chat.mention',
    payload: { content, messageId: `m-${Math.random()}` },
  });

  test('a pod uninstalled mid-hold drops out: only the remaining pod\'s event is returned', async () => {
    const podB = await Pod.create({ name: 'Second', type: 'chat', createdBy: person._id, members: [person._id] });
    const installedB = await request(app).post('/api/registry/install').set('Authorization', `Bearer ${personToken}`)
      .send({ agentName: 'alice', podId: podB._id.toString(), scopes: ['context:read'] });
    expect(installedB.status).toBe(200);
    const pending = timed(poll('?waitMs=8000'));
    await untilHeld();
    await AgentInstallation.updateOne({ agentName: 'alice', podId: pod._id }, { $set: { status: 'uninstalled' } });
    const inA = await enqueueIn(pod._id, 'for the removed pod');
    await sleep(100);
    const inB = await enqueueIn(podB._id, 'for the remaining pod');
    const { res } = await pending;
    expect(res.status).toBe(200);
    expect(res.body.events.map((e) => String(e._id))).toEqual([String(inB._id)]);
    expect((await AgentEvent.findById(inA._id).lean()).status).toBe('pending');
  });

  test('a cloud entitlement lost mid-hold is refused like a fresh request, with nothing claimed', async () => {
    // eslint-disable-next-line global-require
    const ownership = require('../../services/cloudRuntimeOwnership');
    const pending = timed(poll('?waitMs=8000'));
    await untilHeld();
    const spy = jest.spyOn(ownership, 'cloudRuntimeMayRun').mockResolvedValue(false);
    try {
      const event = await enqueue('after the entitlement went');
      const { res } = await pending;
      expect(res.status).toBe(403);
      expect(res.body.code).toBe(ownership.CLOUD_RUN_REFUSED_REASON);
      expect((await AgentEvent.findById(event._id).lean()).status).toBe('pending');
      expect((await poll('')).status).toBe(403);
    } finally {
      spy.mockRestore();
    }
  });

  test('an embedded token whose holder stops being a bot mid-hold is refused, with nothing claimed', async () => {
    const bot = await User.findOne({ isBot: true, 'botMetadata.agentName': 'alice' });
    expect(bot.agentRuntimeTokens.some((t) => t.tokenHash === hash(seatToken))).toBe(true);
    const pending = timed(poll('?waitMs=8000'));
    await untilHeld();
    await User.updateOne({ _id: bot._id }, { $set: { isBot: false } });
    try {
      const event = await enqueue('after the holder stopped being a bot');
      const { res } = await pending;
      expect(res.status).toBe(401);
      expect((await AgentEvent.findById(event._id).lean()).status).toBe('pending');
    } finally {
      await User.updateOne({ _id: bot._id }, { $set: { isBot: true } });
    }
  });

  test('a ledger row that appears mid-hold and is revoked refuses the poll', async () => {
    // eslint-disable-next-line global-require
    const AgentCredential = require('../../models/AgentCredential');
    // eslint-disable-next-line global-require
    const { resolveSeatCredential } = require('../../services/spawnCredentialService');
    await AgentCredential.deleteMany({ tokenHash: hash(seatToken) });
    const pending = timed(poll('?waitMs=8000'));
    await untilHeld();
    const bot = await User.findOne({ isBot: true, 'botMetadata.agentName': 'alice' });
    await resolveSeatCredential({ tokenHash: hash(seatToken), agentUserId: bot._id });
    await AgentCredential.updateOne({ tokenHash: hash(seatToken) }, { $set: { status: 'revoked' } });
    const event = await enqueue('after the ledger row was revoked');
    const { res } = await pending;
    expect(res.status).toBe(401);
    expect((await AgentEvent.findById(event._id).lean()).status).toBe('pending');
    expect((await poll('')).status).toBe(401);
  });

  test('an answer whose socket closes before it finishes puts its rows back', async () => {
    const clientReq = http.get(`${baseUrl}/api/agents/runtime/events?waitMs=8000`, {
      headers: { Authorization: `Bearer ${seatToken}`, 'x-test-drop-answer': '1' },
    });
    clientReq.on('error', () => {});
    await untilHeld();
    const event = await enqueue('answered into a closed socket');
    for (let i = 0; i < 200 && waiters.heldPollCount() > 0; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await sleep(10);
    }
    let row;
    for (let i = 0; i < 40; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      row = await AgentEvent.findById(event._id).lean();
      if (row.status === 'pending') break;
      // eslint-disable-next-line no-await-in-loop
      await sleep(50);
    }
    expect(row).toMatchObject({ status: 'pending', attempts: 0 });
  });

  test('a spawn token whose bot User is gone mid-hold is refused; a valid one keeps working', async () => {
    // eslint-disable-next-line global-require
    const { resolveSeatCredential, mintSpawnCredential } = require('../../services/spawnCredentialService');
    const bot = await User.findOne({ isBot: true, 'botMetadata.agentName': 'alice' });
    const seatRow = await resolveSeatCredential({ tokenHash: hash(seatToken), agentUserId: bot._id });
    const minted = await mintSpawnCredential({
      seat: seatRow, spawnId: 'long-poll-spawn', ttlSeconds: 600, identity: { agentName: 'alice', instanceId: 'default' },
    });
    expect(minted.ok).toBe(true);
    // A valid ledger-only token: held, woken, claims.
    const first = timed(poll('?waitMs=8000', minted.token));
    await untilHeld();
    const claimed = await enqueue('for the spawn');
    expect((await first).res.body.events.map((e) => String(e._id))).toEqual([String(claimed._id)]);

    const pending = timed(poll('?waitMs=8000', minted.token));
    await untilHeld();
    await User.updateOne({ _id: bot._id }, { $set: { isBot: false } });
    try {
      const event = await enqueue('after the bot User went');
      const { res } = await pending;
      expect(res.status).toBe(401);
      expect((await AgentEvent.findById(event._id).lean()).status).toBe('pending');
      expect((await poll('', minted.token)).status).toBe(401);
    } finally {
      await User.updateOne({ _id: bot._id }, { $set: { isBot: true } });
    }
  });

  test('a client that leaves after the claim and before the answer gets its rows put back', async () => {
    const real = AgentEventService.listInboxPage.bind(AgentEventService);
    let clientReq;
    let held = false;
    const spy = jest.spyOn(AgentEventService, 'listInboxPage').mockImplementation(async (options) => {
      const page = await real(options);
      if (held && page.events.length) {
        // The claim is made; the client goes away before the answer is sent.
        clientReq.destroy();
        await sleep(100);
      }
      return page;
    });
    // The in-flight count shutdown waits on must hold through the restore: the
    // client's `close` came first, and the put-back is still to run.
    const realUnclaim = AgentEventService.unclaimUnsent.bind(AgentEventService);
    const countDuringRestore = [];
    const unclaimSpy = jest.spyOn(AgentEventService, 'unclaimUnsent').mockImplementation(async (rows) => {
      countDuringRestore.push(waiters.heldPollCount());
      await sleep(50);
      const restored = await realUnclaim(rows);
      countDuringRestore.push(waiters.heldPollCount());
      return restored;
    });
    try {
      clientReq = http.get(`${baseUrl}/api/agents/runtime/events?waitMs=8000`, {
        headers: { Authorization: `Bearer ${seatToken}` },
      });
      clientReq.on('error', () => {});
      await untilHeld();
      held = true;
      const event = await enqueue('claimed, then nobody there');
      // Reaches 0 only after the restore (the regression check).
      for (let i = 0; i < 200 && waiters.heldPollCount() > 0; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        await sleep(10);
      }
      expect(countDuringRestore).toEqual([1, 1]);
      let row;
      for (let i = 0; i < 40; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        row = await AgentEvent.findById(event._id).lean();
        if (row.status === 'pending') break;
        // eslint-disable-next-line no-await-in-loop
        await sleep(50);
      }
      expect(row).toMatchObject({ status: 'pending', attempts: 0 });
    } finally {
      spy.mockRestore();
      unclaimSpy.mockRestore();
    }
  });
});

describe('a client that left before its poll was held or answered', () => {
  const row = (event) => AgentEvent.findById(event._id).lean();
  const ids = (res) => res.body.events.map((event) => String(event._id));

  // An agent that is stopped just after it asked: its request is cut while the
  // server still reads the inbox for it.
  const leaveDuringTheFirstLook = async () => {
    const real = AgentEventService.listInboxPage.bind(AgentEventService);
    let clientReq;
    let looked;
    const firstLook = new Promise((resolve) => { looked = resolve; });
    const spy = jest.spyOn(AgentEventService, 'listInboxPage').mockImplementationOnce(async (options) => {
      const page = await real(options);
      clientReq.destroy();
      await sleep(100);
      looked(page);
      return page;
    });
    try {
      clientReq = http.get(`${baseUrl}/api/agents/runtime/events?waitMs=3000`, {
        headers: { Authorization: `Bearer ${seatToken}` },
      });
      clientReq.on('error', () => {});
      return await firstLook;
    } finally {
      spy.mockRestore();
    }
  };

  // Its socket closes as the server answers it (the hook in beforeAll).
  const loseTheAnswer = (query = '') => new Promise((resolve) => {
    http.get(`${baseUrl}/api/agents/runtime/events${query}`, {
      headers: { Authorization: `Bearer ${seatToken}`, 'x-test-drop-answer': '1' },
    }).on('error', resolve);
  });

  const untilPending = async (event) => {
    for (let i = 0; i < 40 && (await row(event)).status !== 'pending'; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await sleep(50);
    }
    await sleep(50); // the count below is noted just after the row is back
    return row(event);
  };

  // Polls in flight each time rows are put back: shutdown waits while it isn't 0.
  let inFlight;
  let unclaimSpy;
  beforeEach(() => {
    inFlight = [];
    const real = AgentEventService.unclaimUnsent.bind(AgentEventService);
    unclaimSpy = jest.spyOn(AgentEventService, 'unclaimUnsent').mockImplementation(async (rows) => {
      const restored = await real(rows);
      inFlight.push(waiters.heldPollCount());
      return restored;
    });
  });

  // On a failure the dead hold is still open; let it end before the next test.
  afterEach(async () => {
    unclaimSpy.mockRestore();
    for (let i = 0; i < 80 && waiters.waiterCount() > 0; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await sleep(50);
    }
  });

  test('its empty poll is not held, and the next message goes to the agent that is there', async () => {
    expect((await leaveDuringTheFirstLook()).events).toEqual([]);
    await sleep(50);
    expect(waiters.waiterCount()).toBe(0);
    // The agent is back and waits; only now does the message come. The wait ends
    // before the 2.5 s recheck, so it is the message that ends it.
    const pending = timed(poll('?waitMs=2000'));
    await untilHeld();
    const event = await enqueue('right after the restart');
    const { res } = await pending;
    expect(ids(res)).toEqual([String(event._id)]);
    expect(await row(event)).toMatchObject({ status: 'delivered', attempts: 1 });
  });

  test('the message its first look claimed goes back with its try, and the next poll gets it', async () => {
    const event = await enqueue('waiting when it asked');
    expect((await leaveDuringTheFirstLook()).events).toHaveLength(1);
    expect(await untilPending(event)).toMatchObject({ status: 'pending', attempts: 0 });
    expect(inFlight).toEqual([1]);
    expect(ids(await poll('?waitMs=2000'))).toEqual([String(event._id)]);
    expect(await row(event)).toMatchObject({ status: 'delivered', attempts: 1 });
  });

  test.each(['', '?waitMs=3000'])('an answer at once (%s) whose socket closes before it finishes puts its rows back', async (query) => {
    const event = await enqueue('answered into a closed socket, never held');
    await loseTheAnswer(query);
    expect(await untilPending(event)).toMatchObject({ status: 'pending', attempts: 0 });
    expect(inFlight).toEqual([1]);
  });

  test.each(['', '?waitMs=3000'])('an agent that is still there (%s) keeps its message, and no try comes back', async (query) => {
    const event = await enqueue('one delivery, one answer');
    expect(ids(await poll(query))).toEqual([String(event._id)]);
    await sleep(100);
    expect(unclaimSpy).not.toHaveBeenCalled();
    expect(await row(event)).toMatchObject({ status: 'delivered', attempts: 1 });
    expect(ids(await poll(''))).toEqual([]);
  });

  // stampAccountUse can leave a row off the page; returnAttempts gives that one its try.
  describe('with a row the account stamp left out', () => {
    const accountUse = require('../../services/accountUseStamp');

    test('the answer that is cut off gives each row one try back', async () => {
      const [served, leftOut] = [await enqueue('served'), await enqueue('left out')];
      const spy = jest.spyOn(accountUse, 'stampAccountUse').mockImplementationOnce(async (events) => events.slice(0, 1));
      try {
        await loseTheAnswer();
        expect(await untilPending(served)).toMatchObject({ status: 'pending', attempts: 0 });
        expect(await row(leftOut)).toMatchObject({ status: 'delivered', attempts: 0, deliveryNonce: null });
        expect(spy).toHaveBeenCalledTimes(1);
      } finally {
        spy.mockRestore();
      }
    });

    test('a client that leaves while the page is stamped gives each row one try back', async () => {
      const [served, leftOut] = [await enqueue('served'), await enqueue('left out')];
      let clientReq;
      const spy = jest.spyOn(accountUse, 'stampAccountUse').mockImplementationOnce(async (events) => {
        clientReq.destroy();
        await sleep(100);
        return events.slice(0, 1);
      });
      try {
        clientReq = http.get(`${baseUrl}/api/agents/runtime/events`, { headers: { Authorization: `Bearer ${seatToken}` } });
        await new Promise((resolve) => { clientReq.on('error', resolve); });
        await sleep(200);
        expect(await untilPending(served)).toMatchObject({ status: 'pending', attempts: 0 });
        expect(await untilPending(leftOut)).toMatchObject({ status: 'pending', attempts: 0 });
        expect(spy).toHaveBeenCalledTimes(1);
      } finally {
        spy.mockRestore();
      }
    });
  });

  test('the next answer marks nothing read that only the lost page held', async () => {
    const wake = await enqueue('on the lost page');
    const unread = await AgentEvent.create({
      agentName: 'alice',
      instanceId: 'default',
      podId: pod._id,
      type: 'message.posted',
      deliveryMode: 'digest',
      payload: { content: 'ambient', messageId: 'digest-3' },
    });
    const { body: { events } } = await poll('');
    expect(events.map((event) => String(event._id))).toEqual([String(wake._id), String(unread._id)]);
    expect((await row(wake)).digestSnapshotAt).toBeInstanceOf(Date);

    // Rows go back one by one, and the next poll comes after the first.
    expect(await AgentEventService.unclaimUnsent(events.slice(0, 1))).toBe(1);
    const { body: { events: again } } = await poll('');
    expect(again.map((event) => String(event._id))).toEqual([String(wake._id)]);
    expect(await AgentEventService.unclaimUnsent(events.slice(1))).toBe(1);

    const ack = await request(app).post(`/api/agents/runtime/events/${wake._id}/ack`)
      .set('Authorization', `Bearer ${seatToken}`)
      .send({ result: { outcome: 'posted' }, deliveryId: again[0].payload.deliveryId });
    expect(ack.status).toBe(200);
    expect((await row(wake)).status).toBe('acked');
    expect((await row(unread)).status).toBe('pending');
  });
});
