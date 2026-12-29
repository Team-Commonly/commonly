// A reply in a thread where two agents are blocked answers the one it names.
// Telling one agent to go ahead used to clear the other's card as well.
const mongoose = require('mongoose');
const Pod = require('../../models/Pod');
const AttentionItem = require('../../models/AttentionItem');
const User = require('../../models/User');
const PGMessage = require('../../models/pg/Message');
const { AgentInstallation } = require('../../models/AgentRegistry');
const service = require('../../services/attentionItemService');
const { setupMongoDb, closeMongoDb, clearMongoDb } = require('../utils/testUtils');

describe('two agents blocked in one thread', () => {
  beforeAll(setupMongoDb);
  afterAll(closeMongoDb);
  afterEach(clearMongoDb);

  let who;
  let pod;
  let hopper;
  let turing;
  const agentUser = (name) => User.create({
    username: name, email: `${name}@agents.example.com`, password: 'Password123!', isBot: true,
    botMetadata: { agentName: name, instanceId: 'default', displayName: name },
  });

  const blockedRow = (messageId, agent) => ({
    recipientUserId: who.sam, podId: pod._id, kind: 'blocked', status: 'open',
    source: { type: 'message', id: messageId }, title: `${agent.username} is blocked`,
    actorUserId: agent._id, messageId, threadRootId: '910',
    sourceCreatedAt: new Date(Date.now() - 60 * 60 * 1000),
  });

  beforeEach(async () => {
    who = { sam: new mongoose.Types.ObjectId(), ada: new mongoose.Types.ObjectId() };
    pod = await Pod.create({ name: 'Launch', type: 'team', createdBy: who.sam, members: [who.sam, who.ada] });
    hopper = await agentUser('hopper');
    turing = await agentUser('turing');
    await agentUser('nova');
    await AgentInstallation.create(['hopper', 'turing', 'nova'].map((agentName) => ({
      agentName, instanceId: 'default', podId: pod._id, version: '1.0.0', installedBy: who.sam, status: 'active',
    })));
    await AttentionItem.insertMany([
      blockedRow('911', hopper),
      blockedRow('912', turing),
    ]);
    const authors = { 910: who.sam, 911: hopper._id, 912: turing._id, 913: hopper._id, 914: who.ada };
    jest.spyOn(PGMessage, 'findAuthor').mockImplementation(async (id) => (
      authors[id] ? { userId: String(authors[id]), podId: String(pod._id) } : null
    ));
  });
  afterEach(() => jest.restoreAllMocks());

  const reply = (extra) => service.resolveMentionAttentionForReply({
    recipientUserId: who.sam, podId: pod._id, repliedAt: new Date(), threadRootId: '910', ...extra,
  });
  const stillOpen = async () => (await AttentionItem.find({ status: 'open' }).sort({ messageId: 1 }).lean())
    .map((row) => row.messageId);

  it('replying to one agent\'s blocked message leaves the other agent\'s card open', async () => {
    await reply({ replyToMessageId: '911', content: 'Use the staging key' });
    expect(await stillOpen()).toEqual(['912']);
  });

  it('replying to a later message from that agent closes its card, and only its card', async () => {
    await reply({ replyToMessageId: '913', content: 'Use the staging key' });
    expect(await stillOpen()).toEqual(['912']);
  });

  it.each([
    ['replying to', { replyToMessageId: '911', content: 'Use the staging key' }],
    ['mentioning', { content: '@hopper use the staging key' }],
  ])('%s the same agent twice leaves the other agent\'s card open', async (_label, extra) => {
    await reply(extra);
    await reply(extra);
    expect(await stillOpen()).toEqual(['912']);
  });

  it('mentioning one agent in the thread closes that agent\'s card only', async () => {
    await reply({ content: '@turing go ahead' });
    expect(await stillOpen()).toEqual(['911']);
  });

  it('replying to one agent and mentioning the other closes both', async () => {
    await reply({ replyToMessageId: '911', content: 'Done, and @turing you too' });
    expect(await stillOpen()).toEqual([]);
  });

  it.each(['Both of you can go ahead', 'Logged at ops@example.com, go ahead'])(
    'a thread reply that names no agent still closes both: %s',
    async (content) => {
      await reply({ content });
      expect(await stillOpen()).toEqual([]);
    },
  );

  // None of these names anyone who had a card here, so each answers the thread.
  it.each([
    ['a reply to your own first message', { replyToMessageId: '910', content: 'Both of you can go ahead' }],
    ['a reply to a teammate\'s message', { replyToMessageId: '914', content: 'Agreed, go ahead' }],
    ['a mention of an agent that never had a card', { content: 'Use the staging key, ask @nova if it fails' }],
  ])('%s closes both', async (_label, extra) => {
    await reply(extra);
    expect(await stillOpen()).toEqual([]);
  });

  it('leaves the cards open when who the reply answers can\'t be read', async () => {
    PGMessage.findAuthor.mockRejectedValueOnce(new Error('pg blip'));
    await reply({ replyToMessageId: '911', content: 'Use the staging key' });
    expect(await stillOpen()).toEqual(['911', '912']);
  });
});
