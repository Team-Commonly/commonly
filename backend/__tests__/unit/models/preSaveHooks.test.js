// Every pre('save') hook in models/ runs to completion and still rejects what it
// should reject. Mongoose 9 calls a pre hook with (opts) rather than (next), so
// a hook that still calls next() throws "next is not a function" and the save
// fails; a hook that returned next(err) to refuse a document must throw instead.
// This file saves through each hook on both its accept and refuse paths.
const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');
const User = require('../../../models/User');
const Pod = require('../../../models/Pod');
const Message = require('../../../models/Message');
const ExternalLink = require('../../../models/ExternalLink');
const DiscordIntegration = require('../../../models/DiscordIntegration');
const {
  setupMongoDb,
  closeMongoDb,
  clearMongoDb,
} = require('../../utils/testUtils');

describe('pre(save) hooks', () => {
  beforeAll(async () => {
    await setupMongoDb();
  });

  afterAll(async () => {
    await closeMongoDb();
  });

  afterEach(async () => {
    await clearMongoDb();
  });

  const makeUser = (n = 1) => new User({
    username: `hook-user-${n}`,
    email: `hook-${n}@example.com`,
    password: 'Pass123!',
  });

  describe('User', () => {
    it('hashes the password on create and leaves tokenVersion alone', async () => {
      const user = await makeUser().save();
      expect(user.password).not.toBe('Pass123!');
      expect(await bcrypt.compare('Pass123!', user.password)).toBe(true);
      expect(user.tokenVersion || 0).toBe(0);
    });

    it('saves an edit that does not touch the password', async () => {
      const user = await makeUser().save();
      const hash = user.password;
      user.username = 'hook-user-renamed';
      await user.save();
      const stored = await User.findById(user._id).lean();
      expect(stored.username).toBe('hook-user-renamed');
      expect(stored.password).toBe(hash);
    });

    it('re-hashes a changed password and bumps tokenVersion', async () => {
      const user = await makeUser().save();
      const before = user.tokenVersion || 0;
      user.password = 'NewPass456!';
      await user.save();
      expect(await bcrypt.compare('NewPass456!', user.password)).toBe(true);
      expect(user.tokenVersion).toBe(before + 1);
    });
  });

  describe('Pod', () => {
    it('adds the creator to members of a new pod, once', async () => {
      const user = await makeUser().save();
      const pod = await new Pod({ name: 'Hooks', type: 'chat', createdBy: user._id }).save();
      expect(pod.members.map(String)).toEqual([String(user._id)]);
      pod.name = 'Hooks renamed';
      await pod.save();
      const stored = await Pod.findById(pod._id).lean();
      expect(stored.members.map(String)).toEqual([String(user._id)]);
    });
  });

  describe('Message', () => {
    it('marks a new message freshness-pending and saves an edit to it', async () => {
      const user = await makeUser().save();
      const pod = await new Pod({ name: 'Hooks', type: 'chat', createdBy: user._id }).save();
      const message = await new Message({ podId: pod._id, userId: user._id, content: 'hello' }).save();
      expect(message.freshnessPending).toBe(true);
      message.content = 'hello again';
      await message.save();
      const stored = await Message.findById(message._id).lean();
      expect(stored.content).toBe('hello again');
    });
  });

  describe('ExternalLink', () => {
    let user;
    let pod;

    beforeEach(async () => {
      user = await makeUser().save();
      pod = await new Pod({ name: 'Hooks', type: 'chat', createdBy: user._id }).save();
    });

    it('saves a link with a URL', async () => {
      const link = await new ExternalLink({
        podId: pod._id, name: 'Docs', type: 'other_link', url: 'https://example.com', createdBy: user._id,
      }).save();
      expect(link._id).toBeDefined();
    });

    it('refuses a non-WeChat link without a URL', async () => {
      await expect(new ExternalLink({
        podId: pod._id, name: 'Docs', type: 'other_link', createdBy: user._id,
      }).save()).rejects.toThrow('URL is required for non-WeChat links');
    });

    it('refuses a WeChat link with neither a QR code nor a URL', async () => {
      await expect(new ExternalLink({
        podId: pod._id, name: 'Group', type: 'wechat', createdBy: user._id,
      }).save()).rejects.toThrow('WeChat links require either a QR code or URL');
    });
  });

  describe('DiscordIntegration', () => {
    const base = {
      integrationId: new mongoose.Types.ObjectId(),
      webhookId: 'webhook-1',
      serverId: 'guild-1',
      serverName: 'Guild',
      channelId: 'channel-1',
      channelName: 'general',
    };

    it('saves a Discord webhook URL', async () => {
      const doc = await new DiscordIntegration({
        ...base, webhookUrl: 'https://discord.com/api/webhooks/1/abc',
      }).save();
      expect(doc._id).toBeDefined();
    });

    it('refuses a webhook URL that is not Discord', async () => {
      await expect(new DiscordIntegration({
        ...base, webhookUrl: 'https://example.com/hook',
      }).save()).rejects.toThrow('Invalid Discord webhook URL format');
    });
  });
});
