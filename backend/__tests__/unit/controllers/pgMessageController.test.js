const controller = require('../../../controllers/pgMessageController');
const PGPod = require('../../../models/pg/Pod');
const PGMessage = require('../../../models/pg/Message');
const MongoPod = require('../../../models/Pod');
const AgentMentionService = require('../../../services/agentMentionService');
const { AgentInstallation } = require('../../../models/AgentRegistry');
const { gateWelcomeHostedActions } = require('../../../services/welcomeHostedStart');

jest.mock('../../../models/pg/Pod');
jest.mock('../../../models/pg/Message');
// This suite mocks the pod model; the write fence's own cases run on real
// stores in accountDeletionSoloPods.test.js.
jest.mock('../../../services/podWriteFence', () => ({
  refuseIfPodClosed: async () => {},
  PodClosedError: class PodClosedError extends Error {},
}));
// No database here. The mark on a decision that the message answered is tested
// on real stores in deleteMessage.pg.test.js.
jest.mock('../../../services/decisionAnswerText', () => ({ markAnswerLeaving: jest.fn(async () => {}) }));
jest.mock('../../../models/Pod');
jest.mock('../../../services/agentMentionService');
jest.mock('../../../models/AgentRegistry');
const mockActorForBotCaller = jest.fn().mockResolvedValue(null);
jest.mock('../../../services/messageActorService', () => ({
  actorForBotCaller: (...args) => mockActorForBotCaller(...args),
}));
jest.mock('../../../services/welcomeHostedStart', () => ({
  gateWelcomeHostedActions: jest.fn(async (messages) => messages),
}));

// Mongo membership is the decision since TASK-162, so every arm that expects a
// status other than 404 has to say what the pod's `members` holds. `null` is a
// pod Mongo does not have (the orphan-row class), not an empty member list.
const mongoPod = (members) => {
  MongoPod.findById.mockReturnValue({
    select: jest.fn().mockReturnValue({
      lean: jest.fn().mockResolvedValue(members === null ? null : { members }),
    }),
  });
};

const jsonRes = () => ({ status: jest.fn().mockReturnThis(), json: jest.fn() });

describe('pgMessageController', () => {
  afterEach(() => jest.clearAllMocks());

  it('createMessage returns 400 if podId missing', async () => {
    const req = { params: {}, body: { content: 'hi' }, userId: 'u1' };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    await controller.createMessage(req, res);
    expect(res.status).toHaveBeenCalledWith(400);
  });

  it('getMessages returns 404 if pod not found', async () => {
    PGPod.findById.mockResolvedValue(null);
    mongoPod(null);
    const req = {
      params: { podId: 'p1' },
      query: {},
      userId: 'u1',
      user: { id: 'u1' },
    };
    const res = jsonRes();
    await controller.getMessages(req, res);
    expect(res.status).toHaveBeenCalledWith(404);
  });

  it('gates hosted welcome payloads before returning legacy PG messages', async () => {
    PGPod.findById.mockResolvedValue({ type: 'chat' });
    mongoPod(['u1']);
    const raw = [{
      id: 'm1',
      payload: { kind: 'starts', starts: [{ id: 'run-hosted', action: 'run-hosted', caps: { turnsPerDay: 200 } }] },
    }];
    const gated = [{ id: 'm1', payload: { kind: 'starts', starts: [{ id: 'run-hosted' }] } }];
    PGMessage.findByPodId.mockResolvedValue(raw);
    gateWelcomeHostedActions.mockResolvedValueOnce(gated);
    const res = jsonRes();

    await controller.getMessages({ params: { podId: 'p1' }, query: {}, userId: 'u1' }, res);

    expect(gateWelcomeHostedActions).toHaveBeenCalledWith(raw, 'p1', 'u1');
    expect(res.json).toHaveBeenCalledWith(gated);
  });

  it('returns mention delivery feedback for a legacy PG message post', async () => {
    const message = { id: 'm1', content: 'hello @recorder', userId: { username: 'sam' } };
    PGPod.findById.mockResolvedValue({ type: 'chat' });
    mongoPod(['u1']);
    PGMessage.create.mockResolvedValue({ id: 'm1', content: 'hello @recorder' });
    PGMessage.findById.mockResolvedValue(message);
    AgentMentionService.isAutoRoutedDmPod.mockReturnValue(false);
    AgentMentionService.enqueueMentions.mockResolvedValue({
      enqueued: [{ installationId: 'i1' }],
      implicit: ['recorder'],
      woken: ['guide'],
    });
    AgentInstallation.countDocuments.mockResolvedValue(2);
    const req = {
      params: { podId: 'p1' },
      body: { content: 'hello @recorder' },
      userId: 'u1',
      user: { id: 'u1', username: 'sam' },
    };
    const res = jsonRes();

    await controller.createMessage(req, res);

    expect(AgentMentionService.enqueueMentions).toHaveBeenCalledWith({
      podId: 'p1', message, userId: 'u1', username: 'sam',
    });
    expect(res.json).toHaveBeenCalledWith({
      ...message,
      agentDelivery: {
        enqueued: 1,
        implicit: ['recorder'],
        agentsInPod: 2,
        woken: 1,
        wokenAgents: ['guide'],
      },
    });
  });

  // TASK-162. The defect was a stale positive: the PG `pod_members` row was
  // checked first and concluded membership, so a row that outlived the
  // membership granted write access. A "leave then post is 401" arm cannot see
  // that — it passes while the row is absent. The arm that discriminates is the
  // SURVIVOR: the ghost row still present, Mongo membership gone.
  it('refuses a post from a member whose PG row survived their departure', async () => {
    PGPod.findById.mockResolvedValue({ type: 'chat' }); // the ghost row is there
    // No mirror reader to mock against any more: TASK-167 deleted
    // `PGPod.isMember`, so the Mongo answer below is the only one this arm can
    // turn on — which is the property, not a weakening of it.
    mongoPod([]); // Mongo is the truth, and this caller is not in it
    const req = {
      params: { podId: 'p1' },
      body: { content: 'still here?' },
      userId: 'u1',
      user: { id: 'u1', username: 'sam' },
    };
    const res = jsonRes();

    await controller.createMessage(req, res);

    expect(res.status).toHaveBeenCalledWith(401);
    expect(PGMessage.create).not.toHaveBeenCalled();
  });

  it('refuses a read from the same stale row, so the ghost does not leak history', async () => {
    PGPod.findById.mockResolvedValue({ type: 'chat' });
    mongoPod([]);
    const req = {
      params: { podId: 'p1' },
      query: {},
      userId: 'u1',
      user: { id: 'u1' },
    };
    const res = jsonRes();

    await controller.getMessages(req, res);

    expect(res.status).toHaveBeenCalledWith(401);
    expect(PGMessage.findByPodId).not.toHaveBeenCalled();
  });

  it('refuses a departed CREATOR whose PG row is present', async () => {
    // 36 of the 77 ghost rows are the pod's own creator, which is
    // the population where the creator clause and the stale row reinforce each
    // other. `createdBy` is not membership: it says who made the pod, not who is
    // in it.
    PGPod.findById.mockResolvedValue({ type: 'chat' });
    mongoPod([]);
    MongoPod.findById.mockReturnValue({
      select: jest.fn().mockReturnValue({
        lean: jest.fn().mockResolvedValue({ createdBy: 'u1', members: [] }),
      }),
    });
    const req = {
      params: { podId: 'p1' },
      body: { content: 'hello' },
      userId: 'u1',
      user: { id: 'u1', username: 'sam' },
    };
    const res = jsonRes();

    await controller.createMessage(req, res);

    expect(res.status).toHaveBeenCalledWith(401);
    expect(PGMessage.create).not.toHaveBeenCalled();
  });

  it('refuses a post into a pod Mongo no longer has, however old its PG row is', async () => {
    // The 140-row orphan class: the PG pod row exists, Mongo's does not, so
    // there is no membership list left to be in.
    PGPod.findById.mockResolvedValue({ type: 'chat' });
    mongoPod(null);
    const req = {
      params: { podId: 'p1' },
      body: { content: 'hello' },
      userId: 'u1',
      user: { id: 'u1', username: 'sam' },
    };
    const res = jsonRes();

    await controller.createMessage(req, res);

    expect(res.status).toHaveBeenCalledWith(401);
    expect(PGMessage.create).not.toHaveBeenCalled();
  });

  it('admits a listed member who has no PG row at all — the lazily-synced mirror must not refuse', async () => {
    // The inverse direction, and the reason Mongo decides rather than the
    // mirror: community auto-join and other join paths write Mongo only, so an
    // absent PG row is not evidence against membership.
    PGPod.findById.mockResolvedValue({ type: 'chat' });
    PGMessage.create.mockResolvedValue({ id: 'm2', content: 'hi' });
    PGMessage.findById.mockResolvedValue({ id: 'm2', content: 'hi' });
    AgentMentionService.isAutoRoutedDmPod.mockReturnValue(false);
    AgentMentionService.enqueueMentions.mockResolvedValue({ enqueued: [], implicit: [], woken: [] });
    AgentInstallation.countDocuments.mockResolvedValue(0);
    mongoPod(['u1']);
    const req = {
      params: { podId: 'p1' },
      body: { content: 'hi' },
      userId: 'u1',
      user: { id: 'u1', username: 'sam' },
    };
    const res = jsonRes();

    await controller.createMessage(req, res);

    expect(PGMessage.create).toHaveBeenCalledWith('p1', 'u1', 'hi');
    // The mirror is warmed for the PG listing surfaces, and that write decides
    // nothing.
    expect(PGPod.addMember).toHaveBeenCalledWith('p1', 'u1');
  });

  it('admits a listed member even when the mirror write is rejected', async () => {
    PGPod.findById.mockResolvedValue({ type: 'chat' });
    mongoPod(['u1']);
    // The FK on pod_members.pod_id rejects ordinarily when the pod has no PG row
    // yet, which is a state a legitimate member can be in. Warming the mirror is
    // a cache write, so its failure must not deny the member — removing the
    // inner try/catch in isPodMemberInMongo sends this rejection to the outer
    // catch, which answers 401 to someone Mongo lists as a member.
    PGPod.addMember.mockRejectedValue(
      new Error('insert or update on table "pod_members" violates foreign key constraint "pod_members_pod_id_fkey"'),
    );
    PGMessage.findByPodId.mockResolvedValue([{ id: 'm1' }]);
    const req = {
      params: { podId: 'p1' },
      query: {},
      userId: 'u1',
      user: { id: 'u1' },
    };
    const res = jsonRes();

    await controller.getMessages(req, res);

    // The attempt happened, and its failure did not become the answer.
    expect(PGPod.addMember).toHaveBeenCalledWith('p1', 'u1');
    expect(res.status).not.toHaveBeenCalledWith(401);
    expect(res.status).not.toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith([{ id: 'm1' }]);
  });

  // F183: PG `pods.created_by` is a mirror, and on 2026-11-05 39 production pods
  // carried an owner Mongo disagrees with. The delete decision reads Mongo's
  // `createdBy`; the mirror row neither grants nor blocks.
  describe('deleteMessage owner decision (F183)', () => {
    const mongoOwner = (createdBy) => {
      MongoPod.findById.mockReturnValue({
        select: jest.fn().mockReturnValue({
          lean: jest.fn().mockResolvedValue(createdBy === null ? null : { createdBy }),
        }),
      });
    };
    const del = async (userId) => {
      const res = jsonRes();
      await controller.deleteMessage({ params: { id: '42' }, userId, user: { id: userId } }, res);
      return res;
    };
    beforeEach(() => {
      PGMessage.findById.mockResolvedValue({ id: '42', pgId: '42', user_id: 'author', pod_id: 'p1' });
      PGMessage.delete.mockResolvedValue({ id: 42 });
    });

    it('refuses a non-owner whom the stale PG mirror names as created_by', async () => {
      PGPod.findById.mockResolvedValue({ id: 'p1', created_by: 'stale-owner' });
      mongoOwner('real-owner');
      const res = await del('stale-owner');
      expect(res.status).toHaveBeenCalledWith(401);
      expect(PGMessage.delete).not.toHaveBeenCalled();
    });

    it('lets the Mongo owner delete even when the PG mirror names someone else', async () => {
      PGPod.findById.mockResolvedValue({ id: 'p1', created_by: 'stale-owner' });
      mongoOwner('real-owner');
      const res = await del('real-owner');
      expect(res.status).not.toHaveBeenCalledWith(401);
      expect(PGMessage.delete).toHaveBeenCalledWith('42');
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ msg: 'Message deleted', files: [] }));
    });

    it('refuses a non-author when Mongo has no such pod, whatever the mirror says', async () => {
      PGPod.findById.mockResolvedValue({ id: 'p1', created_by: 'someone' });
      mongoOwner(null);
      const res = await del('someone');
      expect(res.status).toHaveBeenCalledWith(401);
      expect(PGMessage.delete).not.toHaveBeenCalled();
    });

    // CodeRabbit on #3500: an outage is not a verdict. A failed owner read
    // still refuses (fail closed) but says 503, so the client retries rather
    // than telling the real owner they are not allowed.
    it('answers 503 and deletes nothing when the Mongo owner read fails', async () => {
      const err = jest.spyOn(console, 'error').mockImplementation(() => {});
      MongoPod.findById.mockReturnValue({
        select: jest.fn().mockReturnValue({ lean: jest.fn().mockRejectedValue(new Error('mongo down')) }),
      });
      const res = await del('real-owner');
      expect(res.status).toHaveBeenCalledWith(503);
      expect(res.status).not.toHaveBeenCalledWith(401);
      expect(PGMessage.delete).not.toHaveBeenCalled();
      err.mockRestore();
    });

    it('refuses with 401 a pod id Mongo cannot parse: no pod, no owner', async () => {
      const castError = Object.assign(new Error('Cast to ObjectId failed'), { name: 'CastError' });
      MongoPod.findById.mockReturnValue({
        select: jest.fn().mockReturnValue({ lean: jest.fn().mockRejectedValue(castError) }),
      });
      const res = await del('someone');
      expect(res.status).toHaveBeenCalledWith(401);
      expect(PGMessage.delete).not.toHaveBeenCalled();
    });

    it('still lets the author delete without consulting either owner', async () => {
      mongoOwner('real-owner');
      const res = await del('author');
      expect(PGMessage.delete).toHaveBeenCalledWith('42');
      expect(res.status).not.toHaveBeenCalledWith(401);
    });
  });

  // F438: a system line is stored under the account it is about (F434), and
  // that confers nothing. No one edits one; an agent never deletes one; a
  // person deletes one only as the pod's owner.
  describe('system lines (F438)', () => {
    const line = { id: '42', pgId: '42', user_id: 'agent-1', pod_id: 'p1', message_type: 'system' };
    beforeEach(() => {
      PGMessage.findById.mockResolvedValue(line);
      PGMessage.delete.mockResolvedValue({ id: 42 });
      PGMessage.update.mockResolvedValue({ id: 42 });
      MongoPod.findById.mockReturnValue({
        select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue({ createdBy: 'owner-1' }) }),
      });
    });

    it('refuses an edit of a system line, even by the account it is stored under', async () => {
      const res = jsonRes();
      await controller.updateMessage({ params: { id: '42' }, body: { content: 'rewritten' }, user: { id: 'agent-1' } }, res);
      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'system_line' }));
      expect(PGMessage.update).not.toHaveBeenCalled();
    });

    it('refuses an agent bearer deleting a system line stored under it', async () => {
      const res = jsonRes();
      await controller.deleteMessage({
        params: { id: '42' }, userId: 'agent-1', user: { id: 'agent-1' }, botCaller: { username: 'builder' },
      }, res);
      expect(res.status).toHaveBeenCalledWith(403);
      expect(PGMessage.delete).not.toHaveBeenCalled();
    });

    it('refuses a person a system line is stored under, who is not the owner', async () => {
      PGMessage.findById.mockResolvedValue({ ...line, user_id: 'member-1' });
      const res = jsonRes();
      await controller.deleteMessage({ params: { id: '42' }, userId: 'member-1', user: { id: 'member-1' } }, res);
      expect(res.status).toHaveBeenCalledWith(401);
      expect(PGMessage.delete).not.toHaveBeenCalled();
    });

    it('lets the pod owner delete a system line', async () => {
      const res = jsonRes();
      await controller.deleteMessage({ params: { id: '42' }, userId: 'owner-1', user: { id: 'owner-1' } }, res);
      expect(PGMessage.delete).toHaveBeenCalledWith('42');
    });
  });

  // F440: an approval card and a kernel post are the platform's, though
  // stored under the agent. Its fallback text is not the agent's to rewrite,
  // and the agent's bearer may not delete either.
  describe('platform posts (F440)', () => {
    const card = {
      id: '43', pgId: '43', user_id: 'agent-1', pod_id: 'p1', message_type: 'card', payload: { kind: 'approval' },
    };
    beforeEach(() => {
      PGMessage.delete.mockResolvedValue({ id: 43 });
      PGMessage.update.mockResolvedValue({ id: 43 });
      MongoPod.findById.mockReturnValue({
        select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue({ createdBy: 'owner-1' }) }),
      });
    });

    it('refuses the agent rewriting an approval card\'s fallback text', async () => {
      PGMessage.findById.mockResolvedValue(card);
      const res = jsonRes();
      await controller.updateMessage({ params: { id: '43' }, body: { content: 'approved already' }, user: { id: 'agent-1' } }, res);
      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'platform_post' }));
      expect(PGMessage.update).not.toHaveBeenCalled();
    });

    it('refuses the agent rewriting its kernel intro', async () => {
      PGMessage.findById.mockResolvedValue({
        id: 44, user_id: 'agent-1', pod_id: 'p1', message_type: 'text', author_kind: 'kernel',
      });
      const res = jsonRes();
      await controller.updateMessage({ params: { id: '44' }, body: { content: 'x' }, user: { id: 'agent-1' } }, res);
      expect(res.status).toHaveBeenCalledWith(403);
      expect(PGMessage.update).not.toHaveBeenCalled();
    });

    it('refuses the agent rewriting a "starts" prompt the platform wrote as text', async () => {
      PGMessage.findById.mockResolvedValue({
        id: 45, user_id: 'agent-1', pod_id: 'p1', message_type: 'text', payload: { kind: 'starts', starts: [] },
      });
      const res = jsonRes();
      await controller.updateMessage({ params: { id: '45' }, body: { content: 'x' }, user: { id: 'agent-1' } }, res);
      expect(res.status).toHaveBeenCalledWith(403);
      expect(PGMessage.update).not.toHaveBeenCalled();
    });

    it('refuses the agent rewriting a run-failed notice, though the run stamped it (F442)', async () => {
      PGMessage.findById.mockResolvedValue({
        id: 47,
        user_id: 'agent-1',
        pod_id: 'p1',
        message_type: 'text',
        author_kind: 'kernel',
        payload: { runId: 'r1', runPodId: 'p1' },
      });
      const res = jsonRes();
      await controller.updateMessage({ params: { id: '47' }, body: { content: 'all fine' }, user: { id: 'agent-1' } }, res);
      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'platform_post' }));
      expect(PGMessage.update).not.toHaveBeenCalled();
    });

    it('refuses the agent bearer deleting a run-failed notice (F442)', async () => {
      PGMessage.findById.mockResolvedValue({
        id: 47,
        user_id: 'agent-1',
        pod_id: 'p1',
        message_type: 'text',
        author_kind: 'kernel',
        payload: { runId: 'r1', runPodId: 'p1' },
      });
      const res = jsonRes();
      await controller.deleteMessage({
        params: { id: '47' }, userId: 'agent-1', user: { id: 'agent-1' }, botCaller: { username: 'builder' },
      }, res);
      expect(res.status).toHaveBeenCalledWith(403);
      expect(PGMessage.delete).not.toHaveBeenCalled();
    });

    it('still lets the agent edit its own reply a native run stamped', async () => {
      PGMessage.findById.mockResolvedValue({
        id: 46, user_id: 'agent-1', pod_id: 'p1', message_type: 'text', payload: { runId: 'r1', runPodId: 'p1' },
      });
      const res = jsonRes();
      await controller.updateMessage({ params: { id: '46' }, body: { content: 'fixed' }, user: { id: 'agent-1' } }, res);
      expect(PGMessage.update).toHaveBeenCalledWith('46', 'fixed');
    });

    it('still lets the agent edit a ui card it posted itself', async () => {
      PGMessage.findById.mockResolvedValue({ ...card, payload: { kind: 'ui', v: 1, lang: 'openui@1' } });
      const res = jsonRes();
      await controller.updateMessage({ params: { id: '43' }, body: { content: 'new' }, user: { id: 'agent-1' } }, res);
      expect(PGMessage.update).toHaveBeenCalledWith('43', 'new');
    });

    it('refuses the agent bearer deleting an approval card', async () => {
      PGMessage.findById.mockResolvedValue(card);
      const res = jsonRes();
      await controller.deleteMessage({
        params: { id: '43' }, userId: 'agent-1', user: { id: 'agent-1' }, botCaller: { username: 'builder' },
      }, res);
      expect(res.status).toHaveBeenCalledWith(403);
      expect(PGMessage.delete).not.toHaveBeenCalled();
    });

    it('lets the pod owner delete an approval card', async () => {
      PGMessage.findById.mockResolvedValue(card);
      const res = jsonRes();
      await controller.deleteMessage({ params: { id: '43' }, userId: 'owner-1', user: { id: 'owner-1' } }, res);
      expect(PGMessage.delete).toHaveBeenCalledWith('43');
    });
  });
});

// F655: a bot row that posts through this person route with a user token is
// an agent posting, so its message records the agent's owner. There is no
// server-known trigger here, so it names no one it acted for.
describe('pgMessageController agent author (F655)', () => {
  afterEach(() => jest.clearAllMocks());

  const post = async (extra) => {
    PGPod.findById.mockResolvedValue({ type: 'chat' });
    mongoPod(['u1']);
    PGMessage.create.mockResolvedValue({ id: 'm1', content: 'done' });
    PGMessage.findById.mockResolvedValue({ id: 'm1', content: 'done' });
    AgentMentionService.isAutoRoutedDmPod.mockReturnValue(false);
    AgentMentionService.enqueueMentions.mockResolvedValue({ enqueued: [], implicit: [], woken: [] });
    AgentInstallation.countDocuments.mockResolvedValue(0);
    await controller.createMessage({
      params: { podId: 'p1' },
      body: { content: 'done' },
      userId: 'u1',
      user: { id: 'u1', username: 'nova' },
      ...extra,
    }, jsonRes());
  };

  it('records the owner of a bot row posting with a user token', async () => {
    const botCaller = { username: 'nova', botMetadata: { agentName: 'openclaw', instanceId: 'nova' } };
    mockActorForBotCaller.mockResolvedValueOnce({ ownerUserId: '64b000000000000000000001' });
    await post({ botCaller });
    expect(mockActorForBotCaller).toHaveBeenCalledWith('p1', 'u1', botCaller);
    expect(PGMessage.create).toHaveBeenCalledWith(
      'p1', 'u1', 'done', 'text', null, null, null, null, null, null, false, null,
      { ownerUserId: '64b000000000000000000001' },
    );
  });

  it("a person's post records no actor and keeps the plain write", async () => {
    await post({});
    expect(PGMessage.create).toHaveBeenCalledWith('p1', 'u1', 'done');
  });
});
