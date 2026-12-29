/**
 * F820 — a claim made during a turn is kept while that turn is still running.
 *
 * A claim is a 30-minute lease (ADR-018 D4) and nothing renewed it during a
 * long turn, so a peer could take work its holder was in the middle of. A live
 * turn already renews its event delivery every minute (POST /events/renew), and
 * that request now also renews the rows claimed in that turn.
 *
 * Real Mongo and the real routes: the events poll hands out the delivery, the
 * claim route binds the row to it, and the renew route extends it. Time is
 * moved by ageing the stored row, never by faking the clock.
 */
process.env.PG_HOST = '';
process.env.JWT_SECRET = 'tasks-claim-renewal-test-secret';

jest.mock('express-rate-limit', () => {
  const actual = jest.requireActual('express-rate-limit');
  const pass = () => (_req, _res, next) => next();
  return Object.assign(pass, actual, { default: pass, rateLimit: pass });
});
jest.mock('../../services/taskEventService', () => {
  const actual = jest.requireActual('../../services/taskEventService');
  return { ...actual, emitTaskUpdated: jest.fn(), notifyPodAgents: jest.fn().mockResolvedValue(undefined) };
});
jest.mock('../../services/systemActionLineService', () => ({
  emitSystemActionLine: jest.fn().mockResolvedValue(undefined),
}));

const express = require('express');
const request = require('supertest');
const { emitTaskUpdated, notifyPodAgents } = require('../../services/taskEventService');
const Pod = require('../../models/Pod');
const Task = require('../../models/Task');
const User = require('../../models/User');
const AgentEvent = require('../../models/AgentEvent');
const { AgentInstallation } = require('../../models/AgentRegistry');
const KernelWorkSweepService = require('../../services/kernelWorkSweepService').default;
const { hash } = require('../../utils/secret');
const {
  setupMongoDb, closeMongoDb, clearMongoDb, generateTestToken,
} = require('../utils/testUtils');

const MINUTE = 60 * 1000;
const CAP_MS = 2 * 60 * MINUTE;
const TOKENS = { holder: 'cm_agent_renewal_holder', peer: 'cm_agent_renewal_peer' };

jest.setTimeout(180000);

describe('a live turn renews the task claims made in it (F820)', () => {
  let app;
  let owner;
  let pod;
  let otherPod;
  let agents;

  const createAgent = async (name) => {
    const user = await User.create({
      username: name,
      email: `${name}@agents.commonly.local`,
      password: 'Password123!',
      verified: true,
      isBot: true,
      botType: 'agent',
      botMetadata: { agentName: name, instanceId: 'default', displayName: name },
      agentRuntimeTokens: [{ tokenHash: hash(TOKENS[name]), label: name, createdAt: new Date() }],
    });
    return user;
  };

  beforeAll(async () => {
    await setupMongoDb();
    await Task.init();
    app = express();
    app.use(express.json());
    app.use('/api/v1/tasks', require('../../routes/tasksApi'));
    app.use('/api/agents/runtime', require('../../routes/agentsRuntime'));
  });

  beforeEach(async () => {
    await clearMongoDb();
    owner = await User.create({
      username: 'renewal-owner', email: 'renewal-owner@test.com', password: 'Password123!', verified: true,
    });
    agents = { holder: await createAgent('holder'), peer: await createAgent('peer') };
    const members = [owner._id, agents.holder._id, agents.peer._id];
    pod = await Pod.create({ name: 'Renewal', type: 'team', createdBy: owner._id, members });
    otherPod = await Pod.create({ name: 'Elsewhere', type: 'team', createdBy: owner._id, members });
    for (const where of [pod, otherPod]) {
      for (const agentName of ['holder', 'peer']) {
        // eslint-disable-next-line no-await-in-loop
        await AgentInstallation.create({
          agentName, instanceId: 'default', podId: where._id, version: '1.0.0', installedBy: owner._id,
        });
      }
    }
    await Task.create({
      podId: pod._id, taskNum: 1, taskId: 'TASK-001', title: 'the long job', status: 'pending',
    });
    emitTaskUpdated.mockClear();
    notifyPodAgents.mockClear();
  });

  afterAll(async () => {
    await clearMongoDb();
    await closeMongoDb();
  });

  const as = (who, method, path, body) => {
    const token = TOKENS[who] || generateTestToken(owner._id);
    const call = request(app)[method](path).set('Authorization', `Bearer ${token}`);
    return method === 'get' ? call : call.send(body || {});
  };
  const wake = (who = 'holder', where = pod) => AgentEvent.create({
    agentName: who, instanceId: 'default', podId: where._id, type: 'chat.mention', payload: { content: 'go' },
  });
  // What the wrapper does: poll, then hold the delivery for the whole turn.
  const startTurn = async (who = 'holder') => {
    const res = await as(who, 'get', '/api/agents/runtime/events');
    expect(res.status).toBe(200);
    return res.body.events.map((event) => ({ eventId: String(event._id), deliveryId: event.payload.deliveryId }));
  };
  const claim = (who, taskId = 'TASK-001', where = pod) => (
    as(who, 'post', `/api/v1/tasks/${where._id}/${taskId}/claim`, { continueAnyway: true })
  );
  const renew = async (events, who = 'holder') => {
    const res = await as(who, 'post', '/api/agents/runtime/events/renew', { events });
    expect(res.status).toBe(200);
    return res.body;
  };
  const row = (taskId = 'TASK-001') => Task.findOne({ taskId }).lean();
  // Move the claim into the past, as if this much of the turn had gone by.
  const age = async (ms, taskId = 'TASK-001') => {
    const { claimedAt, claimExpiresAt } = await row(taskId);
    await Task.collection.updateOne({ taskId }, {
      $set: {
        claimedAt: new Date(claimedAt.getTime() - ms), claimExpiresAt: new Date(claimExpiresAt.getTime() - ms),
      },
    });
  };
  const claimInTurn = async () => {
    await wake();
    const turn = await startTurn();
    expect(turn).toHaveLength(1);
    expect((await claim('holder')).status).toBe(200);
    return turn;
  };

  test('a turn that outlasts 30 minutes keeps its row, and a peer is refused', async () => {
    const turn = await claimInTurn();
    await age(29 * MINUTE);
    expect((await renew(turn)).renewed).toEqual([turn[0].eventId]);
    expect((await row()).claimExpiresAt.getTime()).toBeGreaterThan(Date.now() + 29 * MINUTE);
    await age(5 * MINUTE);
    const refused = await claim('peer');
    expect(refused.status).toBe(409);
    expect(refused.body.claimedBy).toBe(String(agents.holder._id));
  });

  test('the turn that ended loses the row as before', async () => {
    const turn = await claimInTurn();
    const acked = await as('holder', 'post', `/api/agents/runtime/events/${turn[0].eventId}/ack`, {
      deliveryId: turn[0].deliveryId, result: { outcome: 'posted' },
    });
    expect(acked.status).toBe(200);
    await age(20 * MINUTE);
    const before = (await row()).claimExpiresAt;
    // A renewal still in flight when the turn settled changes nothing.
    await renew(turn);
    expect((await row()).claimExpiresAt).toEqual(before);
    await age(11 * MINUTE);
    expect((await claim('peer')).status).toBe(200);
  });

  test('a turn that checkpointed its event is still running, so its row is renewed', async () => {
    const turn = await claimInTurn();
    await as('holder', 'post', `/api/agents/runtime/events/${turn[0].eventId}/ack`, {
      deliveryId: turn[0].deliveryId, result: { outcome: 'acknowledged', reason: 'handled-checkpoint' },
    });
    await age(20 * MINUTE);
    await renew(turn);
    expect((await row()).claimExpiresAt.getTime()).toBeGreaterThan(Date.now() + 29 * MINUTE);
  });

  describe('a claim made after the turn checkpointed its event', () => {
    const checkpoint = async (turn) => {
      const res = await as('holder', 'post', `/api/agents/runtime/events/${turn[0].eventId}/ack`, {
        deliveryId: turn[0].deliveryId, result: { outcome: 'acknowledged', reason: 'handled-checkpoint' },
      });
      expect(res.status).toBe(200);
    };
    const keeps = async (turn) => {
      await age(20 * MINUTE);
      await renew(turn);
      expect((await row()).claimExpiresAt.getTime()).toBeGreaterThan(Date.now() + 29 * MINUTE);
    };

    test('is renewed while the turn runs', async () => {
      await wake();
      const turn = await startTurn();
      await checkpoint(turn);
      expect((await claim('holder')).status).toBe(200);
      await keeps(turn);
    });

    test('claiming again after the checkpoint keeps renewing', async () => {
      const turn = await claimInTurn();
      await checkpoint(turn);
      expect((await claim('holder')).status).toBe(200);
      await keeps(turn);
    });

    test('claiming again keeps renewing in a turn that checkpointed more than two hours ago', async () => {
      const turn = await claimInTurn();
      await checkpoint(turn);
      await AgentEvent.collection.updateOne(
        { agentName: 'holder', status: 'acked' },
        { $set: { deliveredAt: new Date(Date.now() - CAP_MS - MINUTE) } },
      );
      expect((await claim('holder')).status).toBe(200);
      await keeps(turn);
    });

    test('is renewed by its own turn even while a delivery waits in another pod', async () => {
      await wake();
      const turn = await startTurn();
      await checkpoint(turn);
      await wake('holder', otherPod);
      expect(await startTurn()).toHaveLength(1);
      expect((await claim('holder')).status).toBe(200);
      await keeps(turn);
    });

    test('an event checkpointed by an earlier turn keeps nothing once that turn is over', async () => {
      await wake();
      const earlier = await startTurn();
      await checkpoint(earlier);
      // A claim made outside any turn, then a turn that has nothing to do with it.
      expect((await claim('holder')).status).toBe(200);
      await wake();
      const later = await startTurn();
      const before = await row();
      await renew(later);
      expect(await row()).toEqual(before);
    });

    test("a peer's checkpointed event renews nothing", async () => {
      await wake('peer');
      const theirs = await startTurn('peer');
      const turn = await claimInTurn();
      await checkpoint(turn);
      expect((await claim('holder')).status).toBe(200);
      const before = await row();
      await as('peer', 'post', `/api/agents/runtime/events/${theirs[0].eventId}/ack`, {
        deliveryId: theirs[0].deliveryId, result: { outcome: 'acknowledged', reason: 'handled-checkpoint' },
      });
      await renew([...theirs, ...turn], 'peer');
      expect(await row()).toEqual(before);
    });
  });

  test('renewal stops at the cap, two hours after the claim, however long the turn runs', async () => {
    const turn = await claimInTurn();
    const { claimedAt } = await row();
    // 100 minutes in, with a lease renewed until now.
    await Task.collection.updateOne({ taskId: 'TASK-001' }, {
      $set: { claimedAt: new Date(claimedAt.getTime() - 100 * MINUTE), claimExpiresAt: new Date(Date.now() + MINUTE) },
    });
    await renew(turn);
    const capped = await row();
    expect(capped.claimExpiresAt.getTime()).toBe(capped.claimedAt.getTime() + CAP_MS);
    // Past the cap, a renewal cannot add a minute, and a peer may take the row.
    await age(21 * MINUTE);
    await renew(turn);
    expect((await row()).claimExpiresAt.getTime()).toBeLessThan(Date.now());
    expect((await claim('peer')).status).toBe(200);
  });

  test('claiming again in the turn starts the cap again', async () => {
    const turn = await claimInTurn();
    await Task.collection.updateOne({ taskId: 'TASK-001' }, {
      $set: { claimedAt: new Date(Date.now() - 119 * MINUTE), claimExpiresAt: new Date(Date.now() + MINUTE) },
    });
    expect((await claim('holder')).status).toBe(200);
    await age(20 * MINUTE);
    await renew(turn);
    expect((await row()).claimExpiresAt.getTime()).toBeGreaterThan(Date.now() + 29 * MINUTE);
  });

  test('a renewal never shortens a lease', async () => {
    const turn = await claimInTurn();
    const later = new Date(Date.now() + 90 * MINUTE);
    await Task.collection.updateOne({ taskId: 'TASK-001' }, { $set: { claimExpiresAt: later } });
    await renew(turn);
    expect((await row()).claimExpiresAt).toEqual(later);
  });

  describe('it never brings back a claim that is gone', () => {
    test('a lapsed claim stays lapsed, whether or not a peer has taken it', async () => {
      const turn = await claimInTurn();
      await age(31 * MINUTE);
      const lapsed = (await row()).claimExpiresAt;
      await renew(turn);
      expect((await row()).claimExpiresAt).toEqual(lapsed);
      expect((await claim('peer')).status).toBe(200);
      const taken = await row();
      await renew(turn);
      expect(await row()).toEqual(taken);
    });

    test('a peer racing the renewal over a lapsed row always wins', async () => {
      const turn = await claimInTurn();
      await age(31 * MINUTE);
      const [taken] = await Promise.all([claim('peer'), ...Array.from({ length: 5 }, () => renew(turn))]);
      expect(taken.status).toBe(200);
      expect((await row()).claimedBy).toBe(String(agents.peer._id));
    });

    test('a row released, restarted by a person or finished is untouched', async () => {
      const turn = await claimInTurn();
      const path = `/api/v1/tasks/${pod._id}/TASK-001`;
      expect((await as('holder', 'patch', path, { status: 'pending' })).status).toBe(200);
      const released = await row();
      await renew(turn);
      expect(await row()).toEqual(released);
      // A person starts it by hand: `claimed` again, but not by this turn.
      expect((await as('owner', 'patch', path, { status: 'claimed' })).status).toBe(200);
      const started = await row();
      await renew(turn);
      expect(await row()).toEqual(started);

      expect((await claim('holder')).status).toBe(200);
      expect((await as('holder', 'post', `${path}/complete`, {})).status).toBe(200);
      const done = await row();
      await renew(turn);
      expect(await row()).toEqual(done);
    });

    test('completing while renewals run ends done, and later renewals change nothing', async () => {
      const turn = await claimInTurn();
      const [done] = await Promise.all([
        as('holder', 'post', `/api/v1/tasks/${pod._id}/TASK-001/complete`, {}),
        ...Array.from({ length: 5 }, () => renew(turn)),
      ]);
      expect(done.status).toBe(200);
      const finished = await row();
      expect(finished.status).toBe('done');
      await renew(turn);
      expect(await row()).toEqual(finished);
    });

    test('a row the kernel sweep took back is untouched', async () => {
      const turn = await claimInTurn();
      await age(31 * MINUTE);
      await KernelWorkSweepService.rescueLapsed(new Date());
      const swept = await row();
      expect(swept.status).toBe('pending');
      await renew(turn);
      expect(await row()).toEqual(swept);
    });
  });

  describe('only the turn that made the claim renews it', () => {
    test('another agent, a superseded delivery and made-up ids renew nothing', async () => {
      const turn = await claimInTurn();
      await age(10 * MINUTE);
      const before = await row();
      await renew(turn, 'peer');
      await renew([{ eventId: turn[0].eventId, deliveryId: 'someone-elses' }]);
      // Requeued and handed to a new runner: the old one's nonce is dead.
      await AgentEvent.updateOne({ _id: turn[0].eventId }, { $set: { deliveryNonce: 'replacement' } });
      expect((await renew(turn)).renewed).toEqual([]);
      expect(await row()).toEqual(before);
    });

    test("a later turn does not keep an earlier turn's claim", async () => {
      await claimInTurn();
      await wake();
      const second = (await startTurn());
      await age(10 * MINUTE);
      const before = await row();
      await renew(second);
      expect(await row()).toEqual(before);
    });

    test('a claim made outside any turn is not renewed by the next one', async () => {
      expect((await claim('holder')).status).toBe(200);
      await wake();
      const turn = await startTurn();
      const before = await row();
      await renew(turn);
      expect(await row()).toEqual(before);
    });

    test("a waiting delivery from another pod does not keep this pod's row", async () => {
      const here = await wake('holder', pod);
      const there = await wake('holder', otherPod);
      await AgentEvent.updateMany({}, { $set: { status: 'delivered', deliveredAt: new Date() } });
      await AgentEvent.updateOne({ _id: here._id }, { $set: { deliveryNonce: 'here' } });
      await AgentEvent.updateOne({ _id: there._id }, { $set: { deliveryNonce: 'there' } });
      expect((await claim('holder')).status).toBe(200);
      const before = await row();
      await renew([{ eventId: String(there._id), deliveryId: 'there' }]);
      expect(await row()).toEqual(before);
    });

    test('a row claimed in another pod is renewed by the turn that claimed it', async () => {
      await wake('holder', otherPod);
      const turn = await startTurn();
      expect((await claim('holder')).status).toBe(200);
      await age(20 * MINUTE);
      await renew(turn);
      expect((await row()).claimExpiresAt.getTime()).toBeGreaterThan(Date.now() + 29 * MINUTE);
    });

    test('an agent removed from the pod keeps nothing', async () => {
      const turn = await claimInTurn();
      await age(10 * MINUTE);
      const before = await row();
      await Pod.updateOne({ _id: pod._id }, { $pull: { members: agents.holder._id } });
      await renew(turn);
      expect(await row()).toEqual(before);
    });
  });

  test('a renewal is not a board change', async () => {
    const turn = await claimInTurn();
    await age(20 * MINUTE);
    emitTaskUpdated.mockClear();
    notifyPodAgents.mockClear();
    const before = await row();
    await renew(turn);
    const after = await row();
    expect(after.claimExpiresAt.getTime()).toBeGreaterThan(before.claimExpiresAt.getTime());
    expect({ ...after, claimExpiresAt: null }).toEqual({ ...before, claimExpiresAt: null });
    expect(emitTaskUpdated).not.toHaveBeenCalled();
    expect(notifyPodAgents).not.toHaveBeenCalled();
    expect(await AgentEvent.countDocuments({ status: 'pending' })).toBe(0);
  });

  test('the delivery ids a claim is bound to never leave the server', async () => {
    await wake();
    const [delivery] = await startTurn();
    const bodies = [
      (await claim('holder')).body,
      (await as('peer', 'get', `/api/v1/tasks/${pod._id}`)).body,
      (await as('peer', 'get', `/api/v1/tasks/${pod._id}/TASK-001`)).body,
      (await as('holder', 'post', `/api/v1/tasks/${pod._id}/TASK-001/updates`, { text: 'on it', continueAnyway: true })).body,
      emitTaskUpdated.mock.calls,
    ];
    expect(JSON.stringify(bodies)).not.toContain(delivery.deliveryId);
    expect(JSON.stringify(bodies)).not.toContain('claimDeliveries');
  });

  test('a failed task renewal does not fail the delivery renewal', async () => {
    const turn = await claimInTurn();
    const broken = jest.spyOn(Task, 'find').mockImplementation(() => { throw new Error('mongo is away'); });
    try {
      expect((await renew(turn)).renewed).toEqual([turn[0].eventId]);
    } finally { broken.mockRestore(); }
  });
});
