const mongoose = require('mongoose');
const request = require('supertest');
const express = require('express');

// An accepted SMTP2GO v3 answer: the digest counts only that as delivered (F506).
const mockSendEmail = jest.fn().mockResolvedValue({ data: { data: { succeeded: 1, failed: 0, failures: [] } } });
jest.mock('../../services/emailService', () => ({ sendEmail: mockSendEmail }));
jest.mock('jsonwebtoken', () => ({}));

const User = require('../../models/User');
const NeedsYouEmail = require('../../models/NeedsYouEmail');
const NeedsYouEmailQuota = require('../../models/NeedsYouEmailQuota');
const AttentionItem = require('../../models/AttentionItem');
const Pod = require('../../models/Pod');
const Summary = require('../../models/Summary');
const { sendNeedsYouEmail } = require('../../services/needsYouEmailService');
const digestEmailService = require('../../services/digestEmailService');
const emailRoutes = require('../../routes/email');
const { setupMongoDb, closeMongoDb, clearMongoDb } = require('../utils/testUtils');

const app = express();
app.set('trust proxy', ['loopback', 'linklocal', 'uniquelocal']);
app.use('/api/email', emailRoutes);

let sequence = 0;
const human = async (extra = {}) => {
  sequence += 1;
  return User.create({
    username: `needs-email-${sequence}`,
    email: `person-${sequence}@mail.example.org`,
    password: 'Password123!', verified: true,
    lastActive: new Date(Date.now() - 11 * 60 * 1000),
    ...extra,
  });
};
const item = (user, title) => ({
  _id: new mongoose.Types.ObjectId(), recipientUserId: user._id,
  title, detail: '<review this> & decide', podName: 'Research', actorName: 'Scout',
});

describe('needs-you email', () => {
  const originalEnv = process.env;
  beforeAll(async () => {
    await setupMongoDb();
    // Tier 1 drops the database. Wait for the unique claim and quota indexes
    // before racing sends; otherwise a retry can create a second claim row.
    // init() first: syncIndexes() does not wait for the autoIndex build
    // mongoose starts on connect, and FerretDB deadlocks two index builds on
    // one collection.
    await Promise.all([NeedsYouEmail, NeedsYouEmailQuota].map(async (model) => {
      await model.init();
      await model.syncIndexes();
    }));
  });
  afterAll(async () => { process.env = originalEnv; await closeMongoDb(); });
  beforeEach(async () => {
    await clearMongoDb();
    mockSendEmail.mockClear();
    process.env = {
      ...originalEnv,
      SMTP2GO_API_KEY: 'test-key', SMTP2GO_FROM_EMAIL: 'team@commonly.me',
      FRONTEND_URL: 'https://commonly.me', BACKEND_URL: 'https://api.commonly.me',
    };
  });

  it('sends once per item, caps at three per person per UTC day, and records a write-once click', async () => {
    const user = await human();
    const rows = Array.from({ length: 4 }, (_, index) => item(user, `Ask ${index}`));
    await Promise.all(rows.map(sendNeedsYouEmail));
    await sendNeedsYouEmail(rows[0]);

    expect(mockSendEmail).toHaveBeenCalledTimes(3);
    const claims = await NeedsYouEmail.find({ recipientUserId: user._id });
    expect(claims).toHaveLength(4);
    expect(claims.filter((row) => row.status === 'overflow')).toHaveLength(1);
    expect((await NeedsYouEmailQuota.findOne({ recipientUserId: user._id })).count).toBe(3);
    const unsubscribeToken = (await User.findById(user._id).select('+digestUnsubscribeToken')).digestUnsubscribeToken;
    expect(mockSendEmail.mock.calls.every(([mail]) => mail.textBody.includes(`/unsubscribe/needs-you/${unsubscribeToken}`))).toBe(true);
    const delivered = await NeedsYouEmail.findOne({ recipientUserId: user._id, status: 'sent' }).select('+clickToken');
    const open = (headers) => request(app).get(`/api/email/needs-you/open/${delivered.clickToken}`).set(headers);
    const clicked = async () => (await NeedsYouEmail.findById(delivered._id)).clickedAt;
    // The link always works; the click is noted only where usage data is on.
    for (const headers of [{ 'cf-ipcountry': 'US', dnt: '1' }, { 'cf-ipcountry': 'US', 'sec-gpc': '1' }, { 'cf-ipcountry': 'DE' }]) {
      // eslint-disable-next-line no-await-in-loop
      expect((await open(headers)).status).toBe(302);
      // eslint-disable-next-line no-await-in-loop
      expect(await clicked()).toBeUndefined();
    }
    await User.updateOne({ _id: user._id }, { $set: { 'preferences.usageEvents': false } });
    expect((await open({ 'cf-ipcountry': 'US' })).status).toBe(302);
    expect(await clicked()).toBeUndefined();
    await User.updateOne({ _id: user._id }, { $unset: { 'preferences.usageEvents': 1 } });
    // The setting can't be read: no click is noted, and the page still opens.
    const lookup = jest.spyOn(User, 'findById').mockImplementationOnce(() => ({
      select: () => ({ lean: () => Promise.reject(new Error('database unavailable')) }),
    }));
    const unread = await open({ 'cf-ipcountry': 'US' });
    expect(lookup).toHaveBeenCalledTimes(1);
    lookup.mockRestore();
    expect(unread.status).toBe(302);
    expect(unread.headers.location).toBe(`https://commonly.me/v2/activity?item=${delivered.attentionItemId}`);
    expect(await clicked()).toBeUndefined();
    const response = await open({ 'cf-ipcountry': 'US' });
    expect(response.status).toBe(302);
    expect(response.headers.location).toBe(`https://commonly.me/v2/activity?item=${delivered.attentionItemId}`);
    const firstClick = (await NeedsYouEmail.findById(delivered._id)).clickedAt;
    await open({ 'cf-ipcountry': 'US' });
    expect((await NeedsYouEmail.findById(delivered._id)).clickedAt.getTime()).toBe(firstClick.getTime());
    const deliveredBody = JSON.stringify(mockSendEmail.mock.calls[0][0]);
    expect(deliveredBody).not.toContain('review this');
    expect(deliveredBody).not.toContain('Research');
    expect(deliveredBody).not.toContain('Scout');
    expect(deliveredBody).not.toContain('Ask 0');
  });

  // F519: the click link carries this send's return tag; the redirect hands
  // on a well-formed tag and drops anything else; an accepted send is noted.
  it('tags the click link, hands the tag through the redirect, and notes the accepted send', async () => {
    const emailReturns = require('../../services/emailReturnService');
    const noted = jest.spyOn(emailReturns, 'noteSend').mockResolvedValue(undefined);
    mockSendEmail.mockResolvedValueOnce({ data: { data: { succeeded: 1, failed: 0, failures: [] } } });
    const user = await human();
    const ask = { ...item(user, 'Ask'), podId: new mongoose.Types.ObjectId() };
    await sendNeedsYouEmail(ask);

    const { textBody } = mockSendEmail.mock.calls[0][0];
    const tag = /\/api\/email\/needs-you\/open\/[a-f0-9]{48}\?em=(needs-you\.[a-f0-9]{24})/.exec(textBody)?.[1];
    expect(tag).toBeDefined();
    expect(noted).toHaveBeenCalledWith(expect.objectContaining({
      sendId: tag.slice('needs-you.'.length), kind: 'needs-you', recipientUserId: user._id, podId: ask.podId,
    }));

    const delivered = await NeedsYouEmail.findOne({ recipientUserId: user._id }).select('+clickToken');
    const tagged = await request(app).get(`/api/email/needs-you/open/${delivered.clickToken}?em=${tag}`);
    expect(tagged.headers.location).toBe(`https://commonly.me/v2/activity?item=${ask._id}&em=${tag}`);
    const forged = await request(app).get(`/api/email/needs-you/open/${delivered.clickToken}?em=https://evil.test`);
    expect(forged.headers.location).toBe(`https://commonly.me/v2/activity?item=${ask._id}`);
    noted.mockRestore();
  });

  it('notes no send when the provider refused it', async () => {
    const emailReturns = require('../../services/emailReturnService');
    const noted = jest.spyOn(emailReturns, 'noteSend').mockResolvedValue(undefined);
    mockSendEmail.mockResolvedValueOnce({ data: { data: { succeeded: 0, failed: 1, failures: ['x'] } } });
    const user = await human();
    await sendNeedsYouEmail(item(user, 'Ask'));
    expect(noted).not.toHaveBeenCalled();
    noted.mockRestore();
  });

  it('skips an active, unverified, opted-out, bot, or reserved-domain recipient', async () => {
    const users = await Promise.all([
      human({ lastActive: new Date() }),
      human({ verified: false }),
      human({ emailPreferences: { needsYou: false } }),
      human({ isBot: true }),
      human({ email: 'qa@example.test' }),
    ]);
    await Promise.all(users.map((user, index) => sendNeedsYouEmail(item(user, `Ask ${index}`))));
    expect(mockSendEmail).not.toHaveBeenCalled();
    expect(await NeedsYouEmail.countDocuments()).toBe(0);
  });

  it('uses the existing unsubscribe token to opt out of only needs-you email', async () => {
    const user = await human();
    await sendNeedsYouEmail(item(user, 'First ask'));
    const fresh = await User.findById(user._id).select('+digestUnsubscribeToken');
    const response = await request(app).get(`/api/email/unsubscribe/needs-you/${fresh.digestUnsubscribeToken}`);
    expect(response.status).toBe(200);
    expect(response.text).toContain('Needs-you emails are off');
    const after = await User.findById(user._id);
    expect(after.emailPreferences.needsYou).toBe(false);
    expect(after.emailPreferences.dailyDigest).toBe(true);
    await sendNeedsYouEmail(item(user, 'Second ask'));
    expect(mockSendEmail).toHaveBeenCalledTimes(1);
  });

  it('keeps a queued overflow ask out of the digest after the unsubscribe route', async () => {
    const user = await human();
    const pod = await Pod.create({ name: 'Private pod', type: 'chat', createdBy: user._id, members: [user._id] });
    const asks = await Promise.all(Array.from({ length: 4 }, async (_, index) => AttentionItem.create({
      recipientUserId: user._id, podId: pod._id, kind: 'blocked',
      source: { type: 'message', id: `overflow-${index}` },
      title: `PRIVATE_ASK_${index}`, status: 'open',
    })));
    for (const ask of asks) {
      // eslint-disable-next-line no-await-in-loop
      await sendNeedsYouEmail(ask);
    }
    const overflow = await NeedsYouEmail.findOne({ recipientUserId: user._id, status: 'overflow' });
    expect(overflow).not.toBeNull();
    const fresh = await User.findById(user._id).select('+digestUnsubscribeToken');
    const response = await request(app).get(`/api/email/unsubscribe/needs-you/${fresh.digestUnsubscribeToken}`);
    expect(response.status).toBe(200);
    const digest = await Summary.create({
      type: 'daily-digest', title: 'Daily digest', content: '- Ordinary update',
      timeRange: { start: new Date(Date.now() - 3600000), end: new Date() },
      metadata: { totalItems: 1, userId: String(user._id) },
    });
    await digestEmailService.sendDigestEmails([{ success: true, digest }]);
    const mail = mockSendEmail.mock.calls.at(-1)[0];
    expect(mail.textBody).toContain('Ordinary update');
    expect(JSON.stringify(mail)).not.toContain('PRIVATE_ASK');
    expect(JSON.stringify(mail)).not.toContain('Waiting on you');
    expect((await NeedsYouEmail.findById(overflow._id)).includedInDigestAt).toBeUndefined();
  });
});
