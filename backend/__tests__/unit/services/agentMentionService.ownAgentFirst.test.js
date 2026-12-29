/**
 * F842: a person's message that names nobody goes to one agent first.
 *
 * It used to wake every listening agent, and a hosted agent only read it later,
 * so a person who had added their own agent was answered by Scout. In order: who
 * they are already talking to (Scout included), then their own agent when it
 * can run now, then the pod's listeners as before. Whoever is picked gets the
 * whole message, the rest read it later, and two people's agents never both get it.
 */
jest.mock('../../../services/agentEventService', () => ({
  enqueue: jest.fn(),
  resolveEffectiveInstallation: jest.fn(),
}));
jest.mock('../../../models/AgentRegistry', () => ({
  AgentInstallation: { find: jest.fn(), findOne: jest.fn() },
}));
jest.mock('../../../models/AgentProfile', () => ({ find: jest.fn() }));
jest.mock('../../../models/Pod', () => ({ findById: jest.fn(), find: jest.fn() }));
jest.mock('../../../models/User', () => ({ find: jest.fn(), findById: jest.fn(), findOne: jest.fn() }));
jest.mock('../../../services/chatSummarizerService', () => ({
  constructor: { getLatestPodSummary: jest.fn() },
  summarizePodMessages: jest.fn(),
}));
jest.mock('../../../models/AgentEvent', () => ({ countDocuments: jest.fn() }));
jest.mock('../../../services/cloudRuntimeOwnership', () => ({ cloudRuntimeMayRun: jest.fn() }));
jest.mock('../../../services/welcomeWakeService', () => ({ maybeFireWelcomeWake: jest.fn() }));
jest.mock('../../../models/pg/Message', () => ({
  findById: jest.fn(async () => null),
  findPreviousTopLevel: jest.fn(async () => null),
  recentTopLevelBefore: jest.fn(async () => []),
  findLastMessagePerUserInPod: jest.fn(async () => []),
}));
jest.mock('../../../models/pg/ThreadUserState', () => ({
  followByParticipation: jest.fn().mockResolvedValue(true),
}));
jest.mock('../../../services/neverConnectedMentionService', () => ({
  noteNeverConnectedMention: jest.fn().mockResolvedValue(false),
  noteOfflineMention: jest.fn().mockResolvedValue(false),
  isNeverConnectedAgent: jest.fn().mockResolvedValue(false),
  agentReach: jest.fn(),
}));

const AgentMentionService = require('../../../services/agentMentionService');
const AgentEventService = require('../../../services/agentEventService');
const { AgentInstallation } = require('../../../models/AgentRegistry');
const AgentProfile = require('../../../models/AgentProfile');
const Pod = require('../../../models/Pod');
const User = require('../../../models/User');
const AgentEvent = require('../../../models/AgentEvent');
const PGMessage = require('../../../models/pg/Message');
const { agentReach } = require('../../../services/neverConnectedMentionService');
const { cloudRuntimeMayRun } = require('../../../services/cloudRuntimeOwnership');

const maya = { _id: 'maya', username: 'maya', isBot: false };
const omar = { _id: 'omar', username: 'omar', isBot: false };
const bot = (agentName, ownerUserId) => ({
  _id: `bot-${agentName}`, username: agentName, isBot: true, botMetadata: { agentName, instanceId: 'default', ownerUserId },
});
const hosted = (agentName, installedBy, hostedConfig = {}) => ({
  agentName,
  instanceId: 'default',
  displayName: agentName,
  status: 'active',
  installedBy,
  config: { runtime: { runtimeType: 'hosted' }, hosted: { engine: 'native', provisionedAt: new Date(), ...hostedConfig } },
});
const onComputer = (agentName, installedBy, wakeOnMessage = { enabled: true, humanOnly: true }) => ({
  agentName,
  instanceId: 'default',
  displayName: agentName,
  status: 'active',
  installedBy,
  config: { runtime: { runtimeType: 'local-cli', host: 'byo' }, wakeOnMessage },
});
const scoutInstall = {
  agentName: 'scout',
  instanceId: 'default',
  displayName: 'Scout',
  status: 'active',
  installedBy: 'maya',
  config: { runtime: { runtimeType: 'native' }, wakeOnMessage: { enabled: true, humanOnly: true } },
};

const chain = (value) => ({
  select: jest.fn().mockReturnThis(),
  sort: jest.fn().mockReturnThis(),
  limit: jest.fn().mockReturnThis(),
  lean: jest.fn().mockResolvedValue(value),
});

/** A pod with these installs and people; `reach` overrides one agent's state. */
const room = (installs, { people = [maya], reach = {} } = {}) => {
  const members = [...people, ...installs.map((i) => bot(i.agentName, i.installedBy))];
  AgentInstallation.find.mockImplementation((q) => chain(
    typeof q?.agentName === 'string' ? installs.filter((i) => i.agentName === q.agentName) : installs,
  ));
  AgentInstallation.findOne.mockImplementation((q) => chain(installs.find((i) => i.agentName === q?.agentName) || null));
  AgentProfile.find.mockReturnValue(chain([]));
  const pod = { _id: 'pod-1', type: 'chat', members: members.map((m) => m._id) };
  Pod.findById.mockReturnValue(chain(pod));
  Pod.find.mockReturnValue(chain([]));
  User.find.mockImplementation((q) => chain(q?.isBot ? members.filter((m) => m.isBot) : members));
  User.findById.mockImplementation((id) => chain(members.find((m) => m._id === String(id)) || null));
  User.findOne.mockImplementation((q) => chain(
    members.find((m) => m.botMetadata?.agentName === q?.['botMetadata.agentName']) || null,
  ));
  agentReach.mockImplementation(async ({ agentName }) => {
    const install = installs.find((i) => i.agentName === agentName);
    if (!install) return null;
    const state = reach[agentName] || (install.config.runtime.host === 'byo' ? 'listening' : 'reachable');
    return { agent: bot(agentName), state };
  });
};

/** Top-level messages before this one, oldest first, as [who, text]. */
const earlier = (...lines) => PGMessage.recentTopLevelBefore.mockResolvedValue(
  lines.map(([by, content], i) => ({
    id: i + 1, user_id: by, content, message_type: 'text',
  })).reverse(),
);

const say = (content = 'can you check my deck?', { sender = maya, ...message } = {}) => AgentMentionService.enqueueMentions({
  podId: 'pod-1',
  message: {
    _id: '900', content, createdAt: new Date(), ...message,
  },
  userId: sender._id,
  username: sender.username,
});

const sent = () => AgentEventService.enqueue.mock.calls.map(([event]) => event);
const to = (agentName) => sent().filter((event) => event.agentName === agentName);
/** Who got a turn; everyone else only reads it later. */
const heard = () => sent().filter((event) => event.deliveryMode !== 'digest').map((event) => event.agentName).sort();

beforeEach(() => {
  jest.clearAllMocks();
  delete process.env.UNNAMED_OWN_AGENT_FIRST;
  PGMessage.recentTopLevelBefore.mockResolvedValue([]);
  PGMessage.findPreviousTopLevel.mockResolvedValue(null);
  PGMessage.findLastMessagePerUserInPod.mockResolvedValue([]);
  AgentEvent.countDocuments.mockResolvedValue(0);
  AgentEventService.enqueue.mockResolvedValue({});
  AgentEventService.resolveEffectiveInstallation.mockResolvedValue(null);
  cloudRuntimeMayRun.mockResolvedValue(true);
});

describe('a message that names nobody goes to the sender\'s own agent (F842)', () => {
  it('gives a hosted agent a turn with the whole message, and Scout reads it later', async () => {
    room([scoutInstall, hosted('kit', 'maya')]);
    const long = `${'a long brief about the launch deck, line after line. '.repeat(20)}The last line matters.`;
    const result = await say(long);

    expect(heard()).toEqual(['kit']);
    const [event] = to('kit');
    // An ambient wake is acked without a turn on the hosted runtime.
    expect(event.type).toBe('chat.mention');
    expect(event.payload).toMatchObject({ unnamed: 'own', senderIsHuman: true });
    expect(event.payload.mentions).toBeUndefined();
    expect(event.payload.content).toContain('The last line matters.');
    expect(event.payload.content).toContain('you are this person\'s own agent in this pod');
    expect(to('scout')).toEqual([expect.objectContaining({ deliveryMode: 'digest' })]);
    // The client shows "nobody was notified" only when nobody heard it.
    expect(result.implicit).toContain('kit');
  });

  // A native agent runs on Commonly's model account, so its turn is refused
  // before it starts when its installer may no longer have one.
  it('passes over an agent whose account may not run it here', async () => {
    room([scoutInstall, { ...hosted('kit', 'maya'), config: { runtime: { runtimeType: 'native' } } }]);
    await say();
    expect(heard()).toContain('kit');

    AgentEventService.enqueue.mockClear();
    cloudRuntimeMayRun.mockImplementation(async (agentName) => agentName !== 'kit');
    await say();
    expect(heard()).toEqual(['scout']);
  });

  it('a hosted agent is metered per owner instead, and is not asked about', async () => {
    room([scoutInstall, hosted('kit', 'maya')]);
    cloudRuntimeMayRun.mockResolvedValue(false);
    await say();
    expect(heard()).toEqual(['kit']);
  });

  it('gives an agent on its owner\'s computer an ordinary wake', async () => {
    room([scoutInstall, onComputer('rex', 'maya')]);
    await say();
    expect(heard()).toEqual(['rex']);
    expect(to('rex')[0]).toMatchObject({ type: 'message.posted', payload: { unnamed: 'own' } });
    expect(to('rex')[0].payload.content).toContain('you hear it first');
    expect(to('rex')[0].payload.content).not.toContain('you wake on EVERY message');
  });

  it.each([
    ['is offline', () => room([scoutInstall, onComputer('rex', 'maya')], { reach: { rex: 'gone-dark' } })],
    ['never connected', () => room([scoutInstall, onComputer('rex', 'maya')], { reach: { rex: 'never-connected' } })],
    ['was stopped', () => room([scoutInstall, hosted('kit', 'maya', { provisionedAt: null, deprovisionedAt: new Date() })])],
    ['had its message wake turned off', () => room([scoutInstall, onComputer('rex', 'maya', { enabled: false })])],
    ['belongs to someone else', () => room([scoutInstall, hosted('kit', 'omar')], { people: [maya, omar] })],
  ])('leaves it to Scout when that agent %s', async (_why, setUp) => {
    setUp();
    await say();
    expect(heard()).toContain('scout');
    expect(sent().some((event) => event.payload.unnamed)).toBe(false);
    expect(to('kit').every((event) => event.deliveryMode === 'digest')).toBe(true);
  });

  it('never wakes two people\'s agents for one message', async () => {
    room([scoutInstall, hosted('kit', 'maya'), onComputer('rex', 'omar')], { people: [maya, omar] });
    await say();
    expect(heard()).toEqual(['kit']);
    AgentEventService.enqueue.mockClear();
    await say('and mine?', { sender: omar });
    expect(heard()).toEqual(['rex']);
  });

  it('picks the one that spoke here last when a person has several', async () => {
    room([scoutInstall, hosted('kit', 'maya'), hosted('fig', 'maya')]);
    PGMessage.findLastMessagePerUserInPod.mockResolvedValue([
      { userId: 'bot-kit', createdAt: new Date('2026-12-01') }, { userId: 'bot-fig', createdAt: new Date('2026-12-02') },
    ]);
    await say();
    expect(heard()).toEqual(['fig']);
  });

  it('offers the way out only where the message could be for someone else', async () => {
    room([scoutInstall, hosted('kit', 'maya')]);
    await say();
    expect(to('kit')[0].payload.content).not.toContain('If it is plainly meant for someone else');
    AgentEventService.enqueue.mockClear();
    room([scoutInstall, hosted('kit', 'maya')], { people: [maya, omar] });
    await say();
    expect(to('kit')[0].payload.content).toContain('If it is plainly meant for someone else');
  });
});

describe('a conversation comes before the sender\'s own agent (F842)', () => {
  beforeEach(() => room([scoutInstall, hosted('kit', 'maya')], { people: [maya, omar] }));

  it('keeps a follow-up to Scout with Scout, in the frame Scout knows', async () => {
    earlier(['maya', 'how do I add a second agent?'], ['bot-scout', 'Open the pod menu and pick Add agent.']);
    await say('and then?');
    expect(heard()).toEqual(['scout']);
    expect(to('scout')[0]).toMatchObject({ type: 'message.posted', payload: { unnamed: 'talking-to' } });
    expect(to('scout')[0].payload.content).toContain('you wake on EVERY message');
  });

  it('reads a run of the sender\'s own messages as one ask', async () => {
    earlier(['omar', 'lunch?'], ['maya', '@scout how do I invite someone?']);
    await say('by email, I mean');
    expect(heard()).toEqual(['scout']);
  });

  it('follows an agent that named them', async () => {
    earlier(['omar', 'morning'], ['bot-scout', '@maya your export is ready.']);
    await say('great, send it over');
    expect(heard()).toEqual(['scout']);
  });

  it('does not follow an agent that was answering somebody else', async () => {
    earlier(['omar', 'where is billing?'], ['bot-scout', 'Under Settings.']);
    await say();
    expect(heard()).toEqual(['kit']);
  });

  it.each([
    ['a person who answered them', [['maya', 'who has the logo files?'], ['omar', 'I do']]],
    ['a person who named them', [['omar', '@maya can you send the logo?']]],
    ['two agents at once', [['maya', '@scout and @kit, compare your notes']]],
  ])('does not send their own agent into a conversation with %s', async (_who, lines) => {
    earlier(...lines);
    await say('thanks, one second');
    expect(sent().some((event) => event.payload.unnamed)).toBe(false);
  });

  it('does not take a person talking to nobody in particular for a conversation', async () => {
    earlier(['omar', 'back in ten']);
    await say();
    expect(heard()).toEqual(['kit']);
  });

  it('does not start somebody else\'s computer over an unnamed message', async () => {
    room([scoutInstall, hosted('kit', 'maya'), onComputer('rex', 'omar')], { people: [maya, omar] });
    earlier(['maya', '@rex is the build green?'], ['bot-rex', 'Yes, all green.']);
    await say('nice');
    expect(sent().some((event) => event.payload.unnamed)).toBe(false);
  });

  it('ignores system lines', async () => {
    PGMessage.recentTopLevelBefore.mockResolvedValue([
      { id: 3, user_id: 'omar', content: 'omar joined', message_type: 'system' },
      { id: 2, user_id: 'bot-scout', content: 'Under Settings.', message_type: 'text' },
      { id: 1, user_id: 'maya', content: 'where is billing?', message_type: 'text' },
    ]);
    await say('found it, and invoices?');
    expect(heard()).toEqual(['scout']);
  });
});

describe('every other message is heard as before (F842)', () => {
  beforeEach(() => room([scoutInstall, hosted('kit', 'maya')], { people: [maya, omar] }));

  it.each([
    ['it is in a thread', {}, { threadRootId: 12 }],
    ['the switch is off', { UNNAMED_OWN_AGENT_FIRST: '0' }, {}],
  ])('when %s', async (_when, env, message) => {
    Object.assign(process.env, env);
    await say(undefined, message);
    expect(sent().some((event) => event.payload.unnamed)).toBe(false);
    expect(to('kit').every((event) => event.deliveryMode === 'digest')).toBe(true);
  });

  it('when it names somebody who isn\'t here', async () => {
    await say('ask @lena about it');
    expect(sent().some((event) => event.payload.unnamed)).toBe(false);
  });

  it('when an agent wrote it', async () => {
    await say('build is green', { sender: bot('kit', 'maya') });
    expect(sent().some((event) => event.payload.unnamed)).toBe(false);
  });

  it('when a lookup fails', async () => {
    PGMessage.recentTopLevelBefore.mockRejectedValue(new Error('no database'));
    await say();
    expect(heard()).toEqual(['scout']);
  });
});
