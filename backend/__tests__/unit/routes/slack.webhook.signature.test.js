const crypto = require('crypto');
const util = require('util');
const request = require('supertest');
const express = require('express');

jest.mock('../../../models/Integration', () => ({ find: jest.fn(), findById: jest.fn() }));
jest.mock('../../../integrations', () => ({ get: jest.fn() }));
jest.mock('../../../models/WebhookDelivery', () => ({
  create: jest.fn(), deleteOne: jest.fn(), updateOne: jest.fn(), findOne: jest.fn(),
}));
jest.mock('../../../services/slackBridgeService', () => ({ relaySlackMessageToPod: jest.fn() }));

const deliveries = require('../../../models/WebhookDelivery');
const Integration = require('../../../models/Integration');
const slackRoutes = require('../../../routes/webhooks/slack');

const app = express();
// The response in flight, so a test can ask whether Slack has its answer yet.
let currentRes = null;
app.use((_req, res, next) => { currentRes = res; next(); });
app.use(express.json({ verify: (req, _res, buf) => { req.rawBody = buf.toString(); } }));
app.use('/api/webhooks/slack', slackRoutes);

const signingSecret = 'slack-signing-secret';
const eventBody = {
  event_id: 'Ev1',
  team_id: 'T1',
  event: {
    type: 'message', channel_type: 'im', channel: 'D1', user: 'U1', text: 'hello',
  },
};
const signatureHeaders = (body, timestamp = Math.floor(Date.now() / 1000)) => {
  const raw = JSON.stringify(body);
  const signature = `v0=${crypto.createHmac('sha256', signingSecret).update(`v0:${timestamp}:${raw}`).digest('hex')}`;
  return { 'X-Slack-Request-Timestamp': String(timestamp), 'X-Slack-Signature': signature };
};

describe('installable Slack webhook signature and acknowledgement', () => {
  beforeEach(() => {
    process.env.SLACK_SIGNING_SECRET = signingSecret;
    jest.clearAllMocks();
    deliveries.create.mockResolvedValue({});
    deliveries.deleteOne.mockResolvedValue({});
    deliveries.updateOne.mockResolvedValue({ matchedCount: 1, modifiedCount: 1 });
    // An unsure outcome reads the row for a reply its mark kept: none here.
    deliveries.findOne.mockReturnValue({ select: () => ({ lean: async () => ({ relayRetry: { unsure: true } }) }) });
  });
  afterAll(() => delete process.env.SLACK_SIGNING_SECRET);

  test('rejects invalid signatures before receipt creation', async () => {
    const response = await request(app).post('/api/webhooks/slack/events').send(eventBody);
    expect(response.status).toBe(401);
    expect(deliveries.create).not.toHaveBeenCalled();
  });

  test('rejects signatures outside the five-minute freshness window', async () => {
    const staleTimestamp = Math.floor((Date.now() - (5 * 60_000 + 1)) / 1000);
    const response = await request(app)
      .post('/api/webhooks/slack/events')
      .set(signatureHeaders(eventBody, staleTimestamp))
      .send(eventBody);

    expect(response.status).toBe(401);
    expect(deliveries.create).not.toHaveBeenCalled();
  });

  test('rejects when the signing secret is missing', async () => {
    delete process.env.SLACK_SIGNING_SECRET;
    const response = await request(app)
      .post('/api/webhooks/slack/events')
      .set(signatureHeaders(eventBody))
      .send(eventBody);

    expect(response.status).toBe(401);
    expect(deliveries.create).not.toHaveBeenCalled();
  });

  test('returns 503 when the delivery claim store is unavailable', async () => {
    deliveries.create.mockRejectedValueOnce(new Error('mongo unavailable'));
    const response = await request(app)
      .post('/api/webhooks/slack/events')
      .set(signatureHeaders(eventBody))
      .send(eventBody);

    expect(response.status).toBe(503);
    expect(require('../../../services/slackBridgeService').relaySlackMessageToPod).not.toHaveBeenCalled();
  });

  test('authenticates and answers a legacy URL verification challenge before deduplication', async () => {
    // `isActive` is load-bearing on this route since TASK-141: an inactive row
    // answers 404 like an unknown id, so a fixture without it described a state
    // the route now refuses.
    const legacyIntegration = {
      _id: 'integration-1', type: 'slack', isActive: true, config: { signingSecret },
    };
    Integration.findById.mockResolvedValue(legacyIntegration);
    const body = { type: 'url_verification', challenge: 'challenge-1' };
    const response = await request(app)
      .post('/api/webhooks/slack/integration-1')
      .set(signatureHeaders(body))
      .send(body);

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ challenge: 'challenge-1' });
    expect(deliveries.create).not.toHaveBeenCalled();
  });

  test('drops non-DM events before they create a receipt or resolve a connector', async () => {
    const body = { ...eventBody, event: { ...eventBody.event, channel_type: 'channel' } };
    const response = await request(app).post('/api/webhooks/slack/events').set(signatureHeaders(body)).send(body);
    expect(response.status).toBe(200);
    expect(deliveries.create).not.toHaveBeenCalled();
    expect(Integration.find).not.toHaveBeenCalled();
  });

  test('acknowledges a claimed DM event and resolves only its bound team/channel', async () => {
    Integration.find.mockReturnValue({ limit: () => ({ lean: async () => [] }) });

    const response = await request(app).post('/api/webhooks/slack/events').set(signatureHeaders(eventBody)).send(eventBody);
    expect(response.status).toBe(200);
    await new Promise((resolve) => setImmediate(resolve));
    expect(deliveries.create).toHaveBeenCalledWith(expect.objectContaining({
      provider: 'slack', deliveryId: 'T1:Ev1',
    }));
    // The event rides on the claim, written before the ack, so a later run has it.
    const [claim] = deliveries.create.mock.calls[0];
    expect(claim.relayRetry).toMatchObject({
      teamId: 'T1', attempts: 0, event: { channel: 'D1', user: 'U1', text: 'hello', channel_type: 'im' },
    });
    expect(claim.relayRetry.nextAttemptAt.getTime()).toBeGreaterThan(Date.now());
    expect(claim.relayRetry.event).not.toHaveProperty('type');
    expect(Integration.find).toHaveBeenCalledWith(expect.objectContaining({
      type: 'slack', 'config.teamId': 'T1', 'config.chatId': 'D1', 'config.chatType': 'im', isActive: true,
    }));
  });

  // F727: Slack hears 200 before the relay runs, so a slow relay never makes
  // Slack time out and send the event again.
  test('answers Slack before the relay finishes', async () => {
    const { relaySlackMessageToPod } = require('../../../services/slackBridgeService');
    Integration.find.mockReturnValue({
      limit: () => ({ lean: async () => [{ _id: 'integration-1', type: 'slack', config: { chatId: 'D1' } }] }),
    });
    let release;
    let started;
    let answeredFirst = null;
    const relayStarted = new Promise((resolve) => { started = resolve; });
    relaySlackMessageToPod.mockImplementationOnce(() => {
      answeredFirst = currentRes?.headersSent === true;
      started();
      return new Promise((resolve) => { release = resolve; });
    });

    const response = await request(app).post('/api/webhooks/slack/events')
      .set(signatureHeaders(eventBody)).send(eventBody);
    expect(response.status).toBe(200);
    // The relay began after the answer went out, and is still held.
    await relayStarted;
    expect(answeredFirst).toBe(true);
    expect(relaySlackMessageToPod).toHaveBeenCalledTimes(1);
    release({ relayed: true });
  });

  test('acks a paused connector event, records its receipt, and relays again after resume', async () => {
    const duplicate = Object.assign(new Error('duplicate'), { code: 11000 });
    deliveries.create
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(duplicate)
      .mockResolvedValueOnce({});
    const pausedIntegration = {
      _id: 'integration-paused', type: 'slack', isActive: true, status: 'connected',
      config: {
        teamId: 'T1', chatId: 'D1', chatType: 'im', liveRelay: true,
        adminPause: { reason: 'Safety review', at: new Date(), adminId: 'admin-1' },
      },
    };
    const resumedIntegration = { ...pausedIntegration, config: { ...pausedIntegration.config } };
    delete resumedIntegration.config.adminPause;
    let paused = true;
    Integration.find.mockImplementation((query) => ({
      limit: () => ({ lean: async () => (
        query['config.adminPause']?.$exists === false && paused ? [] : [resumedIntegration]
      ) }),
    }));
    const bridge = require('../../../services/slackBridgeService');
    bridge.relaySlackMessageToPod.mockResolvedValue({ relayed: true });

    const first = await request(app).post('/api/webhooks/slack/events').set(signatureHeaders(eventBody)).send(eventBody);
    await new Promise((resolve) => setImmediate(resolve));
    const second = await request(app).post('/api/webhooks/slack/events').set(signatureHeaders(eventBody)).send(eventBody);
    paused = false; // admin resume clears config.adminPause on the projection.
    const resumedBody = { ...eventBody, event_id: 'Ev2' };
    const resumed = await request(app).post('/api/webhooks/slack/events').set(signatureHeaders(resumedBody)).send(resumedBody);
    await new Promise((resolve) => setImmediate(resolve));

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(resumed.status).toBe(200);
    expect(Integration.find).toHaveBeenCalledWith(expect.objectContaining({
      'config.adminPause': { $exists: false },
    }));
    expect(bridge.relaySlackMessageToPod).toHaveBeenCalledTimes(1);
    expect(bridge.relaySlackMessageToPod).toHaveBeenCalledWith(expect.objectContaining({
      integration: resumedIntegration,
    }));
  });

  test('a relay that fails before the write keeps the claim and is run again later', async () => {
    Integration.find.mockReturnValue({ limit: () => ({ lean: async () => [{
      _id: 'integration-1', type: 'slack', config: { teamId: 'T1', chatId: 'D1', chatType: 'im', liveRelay: true },
    }] }) });
    const bridge = require('../../../services/slackBridgeService');
    bridge.relaySlackMessageToPod.mockRejectedValueOnce(new Error('connection reset'));
    const logged = jest.spyOn(console, 'error').mockImplementation(() => {});

    const response = await request(app).post('/api/webhooks/slack/events').set(signatureHeaders(eventBody)).send(eventBody);
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));

    expect(response.status).toBe(200);
    expect(deliveries.deleteOne).not.toHaveBeenCalled();
    const lease = deliveries.create.mock.calls[0][0].relayRetry.nextAttemptAt;
    expect(deliveries.updateOne).toHaveBeenCalledWith(
      { provider: 'slack', deliveryId: 'T1:Ev1', 'relayRetry.nextAttemptAt': lease },
      {
        $set: { 'relayRetry.attempts': 1, 'relayRetry.nextAttemptAt': expect.any(Date) },
        // A mark the failed run left goes too: nothing was stored.
        $unset: { 'relayRetry.unsure': 1, 'relayRetry.pendingNotice': 1 },
      },
    );
    logged.mockRestore();
  });

  test('a relay that fails once the message may be stored is not run again', async () => {
    Integration.find.mockReturnValue({ limit: () => ({ lean: async () => [{
      _id: 'integration-1', type: 'slack', config: { teamId: 'T1', chatId: 'D1', chatType: 'im', liveRelay: true },
    }] }) });
    const bridge = require('../../../services/slackBridgeService');
    bridge.relaySlackMessageToPod.mockImplementationOnce(async ({ progress }) => {
      await progress.beforeWrite();
      progress.mayHaveWritten = true;
      throw new Error('write timed out');
    });
    const logged = jest.spyOn(console, 'error').mockImplementation(() => {});

    await request(app).post('/api/webhooks/slack/events').set(signatureHeaders(eventBody)).send(eventBody);
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));

    const lease = deliveries.create.mock.calls[0][0].relayRetry.nextAttemptAt;
    expect(deliveries.updateOne).toHaveBeenCalledWith(
      { provider: 'slack', deliveryId: 'T1:Ev1', 'relayRetry.nextAttemptAt': lease },
      { $set: { 'relayRetry.unsure': true } },
    );
    expect(deliveries.updateOne).toHaveBeenLastCalledWith(
      expect.objectContaining({ provider: 'slack', deliveryId: 'T1:Ev1' }), { $unset: { relayRetry: 1 } },
    );
    logged.mockRestore();
  });

  test('a failure after the ack logs the channel and timestamp, never the text', async () => {
    Integration.find.mockReturnValue({ limit: () => ({ lean: async () => [{
      _id: 'integration-1', type: 'slack', config: { teamId: 'T1', chatId: 'D1', chatType: 'im', liveRelay: true },
    }] }) });
    const bridge = require('../../../services/slackBridgeService');
    bridge.relaySlackMessageToPod.mockRejectedValueOnce(new Error('connection reset'));
    const logged = jest.spyOn(console, 'error').mockImplementation(() => {});
    const body = { ...eventBody, event_id: 'EvLog', event: { ...eventBody.event, ts: '171234.9999' } };

    await request(app).post('/api/webhooks/slack/events').set(signatureHeaders(body)).send(body);
    await new Promise((resolve) => setImmediate(resolve));

    // Rendered as console renders it, so a value in the format string would show.
    expect(logged.mock.calls.every(([format]) => !String(format).includes('171234'))).toBe(true);
    const line = logged.mock.calls.map((call) => util.format(...call)).find((text) => text.includes('[slack-events]'));
    expect(line).toContain('not relayed yet, will try again channel=D1 ts=171234.9999');
    expect(line).toContain('connection reset');
    expect(line).not.toContain('hello');
    logged.mockRestore();
  });

  test('never attributes an inbound DM when two active bindings match', async () => {
    Integration.find.mockReturnValue({ limit: () => ({ lean: async () => [
      { _id: 'older', createdBy: 'lily' },
      { _id: 'newer', createdBy: 'sam' },
    ] }) });
    const bridge = require('../../../services/slackBridgeService');

    const response = await request(app).post('/api/webhooks/slack/events').set(signatureHeaders(eventBody)).send(eventBody);
    await new Promise((resolve) => setImmediate(resolve));

    expect(response.status).toBe(200);
    expect(bridge.relaySlackMessageToPod).not.toHaveBeenCalled();
  });

  test('refuses commands for an ambiguously bound DM', async () => {
    Integration.find.mockReturnValue({ limit: () => ({ lean: async () => [
      { _id: 'older' }, { _id: 'newer' },
    ] }) });
    const body = { team_id: 'T1', channel_id: 'D1', user_id: 'U1', text: 'mode mirror' };

    const response = await request(app).post('/api/webhooks/slack/commands').set(signatureHeaders(body)).send(body);

    expect(response.status).toBe(409);
    expect(response.body.text).toContain('more than one Commonly connection');
    expect(Integration.find).toHaveBeenCalledWith(expect.objectContaining({
      'config.teamId': 'T1', 'config.chatId': 'D1', 'config.slackUserId': 'U1',
    }));
  });
});
