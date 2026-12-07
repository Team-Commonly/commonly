// F727: a Slack message relayed after the ack is run again when that fails,
// and a reply to the chat that didn't send is sent again. Real Mongo (the
// claim rows, the connector, the pod, the person); the edges are mocked: the
// Slack API, the secret store, the Postgres message table and agent wake.
const { setupMongoDb, closeMongoDb, clearMongoDb } = require('../utils/testUtils');

const mockPosts = [];
const mockPostResults = [];
jest.mock('../../services/slackApi', () => {
  const actual = jest.requireActual('../../services/slackApi');
  const SlackApi = jest.fn().mockImplementation(() => ({
    postMessage: jest.fn(async (chatId, text) => {
      mockPosts.push({ chatId, text });
      const next = mockPostResults.shift();
      if (next instanceof Error) throw next;
      return next || { ok: true, ts: '1700000000.0001' };
    }),
  }));
  SlackApi.escapeSlackMrkdwn = actual.escapeSlackMrkdwn;
  return SlackApi;
});
jest.mock('../../services/connectorSecrets', () => ({ get: jest.fn(async () => 'xoxb-test') }));
const mockStored = [];
jest.mock('../../models/pg/Message', () => ({
  create: jest.fn(async (podId, userId, content) => {
    const row = { id: mockStored.length + 1, pod_id: podId, user_id: userId, content };
    mockStored.push(row);
    return row;
  }),
  findById: jest.fn(async (id) => mockStored.find((row) => row.id === id) || null),
}));
jest.mock('../../models/pg/Pod', () => ({ findById: jest.fn(async (id) => ({ id })) }));
jest.mock('../../services/messageAgentDeliveryService', () => ({ deliverMessageToAgents: jest.fn(async () => {}) }));
jest.mock('../../config/socket', () => ({ getIO: jest.fn(() => null) }));

const User = require('../../models/User');
const Pod = require('../../models/Pod');
const Integration = require('../../models/Integration');
const WebhookDelivery = require('../../models/WebhookDelivery');
const PGMessage = require('../../models/pg/Message');
const { claimDelivery, WEBHOOK_DELIVERY_TTL_MS } = require('../../services/webhookDeliveryService');
const {
  finishSlackEvent, slackRelayRetryFields, sweepSlackInboundRetries,
  SLACK_RETRY_MAX_ATTEMPTS, SLACK_RETRY_LEASE_MS,
} = require('../../services/slackInboundRetryService');

const NO_ACTIVE_POD = 'This connector has no active pod. Choose one in Commonly first.';
const NO_LEAD = 'Your message reached the pod, but no lead agent is selected there. '
  + 'Choose a lead in Commonly to get replies here.';
const MINUTE = 60_000;

describe('Slack messages relayed after the ack are run again when that fails (F727)', () => {
  beforeAll(async () => { await setupMongoDb(); await WebhookDelivery.createIndexes(); });
  afterAll(async () => { await closeMongoDb(); });
  let errorSpy;
  let warnSpy;
  beforeEach(async () => {
    await clearMongoDb();
    mockPosts.length = 0;
    mockPostResults.length = 0;
    mockStored.length = 0;
    jest.clearAllMocks();
    errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => { errorSpy.mockRestore(); warnSpy.mockRestore(); });

  let seq = 0;
  /** A person, their pod, and their Slack DM bound to it. */
  const setup = async ({ podExtra = {}, config = {}, withPod = true } = {}) => {
    seq += 1;
    const person = await User.create({ username: `sam${seq}`, email: `sam${seq}@example.com`, password: 'unused-pass-1' });
    const pod = await Pod.create({
      name: `Launch ${seq}`, type: 'chat', createdBy: person._id, members: [person._id], ...podExtra,
    });
    const integration = await Integration.create({
      type: 'slack',
      scope: 'user',
      status: 'connected',
      isActive: true,
      createdBy: person._id,
      ...(withPod ? { podId: pod._id } : {}),
      config: {
        teamId: 'T1', chatId: `D${seq}`, chatType: 'im', liveRelay: true, botTokenRef: 'ref',
        linkedUserId: String(person._id), slackUserId: 'U1', gates: {}, ...config,
      },
    });
    return { person, pod, integration, chatId: `D${seq}` };
  };

  /** What the route does: claim with the event, then run it after the ack. */
  const deliver = async (chatId, extra = {}) => {
    const event = {
      type: 'message', channel: chatId, channel_type: 'im', user: 'U1', text: 'hello there', ts: `17000000${seq}.000100`, ...extra,
    };
    const deliveryId = `T1:Ev${seq}-${Math.random()}`;
    const fields = slackRelayRetryFields('T1', event);
    expect(await claimDelivery('slack', deliveryId, WEBHOOK_DELIVERY_TTL_MS, fields)).toBe('claimed');
    // The run waits for its replies, the no-lead one included, so the row is
    // final once it returns.
    await finishSlackEvent(deliveryId, 'T1', event, fields.relayRetry.nextAttemptAt);
    return { deliveryId, event };
  };
  const row = (deliveryId) => WebhookDelivery.findOne({ provider: 'slack', deliveryId }).lean();
  const later = (minutes) => () => Date.now() + minutes * MINUTE;
  const findThrowsOnce = () => {
    const original = Integration.find.bind(Integration);
    return jest.spyOn(Integration, 'find').mockImplementationOnce(() => ({
      limit: () => ({ lean: () => Promise.reject(new Error('connection reset')) }),
    })).mockImplementation(original);
  };

  test('a relay that works clears the event, and its text, from the row', async () => {
    const { chatId } = await setup({ config: { gates: {} } });
    const { deliveryId } = await deliver(chatId, { text: 'a plan for @nobody' });
    expect(mockStored).toHaveLength(1);
    const stored = await row(deliveryId);
    expect(stored.relayRetry).toBeUndefined();
    expect(JSON.stringify(stored)).not.toContain('a plan for');
  });

  describe('a database error before the message is stored', () => {
    test('runs the relay again later, and posts the message once', async () => {
      const { chatId } = await setup();
      const find = findThrowsOnce();
      const { deliveryId } = await deliver(chatId, { text: 'ship it @nobody' });
      expect(mockStored).toHaveLength(0);
      const waiting = await row(deliveryId);
      expect(waiting.relayRetry).toMatchObject({ attempts: 1, event: expect.objectContaining({ text: 'ship it @nobody' }) });
      expect(waiting.relayRetry.nextAttemptAt.getTime()).toBeGreaterThan(Date.now() + 30_000);

      // Not due yet: nothing runs.
      expect((await sweepSlackInboundRetries()).relayed).toBe(0);
      expect((await sweepSlackInboundRetries(later(2))).relayed).toBe(1);
      expect(mockStored).toHaveLength(1);
      expect(mockStored[0].content).toContain('ship it @nobody');
      expect((await row(deliveryId)).relayRetry).toBeUndefined();

      await sweepSlackInboundRetries(later(120));
      expect(mockStored).toHaveLength(1);
      find.mockRestore();
    });

    test('two sweeps at once run it once', async () => {
      const { chatId } = await setup();
      const find = findThrowsOnce();
      await deliver(chatId, { text: 'once only @nobody' });
      const [a, b] = await Promise.all([sweepSlackInboundRetries(later(2)), sweepSlackInboundRetries(later(2))]);
      expect(a.relayed + b.relayed).toBe(1);
      expect(mockStored).toHaveLength(1);
      find.mockRestore();
    });

    test('gives up after its last try, and the event goes', async () => {
      const { chatId } = await setup();
      const find = jest.spyOn(Integration, 'find').mockImplementation(() => ({
        limit: () => ({ lean: () => Promise.reject(new Error('connection reset')) }),
      }));
      const { deliveryId } = await deliver(chatId);
      let minutes = 0;
      for (let run = 2; run <= SLACK_RETRY_MAX_ATTEMPTS; run += 1) {
        minutes += 61;
        // eslint-disable-next-line no-await-in-loop
        await sweepSlackInboundRetries(later(minutes));
      }
      expect((await row(deliveryId)).relayRetry).toBeUndefined();
      expect(errorSpy.mock.calls.some((call) => String(call[0]).includes('gave up after'))).toBe(true);
      expect(mockStored).toHaveLength(0);
      find.mockRestore();
    });
  });

  test('a failure once the message may be stored is never run again', async () => {
    const { chatId } = await setup();
    PGMessage.create.mockRejectedValueOnce(new Error('write timed out'));
    const { deliveryId } = await deliver(chatId, { text: 'maybe stored @nobody' });
    expect((await row(deliveryId)).relayRetry).toBeUndefined();
    await sweepSlackInboundRetries(later(120));
    expect(PGMessage.create).toHaveBeenCalledTimes(1);
  });

  // The mark kept a no-lead copy, but the write never returned: the chat must
  // not hear that the message reached the pod.
  test('a message that owes a no-lead reply, whose write fails, is never told it reached the pod', async () => {
    const { chatId } = await setup();
    PGMessage.create.mockRejectedValueOnce(new Error('write timed out'));
    const { deliveryId } = await deliver(chatId, { text: 'plain hello' });
    const after = await row(deliveryId);
    expect(after.relayRetry).toBeUndefined();
    expect(after.noticeRetry).toBeUndefined();
    await sweepSlackInboundRetries(later(120));
    expect(mockPosts).toHaveLength(0);
    expect(PGMessage.create).toHaveBeenCalledTimes(1);
  });

  test('the row is marked before the message is stored, so a stop after that never posts twice', async () => {
    const { chatId } = await setup();
    let markedAtWrite = null;
    PGMessage.create.mockImplementationOnce(async (podId, userId, content) => {
      const rows = await WebhookDelivery.find({ provider: 'slack' }).lean();
      markedAtWrite = rows.map((one) => one.relayRetry?.unsure === true);
      const stored = { id: mockStored.length + 1, pod_id: podId, user_id: userId, content };
      mockStored.push(stored);
      return stored;
    });
    await deliver(chatId, { text: 'marked first @nobody' });
    expect(markedAtWrite).toEqual([true]);
  });

  // The mark carries the reply the message will owe once stored, and only then.
  test('the mark keeps a copy of the no-lead reply, only for a message that will owe one', async () => {
    const { chatId } = await setup();
    const seen = [];
    // Once per message, so no later test inherits it.
    const peek = async (podId, userId, content) => {
      const [one] = await WebhookDelivery.find({ provider: 'slack', 'relayRetry.unsure': true }).lean();
      seen.push(one?.relayRetry?.pendingNotice || null);
      await WebhookDelivery.updateMany({ provider: 'slack' }, { $unset: { 'relayRetry.unsure': 1 } });
      const stored = { id: mockStored.length + 1, pod_id: podId, user_id: userId, content };
      mockStored.push(stored);
      return stored;
    };
    PGMessage.create.mockImplementationOnce(peek).mockImplementationOnce(peek);
    await deliver(chatId, { text: 'plain hello' });
    await deliver(chatId, { text: 'a plan for @nobody' });
    expect(seen).toEqual([expect.objectContaining({ text: NO_LEAD, chatId }), null]);
  });

  describe('a reply to a decision card', () => {
    const CARD_TS = '1699999999.000200';
    const withCard = () => setup({
      config: { cards: [{ podMessageId: 'm1', externalMessageId: CARD_TS, sentAt: new Date() }] },
    });

    test('a card lookup that fails before the ruling runs again', async () => {
      const { chatId } = await withCard();
      const DecisionRequest = require('../../models/DecisionRequest');
      const original = DecisionRequest.findOne.bind(DecisionRequest);
      const lookup = jest.spyOn(DecisionRequest, 'findOne').mockImplementationOnce(() => ({
        lean: () => Promise.reject(new Error('connection reset')),
      })).mockImplementation(original);
      try {
        const { deliveryId } = await deliver(chatId, { thread_ts: CARD_TS, text: '1' });
        expect((await row(deliveryId)).relayRetry).toMatchObject({ attempts: 1 });
        expect((await row(deliveryId)).relayRetry.unsure).toBeUndefined();
        expect((await sweepSlackInboundRetries(later(2))).relayed).toBe(1);
        // The second run reads the card (gone here) and answers in the chat.
        expect(lookup).toHaveBeenCalledTimes(2);
        expect(mockPosts.map((post) => post.text)).toEqual([
          'This card is no longer available. Open Commonly to check the thread.',
        ]);
        expect((await row(deliveryId)).relayRetry).toBeUndefined();
        expect(mockStored).toHaveLength(0);
      } finally {
        lookup.mockRestore();
      }
    });

    test('the row is marked before the ruling, so a failure after it never runs again or replies late', async () => {
      const { chatId, pod, person } = await withCard();
      const DecisionRequest = require('../../models/DecisionRequest');
      await DecisionRequest.collection.insertOne({
        messageId: 'm1', podId: pod._id, agentUserId: person._id, agentName: 'wren', instanceId: 'default',
        decisionClass: 'implementation', title: 'Ship?', question: 'Ship it?', status: 'pending',
        options: [{ label: 'Ship' }, { label: 'Hold' }],
      });
      const decisions = require('../../services/decisionRequestService');
      const verdicts = require('../../services/channelVerdictService');
      let markedAtRuling = null;
      const choose = jest.spyOn(decisions, 'chooseDecision').mockImplementation(async () => {
        markedAtRuling = (await WebhookDelivery.find({ provider: 'slack' }).lean())
          .map((one) => one.relayRetry?.unsure === true);
        return { status: 200, body: {} };
      });
      const after = jest.spyOn(verdicts, 'markReachedHuman').mockRejectedValue(new Error('after the ruling'));
      try {
        const { deliveryId } = await deliver(chatId, { thread_ts: CARD_TS, text: '1' });
        expect(markedAtRuling).toEqual([true]);
        expect((await row(deliveryId)).relayRetry).toBeUndefined();
        await sweepSlackInboundRetries(later(120));
        expect(choose).toHaveBeenCalledTimes(1);
        expect(mockStored).toHaveLength(0);
      } finally {
        choose.mockRestore();
        after.mockRestore();
      }
    });
  });

  // A run whose outcome comes back after the sweep took the row over (its
  // lease ran out) records nothing: the row is the new run's.
  test('a run that comes back after the sweep took over changes nothing, and the new run still posts', async () => {
    const { chatId } = await setup();
    const original = Integration.find.bind(Integration);
    let failFirst;
    let reachedFirst;
    const firstReached = new Promise((resolve) => { reachedFirst = resolve; });
    const find = jest.spyOn(Integration, 'find').mockImplementationOnce(() => ({
      limit: () => ({
        lean: () => {
          reachedFirst();
          return new Promise((_, reject) => { failFirst = reject; });
        },
      }),
    })).mockImplementation(original);
    const PGPod = require('../../models/pg/Pod');
    let releaseSecond;
    let reachedSecond;
    const secondReached = new Promise((resolve) => { reachedSecond = resolve; });
    PGPod.findById.mockImplementationOnce(async (id) => {
      reachedSecond();
      await new Promise((resolve) => { releaseSecond = resolve; });
      return { id };
    });
    try {
      const event = {
        channel: chatId, channel_type: 'im', user: 'U1', text: 'taken over @nobody', ts: '1700000004.000100',
      };
      const fields = slackRelayRetryFields('T1', event);
      await claimDelivery('slack', 'T1:EvStale', WEBHOOK_DELIVERY_TTL_MS, fields);
      const first = finishSlackEvent('T1:EvStale', 'T1', event, fields.relayRetry.nextAttemptAt);
      await firstReached;
      // The second run holds the row and waits just before its write mark.
      const sweep = sweepSlackInboundRetries(later(11));
      await secondReached;
      const takenOver = (await row('T1:EvStale')).relayRetry;
      failFirst(new Error('connection reset'));
      await first;
      expect((await row('T1:EvStale')).relayRetry).toEqual(takenOver);
      releaseSecond();
      expect((await sweep).relayed).toBe(1);
      expect(mockStored).toHaveLength(1);
      expect((await row('T1:EvStale')).relayRetry).toBeUndefined();
    } finally {
      find.mockRestore();
    }
  });

  // F718's fence is read after the run's mark, so the mark's round trip doesn't
  // widen the gap before the insert.
  test('a pod that starts closing while the row is being marked takes no message', async () => {
    const { chatId, pod } = await setup();
    const original = WebhookDelivery.updateOne.bind(WebhookDelivery);
    const mark = jest.spyOn(WebhookDelivery, 'updateOne').mockImplementation(async (filter, update, ...rest) => {
      if (update?.$set?.['relayRetry.unsure']) {
        await Pod.collection.updateOne({ _id: pod._id }, { $set: { soloCheck: { closing: new Date(), version: 0 } } });
      }
      return original(filter, update, ...rest);
    });
    try {
      const { deliveryId } = await deliver(chatId, { text: 'closing now @nobody' });
      expect(mockStored).toHaveLength(0);
      expect(mockPosts.map((post) => post.text))
        .toEqual(['This pod is being deleted, so your message wasn\'t posted.']);
      expect((await row(deliveryId)).relayRetry).toBeUndefined();
    } finally {
      mark.mockRestore();
    }
  });

  // The mark kept a no-lead copy for a plain message, then the pod closed, the
  // closed-pod reply was kept, and the outcome wasn't recorded. The sweep keeps
  // the reply that is true, and never sends "reached the pod".
  test('a kept reply is not replaced by the mark\'s no-lead copy', async () => {
    const { chatId, pod } = await setup();
    const original = WebhookDelivery.updateOne.bind(WebhookDelivery);
    let settleFails = 1;
    const spy = jest.spyOn(WebhookDelivery, 'updateOne').mockImplementation(async (filter, update, ...rest) => {
      if (update?.$set?.['relayRetry.unsure']) {
        await Pod.collection.updateOne({ _id: pod._id }, { $set: { soloCheck: { closing: new Date(), version: 0 } } });
      }
      if (update?.$unset?.relayRetry && settleFails > 0) {
        settleFails -= 1;
        throw new Error('write concern timeout');
      }
      return original(filter, update, ...rest);
    });
    const closed = 'This pod is being deleted, so your message wasn\'t posted.';
    mockPostResults.push(new Error('ETIMEDOUT'));
    try {
      const { deliveryId } = await deliver(chatId, { text: 'plain hello' });
      expect(mockStored).toHaveLength(0);
      const before = await row(deliveryId);
      // Keeping the refusal dropped the mark's copy in the same write.
      expect(before.relayRetry).toMatchObject({ unsure: true });
      expect(before.relayRetry.pendingNotice).toBeUndefined();
      expect(before.noticeRetry).toMatchObject({ text: closed });
      await sweepSlackInboundRetries(later(11));
      expect(mockPosts.map((post) => post.text)).toEqual([closed, closed]);
      expect((await row(deliveryId)).relayRetry).toBeUndefined();
    } finally {
      spy.mockRestore();
    }
  });

  // The pod closed after the mark and the refusal went out, but the outcome
  // wasn't recorded. Nothing was stored, so the mark's copy was dropped before
  // the refusal: the sweep that finds the row never says it reached the pod.
  test('a refusal that went out leaves no no-lead copy when its outcome is not recorded', async () => {
    const { chatId, pod } = await setup();
    const original = WebhookDelivery.updateOne.bind(WebhookDelivery);
    let settleFails = 1;
    const spy = jest.spyOn(WebhookDelivery, 'updateOne').mockImplementation(async (filter, update, ...rest) => {
      if (update?.$set?.['relayRetry.unsure']) {
        await Pod.collection.updateOne({ _id: pod._id }, { $set: { soloCheck: { closing: new Date(), version: 0 } } });
      }
      if (update?.$unset?.relayRetry && settleFails > 0) {
        settleFails -= 1;
        throw new Error('write concern timeout');
      }
      return original(filter, update, ...rest);
    });
    const closed = 'This pod is being deleted, so your message wasn\'t posted.';
    try {
      const { deliveryId } = await deliver(chatId, { text: 'plain hello' });
      expect(mockPosts.map((post) => post.text)).toEqual([closed]);
      const before = await row(deliveryId);
      expect(before.relayRetry).toMatchObject({ unsure: true });
      expect(before.relayRetry.pendingNotice).toBeUndefined();
      await sweepSlackInboundRetries(later(11));
      expect(mockPosts.map((post) => post.text)).toEqual([closed]);
      expect((await row(deliveryId)).relayRetry).toBeUndefined();
      expect(mockStored).toHaveLength(0);
    } finally {
      spy.mockRestore();
    }
  });

  // Dropping the copy is best effort: a drop that fails is logged, and the
  // refusal still goes out and the run still finishes.
  test('a no-lead copy that cannot be dropped still lets the refusal go out', async () => {
    const { chatId, pod } = await setup();
    const original = WebhookDelivery.updateOne.bind(WebhookDelivery);
    const spy = jest.spyOn(WebhookDelivery, 'updateOne').mockImplementation(async (filter, update, ...rest) => {
      if (update?.$set?.['relayRetry.unsure']) {
        await Pod.collection.updateOne({ _id: pod._id }, { $set: { soloCheck: { closing: new Date(), version: 0 } } });
      }
      if (update?.$unset?.['relayRetry.pendingNotice'] && !update.$set) throw new Error('write concern timeout');
      return original(filter, update, ...rest);
    });
    const closed = 'This pod is being deleted, so your message wasn\'t posted.';
    try {
      const { deliveryId } = await deliver(chatId, { text: 'plain hello' });
      expect(mockPosts.map((post) => post.text)).toEqual([closed]);
      expect((await row(deliveryId)).relayRetry).toBeUndefined();
      expect(warnSpy).toHaveBeenCalledWith('[slack-bridge] the no-lead copy was not dropped:', 'write concern timeout');
      await sweepSlackInboundRetries(later(120));
      expect(mockPosts.map((post) => post.text)).toEqual([closed]);
      expect(mockStored).toHaveLength(0);
    } finally {
      spy.mockRestore();
    }
  });

  // The same, in two sweeps: the reply pass sends the kept refusal before the
  // relay's lease is over, and the relay is given up later. The second sweep
  // finds no kept reply, and must still not send "reached the pod".
  test('a refusal an earlier sweep sent leaves no no-lead copy for a later one', async () => {
    const { chatId, pod } = await setup();
    const original = WebhookDelivery.updateOne.bind(WebhookDelivery);
    let settleFails = 1;
    const spy = jest.spyOn(WebhookDelivery, 'updateOne').mockImplementation(async (filter, update, ...rest) => {
      if (update?.$set?.['relayRetry.unsure']) {
        await Pod.collection.updateOne({ _id: pod._id }, { $set: { soloCheck: { closing: new Date(), version: 0 } } });
      }
      if (update?.$unset?.relayRetry && settleFails > 0) {
        settleFails -= 1;
        throw new Error('write concern timeout');
      }
      return original(filter, update, ...rest);
    });
    const closed = 'This pod is being deleted, so your message wasn\'t posted.';
    mockPostResults.push(new Error('ETIMEDOUT'));
    try {
      const { deliveryId } = await deliver(chatId, { text: 'plain hello' });
      await sweepSlackInboundRetries(later(2));
      expect(mockPosts.map((post) => post.text)).toEqual([closed, closed]);
      const between = await row(deliveryId);
      expect(between.noticeRetry).toBeUndefined();
      expect(between.relayRetry).toMatchObject({ unsure: true });
      await sweepSlackInboundRetries(later(11));
      expect(mockPosts.map((post) => post.text)).toEqual([closed, closed]);
      const after = await row(deliveryId);
      expect(after.relayRetry).toBeUndefined();
      expect(after.noticeRetry).toBeUndefined();
      expect(mockStored).toHaveLength(0);
    } finally {
      spy.mockRestore();
    }
  });

  // The pod fence reads after the mark, so a closing pod can't take the write.
  // A read that fails there stored nothing: the relay runs again, and the
  // message is stored once, with its no-lead reply once.
  test('a pod-fence read that fails after the mark runs the relay again', async () => {
    const { chatId } = await setup();
    const originalUpdate = WebhookDelivery.updateOne.bind(WebhookDelivery);
    const originalExists = Pod.exists.bind(Pod);
    let marked = false;
    let fails = 1;
    const mark = jest.spyOn(WebhookDelivery, 'updateOne').mockImplementation(async (filter, update, ...rest) => {
      if (update?.$set?.['relayRetry.unsure']) marked = true;
      return originalUpdate(filter, update, ...rest);
    });
    const exists = jest.spyOn(Pod, 'exists').mockImplementation((...args) => {
      if (marked && fails > 0) {
        fails -= 1;
        return { read: () => Promise.reject(new Error('connection reset')) };
      }
      return originalExists(...args);
    });
    try {
      const { deliveryId } = await deliver(chatId, { text: 'plain hello' });
      expect(fails).toBe(0);
      expect(mockStored).toHaveLength(0);
      const before = await row(deliveryId);
      expect(before.relayRetry).toMatchObject({ attempts: 1 });
      expect(before.relayRetry.unsure).toBeUndefined();
      expect(before.relayRetry.pendingNotice).toBeUndefined();
      await sweepSlackInboundRetries(later(2));
      expect(mockStored).toHaveLength(1);
      expect(mockPosts.map((post) => post.text)).toEqual([NO_LEAD]);
      expect((await row(deliveryId)).relayRetry).toBeUndefined();
    } finally {
      mark.mockRestore();
      exists.mockRestore();
    }
  });

  // A run that stalls past its lease (a pool that waits, a slow replica) while
  // the sweep takes the row over must not post when it wakes up.
  test('a run that outlives its lease never posts a second copy', async () => {
    const { chatId } = await setup();
    const PGPod = require('../../models/pg/Pod');
    let release;
    let reached;
    const blocked = new Promise((resolve) => { reached = resolve; });
    PGPod.findById.mockImplementationOnce(async (id) => {
      reached();
      await new Promise((resolve) => { release = resolve; });
      return { id };
    });
    const event = { channel: chatId, channel_type: 'im', user: 'U1', text: 'slow one @nobody', ts: '1700000003.000100' };
    const fields = slackRelayRetryFields('T1', event);
    await claimDelivery('slack', 'T1:EvSlow', WEBHOOK_DELIVERY_TTL_MS, fields);
    const slow = finishSlackEvent('T1:EvSlow', 'T1', event, fields.relayRetry.nextAttemptAt);
    await blocked;

    expect((await sweepSlackInboundRetries(later(11))).relayed).toBe(1);
    expect(mockStored).toHaveLength(1);
    release();
    await slow;
    expect(mockStored).toHaveLength(1);
    expect(PGMessage.create).toHaveBeenCalledTimes(1);
    expect(await row('T1:EvSlow')).not.toHaveProperty('relayRetry');
  });

  test('a run that stopped after marking the write is never run again', async () => {
    const { chatId } = await setup();
    const event = { channel: chatId, channel_type: 'im', user: 'U1', text: 'crashed @nobody', ts: '1700000001.000100' };
    const fields = slackRelayRetryFields('T1', event);
    fields.relayRetry.unsure = true;
    fields.relayRetry.nextAttemptAt = new Date(Date.now() - SLACK_RETRY_LEASE_MS);
    await claimDelivery('slack', 'T1:EvCrash', WEBHOOK_DELIVERY_TTL_MS, fields);
    expect((await sweepSlackInboundRetries()).unsure).toBe(1);
    expect(mockStored).toHaveLength(0);
    expect((await row('T1:EvCrash')).relayRetry).toBeUndefined();
  });

  test('a run that stopped before the write is run again once its lease is over', async () => {
    const { chatId } = await setup();
    const event = { channel: chatId, channel_type: 'im', user: 'U1', text: 'stopped early @nobody', ts: '1700000002.000100' };
    await claimDelivery('slack', 'T1:EvStopped', WEBHOOK_DELIVERY_TTL_MS, slackRelayRetryFields('T1', event));
    expect((await sweepSlackInboundRetries(later(5))).relayed).toBe(0);
    expect((await sweepSlackInboundRetries(later(11))).relayed).toBe(1);
    expect(mockStored).toHaveLength(1);
  });

  describe('a reply to the chat that did not send is sent again', () => {
    const sentTwice = (text) => expect(mockPosts.filter((post) => post.text === text)).toHaveLength(2);

    test('no active pod', async () => {
      const { chatId } = await setup({ withPod: false });
      mockPostResults.push(new Error('socket hang up'));
      const { deliveryId } = await deliver(chatId);
      expect((await row(deliveryId)).noticeRetry).toMatchObject({ text: NO_ACTIVE_POD, attempts: 0 });
      expect((await sweepSlackInboundRetries(later(2))).noticesSent).toBe(1);
      sentTwice(NO_ACTIVE_POD);
      expect((await row(deliveryId)).noticeRetry).toBeUndefined();
      expect(mockStored).toHaveLength(0);
    });

    test('the quoted pod is no longer reachable', async () => {
      const other = await setup();
      const { chatId, pod } = await setup({
        config: { relayMap: [{ externalMessageId: '1699999999.000100', agentUsername: 'wren', podId: String(other.pod._id) }] },
      });
      mockPostResults.push({ ok: false, error: 'ratelimited' });
      const { deliveryId } = await deliver(chatId, { thread_ts: '1699999999.000100', text: 'about that' });
      const kept = (await row(deliveryId)).noticeRetry;
      expect(kept.text).toContain('which this chat no longer reaches');
      expect(String(kept.text)).not.toContain(String(pod._id));
      await sweepSlackInboundRetries(later(2));
      sentTwice(kept.text);
      expect(mockStored).toHaveLength(0);
    });

    test('no lead: the message is posted once, and only the reply is sent again', async () => {
      const { chatId } = await setup();
      mockPostResults.push({ ok: false, error: 'internal_error' });
      const { deliveryId } = await deliver(chatId, { text: 'plain hello' });
      expect(mockStored).toHaveLength(1);
      expect((await row(deliveryId)).noticeRetry).toMatchObject({ text: NO_LEAD });
      expect((await row(deliveryId)).relayRetry).toBeUndefined();
      await sweepSlackInboundRetries(later(2));
      sentTwice(NO_LEAD);
      expect(mockStored).toHaveLength(1);
    });

    test('the pod is being deleted', async () => {
      const { chatId, pod } = await setup();
      await Pod.collection.updateOne({ _id: pod._id }, { $set: { soloCheck: { closing: new Date(), version: 0 } } });
      mockPostResults.push(new Error('ETIMEDOUT'));
      const { deliveryId } = await deliver(chatId);
      const text = 'This pod is being deleted, so your message wasn\'t posted.';
      expect((await row(deliveryId)).noticeRetry).toMatchObject({ text });
      await sweepSlackInboundRetries(later(2));
      sentTwice(text);
      expect(mockStored).toHaveLength(0);
    });

    // Every write that keeps a reply fails here; the rest go through.
    const keepFails = (times = 1) => {
      const original = WebhookDelivery.updateOne.bind(WebhookDelivery);
      let left = times;
      return jest.spyOn(WebhookDelivery, 'updateOne').mockImplementation((filter, update, ...rest) => {
        if (update?.$set?.noticeRetry && left > 0) {
          left -= 1;
          return Promise.reject(new Error('write concern timeout'));
        }
        return original(filter, update, ...rest);
      });
    };

    test('a refusal whose reply could not be kept leaves the run unfinished, and it runs again', async () => {
      const { chatId } = await setup({ withPod: false });
      mockPostResults.push(new Error('socket hang up'));
      const keep = keepFails();
      try {
        const { deliveryId } = await deliver(chatId);
        expect((await row(deliveryId)).noticeRetry).toBeUndefined();
        expect((await row(deliveryId)).relayRetry).toMatchObject({ attempts: 1 });
        expect((await sweepSlackInboundRetries(later(2))).relayed).toBe(1);
        sentTwice(NO_ACTIVE_POD);
        expect((await row(deliveryId)).relayRetry).toBeUndefined();
        expect(mockStored).toHaveLength(0);
      } finally {
        keep.mockRestore();
      }
    });

    // CodeRabbit on #4477: the run ends unsure, and the copy its pre-write
    // mark kept becomes the reply's retry, so only the reply is sent again.
    // Nothing was stored, so the run is tried again whole: the fence refuses it
    // again and the refusal is sent then. The message is never written, and
    // the chat never hears it reached the pod.
    test('a pod closed after the mark, whose refusal could not be sent or kept, is refused next run', async () => {
      const { chatId, pod } = await setup();
      const original = WebhookDelivery.updateOne.bind(WebhookDelivery);
      let keepLeft = 1;
      const spy = jest.spyOn(WebhookDelivery, 'updateOne').mockImplementation(async (filter, update, ...rest) => {
        if (update?.$set?.['relayRetry.unsure']) {
          await Pod.collection.updateOne(
            { _id: pod._id },
            { $set: { soloCheck: { closing: new Date(), version: 0 } } },
          );
        }
        if (update?.$set?.noticeRetry && keepLeft > 0) {
          keepLeft -= 1;
          throw new Error('write concern timeout');
        }
        return original(filter, update, ...rest);
      });
      const closed = 'This pod is being deleted, so your message wasn\'t posted.';
      mockPostResults.push(new Error('ETIMEDOUT'));
      try {
        const { deliveryId } = await deliver(chatId, { text: 'plain hello' });
        const after = await row(deliveryId);
        expect(after.relayRetry).toMatchObject({ attempts: 1 });
        expect(after.relayRetry.unsure).toBeUndefined();
        expect(after.relayRetry.pendingNotice).toBeUndefined();
        expect(after.noticeRetry).toBeUndefined();
        await sweepSlackInboundRetries(later(2));
        expect(mockPosts.map((post) => post.text)).toEqual([closed, closed]);
        expect((await row(deliveryId)).relayRetry).toBeUndefined();
        await sweepSlackInboundRetries(later(120));
        expect(mockPosts.map((post) => post.text)).toEqual([closed, closed]);
        expect(mockStored).toHaveLength(0);
      } finally {
        spy.mockRestore();
      }
    });

    test('a no-lead reply that could not be kept is still sent again: the message is posted once', async () => {
      const { chatId } = await setup();
      mockPostResults.push({ ok: false, error: 'internal_error' });
      const keep = keepFails();
      try {
        const { deliveryId } = await deliver(chatId, { text: 'plain hello' });
        expect(mockStored).toHaveLength(1);
        expect((await row(deliveryId)).relayRetry).toBeUndefined();
        expect((await row(deliveryId)).noticeRetry).toMatchObject({ text: NO_LEAD, chatId, attempts: 0 });
        expect((await sweepSlackInboundRetries(later(2))).noticesSent).toBe(1);
        sentTwice(NO_LEAD);
        expect((await row(deliveryId)).noticeRetry).toBeUndefined();
        await sweepSlackInboundRetries(later(120));
        expect(mockStored).toHaveLength(1);
        expect(PGMessage.create).toHaveBeenCalledTimes(1);
      } finally {
        keep.mockRestore();
      }
    });

    test('the reply could not be kept, nor the outcome recorded: the sweep still sends only the reply', async () => {
      const { chatId } = await setup();
      mockPostResults.push({ ok: false, error: 'internal_error' });
      const keep = keepFails(2);
      try {
        const { deliveryId } = await deliver(chatId, { text: 'plain hello' });
        expect(mockStored).toHaveLength(1);
        expect((await row(deliveryId)).relayRetry).toMatchObject({
          unsure: true, pendingNotice: { text: NO_LEAD, chatId },
        });
        expect((await row(deliveryId)).noticeRetry).toBeUndefined();
        const counts = await sweepSlackInboundRetries(later(11));
        expect(counts).toMatchObject({ unsure: 1, noticesSent: 1 });
        sentTwice(NO_LEAD);
        const after = await row(deliveryId);
        expect(after.relayRetry).toBeUndefined();
        expect(after.noticeRetry).toBeUndefined();
        expect(mockStored).toHaveLength(1);
        expect(PGMessage.create).toHaveBeenCalledTimes(1);
      } finally {
        keep.mockRestore();
      }
    });

    test('a run that stopped after storing a no-lead message still sends its reply, and only that', async () => {
      const { chatId, integration } = await setup();
      const event = { channel: chatId, channel_type: 'im', user: 'U1', text: 'plain hello', ts: '1700000003.000100' };
      const fields = slackRelayRetryFields('T1', event);
      fields.relayRetry.unsure = true;
      fields.relayRetry.pendingNotice = { integrationId: String(integration._id), chatId, text: NO_LEAD };
      fields.relayRetry.nextAttemptAt = new Date(Date.now() - SLACK_RETRY_LEASE_MS);
      await claimDelivery('slack', 'T1:EvStoppedNoLead', WEBHOOK_DELIVERY_TTL_MS, fields);
      expect(await sweepSlackInboundRetries()).toMatchObject({ unsure: 1, noticesSent: 1 });
      expect(mockPosts.map((post) => post.text)).toEqual([NO_LEAD]);
      expect(mockStored).toHaveLength(0);
      const after = await row('T1:EvStoppedNoLead');
      expect(after.relayRetry).toBeUndefined();
      expect(after.noticeRetry).toBeUndefined();
    });

    test('a no-lead reply that was sent is not kept, so the chat hears it once', async () => {
      const { chatId } = await setup();
      const { deliveryId } = await deliver(chatId, { text: 'plain hello' });
      expect(mockPosts.filter((post) => post.text === NO_LEAD)).toHaveLength(1);
      const after = await row(deliveryId);
      expect(after.relayRetry).toBeUndefined();
      expect(after.noticeRetry).toBeUndefined();
      await sweepSlackInboundRetries(later(120));
      expect(mockPosts.filter((post) => post.text === NO_LEAD)).toHaveLength(1);
    });

    // A run that stalled in its send past its lease can't keep its reply over
    // the one the run that took over kept, or bring back one already sent.
    test('a run that lost its lease keeps no reply', async () => {
      const { chatId } = await setup({ withPod: false });
      let releaseFirst;
      mockPostResults.push(new Promise((resolve) => { releaseFirst = resolve; }));
      mockPostResults.push({ ok: false, error: 'ratelimited' });
      const event = { channel: chatId, channel_type: 'im', user: 'U1', text: 'stalled send', ts: '1700000005.000100' };
      const fields = slackRelayRetryFields('T1', event);
      await claimDelivery('slack', 'T1:EvStalledSend', WEBHOOK_DELIVERY_TTL_MS, fields);
      const first = finishSlackEvent('T1:EvStalledSend', 'T1', event, fields.relayRetry.nextAttemptAt);
      while (mockPosts.length < 1) {
        // eslint-disable-next-line no-await-in-loop
        await new Promise((resolve) => setImmediate(resolve));
      }
      // The sweep's run sends the refusal, fails, keeps it, and its reply pass
      // sends that one on.
      const swept = await sweepSlackInboundRetries(later(11));
      expect(swept).toMatchObject({ relayed: 1, noticesSent: 1 });
      expect((await row('T1:EvStalledSend')).noticeRetry).toBeUndefined();
      releaseFirst({ ok: false, error: 'ratelimited' });
      await first;
      expect((await row('T1:EvStalledSend')).noticeRetry).toBeUndefined();
      expect(mockPosts.filter((post) => post.text === NO_ACTIVE_POD)).toHaveLength(3);
    });

    test('a reply kept for one chat is dropped once the connector is bound to another', async () => {
      const { chatId, integration } = await setup({ withPod: false });
      mockPostResults.push(new Error('socket hang up'));
      const { deliveryId } = await deliver(chatId);
      expect((await row(deliveryId)).noticeRetry).toMatchObject({ chatId, text: NO_ACTIVE_POD });
      await Integration.updateOne({ _id: integration._id }, { $set: { 'config.chatId': 'Dnew' } });
      expect((await sweepSlackInboundRetries(later(2))).noticesDropped).toBe(1);
      expect(mockPosts.filter((post) => post.chatId === 'Dnew')).toHaveLength(0);
      expect((await row(deliveryId)).noticeRetry).toBeUndefined();
    });

    test('a reply Slack refuses for good is not kept', async () => {
      const { chatId } = await setup({ withPod: false });
      mockPostResults.push({ ok: false, error: 'channel_not_found' });
      const { deliveryId } = await deliver(chatId);
      expect((await row(deliveryId)).noticeRetry).toBeUndefined();
    });

    test('a reply that keeps failing is dropped after its last try', async () => {
      const { chatId } = await setup({ withPod: false });
      for (let i = 0; i <= SLACK_RETRY_MAX_ATTEMPTS; i += 1) mockPostResults.push({ ok: false, error: 'ratelimited' });
      const { deliveryId } = await deliver(chatId);
      let minutes = 0;
      for (let run = 1; run <= SLACK_RETRY_MAX_ATTEMPTS; run += 1) {
        minutes += 61;
        // eslint-disable-next-line no-await-in-loop
        await sweepSlackInboundRetries(later(minutes));
      }
      expect((await row(deliveryId)).noticeRetry).toBeUndefined();
      expect(mockPosts.filter((post) => post.text === NO_ACTIVE_POD)).toHaveLength(SLACK_RETRY_MAX_ATTEMPTS + 1);
    });

    test('a connector switched off since is not written to', async () => {
      const { chatId, integration } = await setup({ withPod: false });
      mockPostResults.push(new Error('socket hang up'));
      const { deliveryId } = await deliver(chatId);
      await Integration.updateOne({ _id: integration._id }, { $set: { isActive: false } });
      expect((await sweepSlackInboundRetries(later(2))).noticesDropped).toBe(1);
      expect(mockPosts).toHaveLength(1);
      expect((await row(deliveryId)).noticeRetry).toBeUndefined();
    });
  });

  test('the row keeps only what the relay reads', async () => {
    const event = {
      channel: 'D1', ts: '1.2', text: 'hi', user: 'U1', channel_type: 'im', blocks: [{ type: 'rich_text' }],
      user_profile: { real_name: 'Sam', display_name: 'sam', image_72: 'https://example.com/a.png' },
      $where: 'x',
    };
    const { relayRetry } = slackRelayRetryFields('T1;drop', event);
    expect(relayRetry.teamId).toBe('T1drop');
    expect(relayRetry.event).toEqual({
      channel: 'D1', ts: '1.2', text: 'hi', user: 'U1', channel_type: 'im', user_profile: { real_name: 'Sam', display_name: 'sam' },
    });
  });
});
