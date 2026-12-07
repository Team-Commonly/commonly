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
    await finishSlackEvent(deliveryId, 'T1', event, fields.relayRetry.nextAttemptAt);
    // The no-lead reply is sent without waiting on it.
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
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

  test('a decision-card reply that throws is never run again: it may have ruled', async () => {
    const { chatId } = await setup({
      config: { cards: [{ podMessageId: 'm1', externalMessageId: '1699999999.000200', sentAt: new Date() }] },
    });
    const cards = require('../../services/decisionCardReply');
    const resolve = jest.spyOn(cards, 'resolveDecisionCardReply').mockRejectedValueOnce(new Error('after the ruling'));
    const { deliveryId } = await deliver(chatId, { thread_ts: '1699999999.000200', text: '1' });
    expect((await row(deliveryId)).relayRetry).toBeUndefined();
    await sweepSlackInboundRetries(later(120));
    expect(resolve).toHaveBeenCalledTimes(1);
    resolve.mockRestore();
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
