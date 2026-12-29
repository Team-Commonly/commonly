// F46: a person set up a Bring your own agent, copied only the MCP snippet, and
// asked Scout something. Scout's reply never named the command that starts the
// agent. Scout's turn now carries that command inline whenever the person
// writing owns an agent here that has never connected. Built from state alone.
process.env.PG_HOST = '';
process.env.NODE_ENV = 'test';

const mongoose = require('mongoose');
const { setupMongoDb, closeMongoDb, clearMongoDb } = require('../utils/testUtils');

const Pod = require('../../models/Pod');
const User = require('../../models/User');
const { AgentInstallation } = require('../../models/AgentRegistry');
const AgentIdentityService = require('../../services/agentIdentityService');
const { askerStartCommandCue } = require('../../services/askerStartCommandCue');

beforeAll(setupMongoDb);
afterAll(closeMongoDb);
beforeEach(clearMongoDb);

const BYO = { runtime: { host: 'byo', runtimeType: 'claude-code' } };

const person = (username) => User.create({
  username, email: `${username}@example.com`, password: 'not-a-real-password', isBot: false,
});

const install = async (pod, owner, agentName, { config = BYO, displayName } = {}) => {
  const bot = await AgentIdentityService.getOrCreateAgentUser(agentName, { instanceId: 'default' });
  await AgentInstallation.create({
    agentName, instanceId: 'default', podId: pod._id, installedBy: owner._id, status: 'active', version: '1.0.0', config, displayName,
  });
  return bot;
};

const chatPod = (owner, members = []) => Pod.create({
  name: 'Team pod', type: 'chat', createdBy: owner._id, members: [owner._id, ...members],
});

describe('askerStartCommandCue', () => {
  test('names the start command for an agent the asker set up here that never connected', async () => {
    const asker = await person('river');
    const pod = await chatPod(asker);
    await install(pod, asker, 'river-agent', { displayName: 'River agent' });

    const cue = await askerStartCommandCue(String(pod._id), String(asker._id));

    expect(cue).toContain('"River agent"');
    // The listener command's shape: a bare run line fails without the token.
    // F582: the run line fetches the CLI through npx, so there is no install line.
    expect(cue).not.toContain('npm i -g');
    expect(cue).toContain('\nexport COMMONLY_API_URL=<from that page>\nexport COMMONLY_AGENT_TOKEN=');
    expect(cue).toContain('export COMMONLY_AGENT_TOKEN=');
    expect(cue).toContain('npx -y @commonlyai/cli@latest agent run river-agent --adapter');
    expect(cue).toMatch(/Bring your own page/);
    // Scout wakes on every message here, so the cue must not make it reply.
    expect(cue).toMatch(/If you reply/);
    expect(cue).not.toMatch(/Answer what they asked/);
  });

  test('names at most three agents, newest first', async () => {
    const asker = await person('river');
    const pod = await chatPod(asker);
    await install(pod, asker, 'oldest-agent', { displayName: 'Oldest agent' });
    await install(pod, asker, 'older-agent', { displayName: 'Older agent' });
    await install(pod, asker, 'newer-agent', { displayName: 'Newer agent' });
    await install(pod, asker, 'newest-agent', { displayName: 'Newest agent' });

    const cue = await askerStartCommandCue(String(pod._id), String(asker._id));

    expect(cue).toContain('set up "Newest agent", "Newer agent", "Older agent", and they have never connected');
    expect(cue).not.toContain('Oldest agent');
    expect(cue).not.toContain('agent run oldest-agent');
  });

  test('says nothing once the agent has listened on its install token', async () => {
    const asker = await person('river');
    const pod = await chatPod(asker);
    await install(pod, asker, 'river-agent');
    await AgentInstallation.updateOne({ agentName: 'river-agent' }, {
      $set: { runtimeTokens: [{ tokenHash: 'h2', createdAt: new Date(), lastListenedAt: new Date() }] },
    });

    expect(await askerStartCommandCue(String(pod._id), String(asker._id))).toBe('');
  });

  test('says nothing once the agent has listened', async () => {
    const asker = await person('river');
    const pod = await chatPod(asker);
    const bot = await install(pod, asker, 'river-agent');
    await User.updateOne({ _id: bot._id }, {
      $set: { agentRuntimeTokens: [{ tokenHash: 'h1', createdAt: new Date(), lastListenedAt: new Date() }] },
    });

    expect(await askerStartCommandCue(String(pod._id), String(asker._id))).toBe('');
  });

  test('says nothing about an agent that ran before and went quiet', async () => {
    // Gone dark is not never connected: the start command may not be the fix.
    const asker = await person('river');
    const pod = await chatPod(asker);
    const bot = await install(pod, asker, 'river-agent');
    await User.updateOne({ _id: bot._id }, {
      $set: { agentRuntimeTokens: [{ tokenHash: 'h1', createdAt: new Date(), lastListenedAt: new Date(Date.now() - 2 * 3600e3) }] },
    });

    expect(await askerStartCommandCue(String(pod._id), String(asker._id))).toBe('');
  });

  test("says nothing about someone else's agent", async () => {
    const asker = await person('river');
    const owner = await person('dana');
    const pod = await chatPod(owner, [asker._id]);
    await install(pod, owner, 'dana-agent');

    expect(await askerStartCommandCue(String(pod._id), String(asker._id))).toBe('');
  });

  test("says nothing to a guest about the owner's agent, though their room's row names them", async () => {
    const asker = await person('river');
    const owner = await person('dana');
    const pod = await chatPod(owner);
    const bot = await install(pod, owner, 'dana-agent');
    const room = await Pod.create({ name: 'Dana agent', type: 'agent-room', createdBy: asker._id, members: [asker._id, bot._id] });
    await install(room, asker, 'dana-agent');

    expect(await askerStartCommandCue(String(room._id), String(asker._id))).toBe('');
  });

  test('still tells the owner in their own room with the agent', async () => {
    const owner = await person('dana');
    const pod = await chatPod(owner);
    const bot = await install(pod, owner, 'dana-agent');
    const room = await Pod.create({ name: 'Dana agent', type: 'agent-room', createdBy: owner._id, members: [owner._id, bot._id] });
    await install(room, owner, 'dana-agent');

    expect(await askerStartCommandCue(String(room._id), String(owner._id))).toContain('npx -y @commonlyai/cli@latest agent run dana-agent');
  });

  test('says nothing to an agent, even about an agent it set up', async () => {
    const owner = await person('river');
    const pod = await chatPod(owner);
    const bot = await install(pod, owner, 'river-agent');
    await install(pod, bot, 'river-helper');

    expect(await askerStartCommandCue(String(pod._id), String(bot._id))).toBe('');
  });

  test('says nothing about an agent that runs on Commonly', async () => {
    const asker = await person('river');
    const pod = await chatPod(asker);
    await install(pod, asker, 'river-hosted', { config: { runtime: { runtimeType: 'native' } } });
    // Scout itself is such an install, so most turns must not reach the bot read.
    const find = jest.spyOn(User, 'find');

    expect(await askerStartCommandCue(String(pod._id), String(asker._id))).toBe('');
    expect(find).not.toHaveBeenCalled();
    find.mockRestore();
  });

  test('says nothing about an agent placed on a computer: no command starts it (F844)', async () => {
    const asker = await person('river');
    const pod = await chatPod(asker);
    await install(pod, asker, 'river-placed', { config: { runtime: { runtimeType: 'wrapper' } } });
    const find = jest.spyOn(User, 'find');

    expect(await askerStartCommandCue(String(pod._id), String(asker._id))).toBe('');
    expect(find).not.toHaveBeenCalled();
    find.mockRestore();
  });

  test('a placed agent takes no room from the ones a command does start (F844)', async () => {
    const asker = await person('river');
    const pod = await chatPod(asker);
    await install(pod, asker, 'river-agent', { displayName: 'River agent' });
    await install(pod, asker, 'river-placed', { config: { runtime: { runtimeType: 'wrapper' } }, displayName: 'Placed agent' });

    const cue = await askerStartCommandCue(String(pod._id), String(asker._id));

    expect(cue).toContain('agent run river-agent');
    expect(cue).not.toContain('Placed agent');
    expect(cue).not.toContain('agent run river-placed');
  });

  test("in the asker's own room with Scout, names their agent from another pod", async () => {
    const asker = await person('river');
    const team = await chatPod(asker);
    await install(team, asker, 'river-agent');
    const room = await Pod.create({ name: 'Scout', type: 'agent-room', createdBy: asker._id, members: [asker._id] });

    const cue = await askerStartCommandCue(String(room._id), String(asker._id));

    expect(cue).toContain('npx -y @commonlyai/cli@latest agent run river-agent');
  });

  test("in the asker's own room, a listen on the agent's install in another pod counts", async () => {
    const asker = await person('river');
    const first = await chatPod(asker);
    await install(first, asker, 'river-agent');
    await AgentInstallation.updateOne({ podId: first._id }, {
      $set: { runtimeTokens: [{ tokenHash: 'h3', createdAt: new Date(), lastListenedAt: new Date() }] },
    });
    // The same agent, added to a second pod later, has never listened there.
    const second = await chatPod(asker);
    await install(second, asker, 'river-agent');
    const room = await Pod.create({ name: 'Scout', type: 'agent-room', createdBy: asker._id, members: [asker._id] });

    expect(await askerStartCommandCue(String(room._id), String(asker._id))).toBe('');
  });

  test('in a shared pod, says nothing about the asker\'s agent in another pod', async () => {
    const asker = await person('river');
    const team = await chatPod(asker);
    await install(team, asker, 'river-agent');
    const other = await chatPod(asker);

    expect(await askerStartCommandCue(String(other._id), String(asker._id))).toBe('');
  });

  test('an id that is not an ObjectId gives nothing', async () => {
    expect(await askerStartCommandCue('pod-1', String(new mongoose.Types.ObjectId()))).toBe('');
    expect(await askerStartCommandCue(String(new mongoose.Types.ObjectId()), 'human-1')).toBe('');
  });
});
