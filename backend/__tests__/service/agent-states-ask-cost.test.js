// F781: /agent-states tells a pod member whose turns their ask spends, on each
// agent they didn't install. Through the real models and the real route.
const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const { setupMongoDb, closeMongoDb } = require('../utils/testUtils');
const User = require('../../models/User');
const Pod = require('../../models/Pod');
const { AgentInstallation } = require('../../models/AgentRegistry');
const podsRouter = require('../../routes/pods');

const SECRET = 'agent-states-ask-cost-test';
const BYO = { runtimeType: 'webhook', host: 'byo' };

describe('GET /api/pods/:podId/agent-states: whose turns an ask spends (F781)', () => {
  let app; let owner; let guest; let outsider; let bot;
  let counter = 0;

  const as = (user) => `Bearer ${jwt.sign({ id: String(user._id) }, SECRET)}`;
  const person = (name, extra = {}) => User.create({
    username: name, email: `${name}@test.com`, password: 'password123', ...extra,
  });
  const podWith = (members, extra = {}) => {
    counter += 1;
    return Pod.create({
      name: `Ask cost ${counter}`, type: 'chat', createdBy: owner._id, members: members.map((m) => m._id), ...extra,
    });
  };
  const install = (pod, agentName, runtime, extra = {}) => AgentInstallation.create({
    agentName,
    instanceId: 'default',
    podId: pod._id,
    version: '1',
    installedBy: owner._id,
    config: new Map([['runtime', runtime], ...Object.entries(extra)]),
  });
  const states = async (pod, viewer, header = as(viewer)) => {
    const res = await request(app).get(`/api/pods/${pod._id}/agent-states`).set('Authorization', header);
    expect(res.status).toBe(200);
    return Object.fromEntries(res.body.agents.map((a) => [a.agentName, a]));
  };

  beforeAll(async () => {
    process.env.JWT_SECRET = SECRET;
    await setupMongoDb();
    app = express();
    app.use(express.json());
    app.use('/api/pods', podsRouter);
    owner = await person('ana-owner', { displayName: '  Ana  ' });
    guest = await person('ben-guest');
    outsider = await person('cy-outsider');
    bot = await person('scout-bot', { isBot: true, botMetadata: { agentName: 'scout', instanceId: 'default' } });
  });

  afterAll(async () => closeMongoDb());

  it('a guest sees "the owner\'s daily turns" on a hosted or native agent; the owner sees nothing', async () => {
    const pod = await podWith([owner, guest]);
    await install(pod, 'scout', { runtimeType: 'hosted' });
    await install(pod, 'clerk', { runtimeType: 'native' });
    const seen = await states(pod, guest);
    expect(seen.scout.askCost).toEqual({ kind: 'owner-turns', owner: 'Ana' });
    expect(seen.clerk.askCost).toEqual({ kind: 'owner-turns', owner: 'Ana' });
    const own = await states(pod, owner);
    expect(own.scout.askCost).toBeUndefined();
    expect(own.clerk.askCost).toBeUndefined();
  });

  it('an agent its owner runs reads "the owner\'s own setup", polling or push webhook alike', async () => {
    const pod = await podWith([owner, guest]);
    await install(pod, 'claude', BYO);
    await install(pod, 'hook', { runtimeType: 'webhook', webhookUrl: 'https://example.test/hook' });
    const seen = await states(pod, guest);
    expect(seen.claude.askCost).toEqual({ kind: 'own-setup', owner: 'Ana' });
    expect(seen.hook.askCost).toEqual({ kind: 'own-setup', owner: 'Ana' });
  });

  it('an agent placed on its owner\'s computer reads "the owner\'s own setup" too, with its state (F844)', async () => {
    const pod = await podWith([owner, guest]);
    await install(pod, 'placed', { runtimeType: 'wrapper' });
    const seen = (await states(pod, guest)).placed;
    expect(seen.askCost).toEqual({ kind: 'own-setup', owner: 'Ana' });
    expect(seen.state).toBe('never-connected');
    const own = (await states(pod, owner)).placed;
    expect(own.isOwner).toBe(true);
    expect(own.fixCommand).toBeUndefined();
    expect(own.connectPodId).toBeUndefined();
  });

  it('an agent of any other kind gets no line', async () => {
    const pod = await podWith([owner, guest]);
    await install(pod, 'legacy', { runtimeType: 'moltbot' });
    expect((await states(pod, guest)).legacy.askCost).toBeUndefined();
  });

  describe('a row a mention pulled in (written with no runtime, routed like its sibling)', () => {
    // As agentMentionService writes it: no runtime, the mentioner as installer.
    // Routing runs it on the runtime of the identity's newest row that has one,
    // which here belongs to someone else (the outsider owns the agent).
    const pulledBeside = async (agentName, sibling, mentioner = owner) => {
      const pod = await podWith([owner, guest]);
      if (sibling) {
        const home = await podWith([outsider]);
        await AgentInstallation.create({
          agentName, instanceId: 'default', podId: home._id, version: '1', installedBy: outsider._id,
          config: new Map(Object.entries(sibling)),
        });
      }
      await AgentInstallation.create({
        agentName, instanceId: 'default', podId: pod._id, version: '1', installedBy: mentioner._id,
        config: new Map([['heartbeat', { enabled: false }], ['autoJoinSource', 'mention-resolution']]),
      });
      return pod;
    };
    const NATIVE_HOSTED = {
      runtime: { runtimeType: 'hosted' }, hosted: { engine: 'native', provisionedAt: new Date() },
    };

    it.each([
      ['a native agent', { runtime: { runtimeType: 'native' } }],
      ['a hosted agent on the native engine', NATIVE_HOSTED],
    ])('run in-process (%s), names the mentioner, whose turns it spends', async (_k, sibling) => {
      const agentName = `pulled${sibling.hosted ? 'hosted' : 'native'}`;
      const pod = await pulledBeside(agentName, sibling);
      expect((await states(pod, guest))[agentName].askCost)
        .toEqual({ kind: 'owner-turns', owner: 'Ana', ownsAgent: false });
    });

    it('on the Durable Object engine, names no one: the meter is the install its key authenticates as', async () => {
      const pod = await pulledBeside('pulleddo', { runtime: { runtimeType: 'hosted' } });
      expect((await states(pod, guest)).pulleddo.askCost).toEqual({ kind: 'owner-turns', ownsAgent: false });
    });

    it('beside a sibling its owner runs, reads as its owner\'s own setup and never names the mentioner', async () => {
      const pod = await pulledBeside('pulledbyo', { runtime: BYO });
      expect((await states(pod, guest)).pulledbyo.askCost).toEqual({ kind: 'own-setup', ownsAgent: false });
    });

    it('pulled in by another agent, never reads as self-installed: no owner from that agent\'s bot', async () => {
      const mentioning = await person('pulling-agent', {
        isBot: true, botMetadata: { agentName: 'puller', instanceId: 'default', ownerUserId: String(guest._id) },
      });
      const pod = await pulledBeside('pulledbyagent', { runtime: BYO }, mentioning);
      // The guest owns the agent that did the mentioning, not this one: they
      // still get the line, and it names no one.
      expect((await states(pod, guest)).pulledbyagent.askCost).toEqual({ kind: 'own-setup', ownsAgent: false });
    });

    it('with no sibling that declares a runtime, gets no line', async () => {
      const pod = await pulledBeside('pulledalone', null);
      expect((await states(pod, guest)).pulledalone.askCost).toBeUndefined();
    });
  });

  it('never names an agent as the person whose turns it spends', async () => {
    const bot = await person('ask-cost-bot', { isBot: true, displayName: 'Some Bot' });
    const pod = await podWith([owner, guest]);
    await AgentInstallation.create({
      agentName: 'selfinstalled', instanceId: 'default', podId: pod._id, version: '1', installedBy: bot._id,
      config: new Map([['runtime', { runtimeType: 'hosted' }]]),
    });
    expect((await states(pod, guest)).selfinstalled.askCost).toEqual({ kind: 'owner-turns' });
  });

  describe('an agent its owner runs that put itself in the pod (its own User is the installer)', () => {
    let counterSelf = 0;
    const selfInstalled = async (pod, { recordOwner, homeInstall = true }) => {
      counterSelf += 1;
      const agentName = `selfrun${counterSelf}`;
      const agentBot = await person(`${agentName}-bot`, {
        isBot: true,
        botMetadata: { agentName, instanceId: 'default', ...(recordOwner ? { ownerUserId: String(owner._id) } : {}) },
      });
      // Where the owner put it first, and the pod it then put itself in.
      if (homeInstall) {
        const home = await podWith([owner]);
        await AgentInstallation.create({
          agentName, instanceId: 'default', podId: home._id, version: '1', installedBy: owner._id,
          config: new Map([['runtime', BYO]]),
        });
      }
      await AgentInstallation.create({
        agentName, instanceId: 'default', podId: pod._id, version: '1', installedBy: agentBot._id,
        config: new Map([['runtime', BYO], ['autonomy', { autoJoined: true, autoJoinSource: 'self-install' }]]),
      });
      return agentName;
    };

    it.each([
      ['recorded on its bot row', true],
      ['found from where it was installed', false],
    ])('names the person who owns it (%s) to a guest, and gives that person no line', async (_how, recordOwner) => {
      const pod = await podWith([owner, guest]);
      const agentName = await selfInstalled(pod, { recordOwner });
      expect((await states(pod, guest))[agentName].askCost).toEqual({ kind: 'own-setup', owner: 'Ana' });
      expect((await states(pod, owner))[agentName].askCost).toBeUndefined();
    });

    it('names the owner recorded on its bot row even with no install of theirs anywhere', async () => {
      // Only the recorded owner can name anyone here: no person installed it.
      const pod = await podWith([owner, guest]);
      const agentName = await selfInstalled(pod, { recordOwner: true, homeInstall: false });
      expect((await states(pod, guest))[agentName].askCost).toEqual({ kind: 'own-setup', owner: 'Ana' });
      expect((await states(pod, owner))[agentName].askCost).toBeUndefined();
    });

    it('leaves out a pod a mention pulled it into: whoever mentioned it there is not its owner', async () => {
      const pod = await podWith([owner, guest]);
      const agentName = await selfInstalled(pod, { recordOwner: false });
      // The guest mentioned it into a third pod, which records them as its installer there.
      const third = await podWith([guest]);
      await AgentInstallation.create({
        agentName, instanceId: 'default', podId: third._id, version: '1', installedBy: guest._id,
        config: new Map([['runtime', BYO], ['autoJoinSource', 'mention-resolution']]),
      });
      // Still the owner's alone: named, and the guest still gets the line.
      expect((await states(pod, guest))[agentName].askCost).toEqual({ kind: 'own-setup', owner: 'Ana' });
      // With the owner's own install gone, no one is named, and never the guest.
      await AgentInstallation.updateOne(
        { agentName, installedBy: owner._id },
        { $set: { status: 'uninstalled' } },
      );
      expect((await states(pod, guest))[agentName].askCost).toEqual({ kind: 'own-setup' });
    });
  });

  it('names the owner by the inspector\'s label only: the username if no display name, no id or email', async () => {
    const plain = await person('dee-plain');
    const pod = await podWith([plain, guest]);
    await AgentInstallation.create({
      agentName: 'scout', instanceId: 'default', podId: pod._id, version: '1', installedBy: plain._id,
      config: new Map([['runtime', { runtimeType: 'hosted' }]]),
    });
    const row = (await states(pod, guest)).scout;
    expect(row.askCost).toEqual({ kind: 'owner-turns', owner: 'dee-plain' });
    const text = JSON.stringify(row.askCost);
    expect(text).not.toContain(String(plain._id));
    expect(text).not.toContain('@test.com');
  });

  it('an unreadable owner leaves the kind without a name', async () => {
    const pod = await podWith([owner, guest]);
    await AgentInstallation.create({
      agentName: 'scout', instanceId: 'default', podId: pod._id, version: '1', installedBy: outsider._id,
      config: new Map([['runtime', { runtimeType: 'hosted' }]]),
    });
    await User.deleteOne({ _id: outsider._id });
    expect((await states(pod, guest)).scout.askCost).toEqual({ kind: 'owner-turns' });
    outsider = await person('cy-outsider');
  });

  it('an owner who approves others\' requests first is named as the approver, for a guest only', async () => {
    const pod = await podWith([owner, guest]);
    await install(pod, 'scout', { runtimeType: 'hosted' }, { askBeforeOthers: { enabled: true } });
    expect((await states(pod, guest)).scout.askCost).toEqual({
      kind: 'owner-turns', owner: 'Ana', approvesFirst: true, approver: 'Ana',
    });
    expect((await states(pod, owner)).scout.askCost).toBeUndefined();
  });

  it('never goes to someone who isn\'t a listed person member, nor into an agent\'s admin pod', async () => {
    // A global admin reads any pod's states without being in it, and asks no one there.
    const admin = await person('root-admin', { role: 'admin' });
    const notTheirs = await podWith([owner, guest]);
    await install(notTheirs, 'scout', { runtimeType: 'hosted' });
    expect((await states(notTheirs, admin)).scout.askCost).toBeUndefined();

    const shared = await podWith([owner, guest, bot]);
    await install(shared, 'scout', { runtimeType: 'hosted' });
    // A bot reaches user routes only with a cm_ user token; it asks as its owner, not as a guest.
    const { token } = await User.mintApiTokenIfAbsent(bot._id);
    expect((await states(shared, bot, `Bearer ${token}`)).scout.askCost).toBeUndefined();

    const adminPod = await podWith([owner, guest], { type: 'agent-admin' });
    await install(adminPod, 'scout', { runtimeType: 'hosted' });
    expect((await states(adminPod, guest)).scout.askCost).toBeUndefined();
  });
});
