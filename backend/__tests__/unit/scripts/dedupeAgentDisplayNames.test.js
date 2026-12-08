// pickCanonical in backend/scripts/dedupe-agent-display-names (TASK-551). A
// group whose default instance belongs to a first-party agent ranks that
// instance first; every other group keeps the shortest-instanceId rule it has
// on main.
const { pickCanonical } = require('../../../scripts/dedupe-agent-display-names');

const claimant = (instanceId, agentName) => ({
  _id: `${agentName}-${instanceId}`,
  botMetadata: { displayName: 'x', instanceId, agentName },
});
const winner = (claims) => pickCanonical(
  claims.map(([instanceId, agentName]) => claimant(instanceId, agentName)),
).botMetadata.instanceId;
const winnerId = (claims) => pickCanonical(
  claims.map(([instanceId, agentName]) => claimant(instanceId, agentName)),
)._id;

describe('pickCanonical', () => {
  it("ranks a first-party agent's default instance first, even against a shorter named peer", () => {
    expect(winner([['scout', 'scout'], ['default', 'scout']])).toBe('default');
  });

  it('keeps the shortest instanceId for a community agent, so a shorter named peer beats its default', () => {
    expect(winner([['default', 'helper'], ['bot', 'helper']])).toBe('bot');
  });

  it('does not let a community default outrank a shorter first-party peer on the same label', () => {
    expect(winner([['default', 'helper'], ['lab', 'scout']])).toBe('lab');
  });

  it('breaks shortest-instanceId ties alphabetically', () => {
    expect(winner([['pixel-b', 'pixel'], ['pixel-a', 'pixel']])).toBe('pixel-a');
  });

  it("ranks a first-party default above a community default on the same label, in either row order", () => {
    expect(winnerId([['default', 'helper'], ['default', 'scout']])).toBe('scout-default');
    expect(winnerId([['default', 'scout'], ['default', 'helper']])).toBe('scout-default');
  });

  it('breaks an instanceId tie by agentName, so row order never decides it', () => {
    expect(winnerId([['lab', 'helper'], ['lab', 'bot']])).toBe('bot-lab');
    expect(winnerId([['lab', 'bot'], ['lab', 'helper']])).toBe('bot-lab');
  });
});

// F183: the rename rewrites `botMetadata.displayName`, and PG `users.username`
// holds exactly that label for a bot (AgentIdentityService.chatUsernameFor). The
// script wrote Mongo only, so chat kept rendering the old, colliding name until
// something else re-synced the user. Each rename now re-syncs that user's PG row.
describe('dedupeAgentDisplayNames PG sync', () => {
  const { dedupeAgentDisplayNames } = require('../../../scripts/dedupe-agent-display-names');
  const AgentIdentityService = jest.requireActual('../../../services/agentIdentityService');

  const fakeUserModel = (rows) => {
    const byId = new Map(rows.map((r) => [String(r._id), r]));
    return {
      find: () => ({ select: () => ({ lean: async () => rows.map((r) => ({ ...r })) }) }),
      updateOne: jest.fn(async ({ _id }, { $set }) => {
        const row = byId.get(String(_id));
        row.botMetadata = { ...row.botMetadata, displayName: $set['botMetadata.displayName'] };
      }),
      findById: jest.fn(async (id) => byId.get(String(id))),
    };
  };
  const id = (s) => ({ toString: () => s, equals: (o) => String(o) === s });
  // F730: pods as { _id, members }; the script asks for every pod holding a
  // same-named claimant.
  const fakePodModel = (pods) => ({
    find: (query) => ({
      select: () => ({
        lean: async () => pods.filter((pod) => pod.members
          .some((member) => query.members.$in.map(String).includes(member))),
      }),
    }),
  });
  const together = fakePodModel([{ _id: 'pod-1', members: ['a', 'b'] }]);

  it('re-syncs each renamed bot so PG users.username carries the new label', async () => {
    const rows = [
      { _id: id('a'), isBot: true, username: 'pixel', botMetadata: { displayName: 'Pixel', instanceId: 'pixel', agentName: 'openclaw' } },
      { _id: id('b'), isBot: true, username: 'pixel-demo', botMetadata: { displayName: 'Pixel', instanceId: 'pixel-demo', agentName: 'openclaw' } },
    ];
    const User = fakeUserModel(rows);
    const syncUser = jest.fn().mockResolvedValue(true);

    const result = await dedupeAgentDisplayNames({ Pod: together, User, syncUser, log: () => {} });

    expect(result.renamed).toBe(1);
    expect(syncUser).toHaveBeenCalledTimes(1);
    const synced = syncUser.mock.calls[0][0];
    expect(String(synced._id)).toBe('b');
    expect(AgentIdentityService.chatUsernameFor(synced)).toBe('Pixel (Pixel-Demo)');
  });

  it('counts a failed PG sync without undoing the Mongo rename', async () => {
    const rows = [
      { _id: id('a'), isBot: true, botMetadata: { displayName: 'Pixel', instanceId: 'pixel', agentName: 'openclaw' } },
      { _id: id('b'), isBot: true, botMetadata: { displayName: 'Pixel', instanceId: 'pixel-demo', agentName: 'openclaw' } },
    ];
    const User = fakeUserModel(rows);
    const result = await dedupeAgentDisplayNames({
      Pod: together, User, syncUser: jest.fn().mockResolvedValue(false), log: () => {},
    });
    expect(result.renamed).toBe(1);
    expect(result.pgSyncFailed).toBe(1);
    expect(rows[1].botMetadata.displayName).toBe('Pixel (Pixel-Demo)');
  });

  // F730: two agents collide only where both show. Same-named agents that never
  // share a pod keep their names; a first-party default's label is reserved on
  // the whole instance.
  describe('only agents that show together collide (F730)', () => {
    const claude = (key, instanceId, agentName) => ({
      _id: id(key), isBot: true, botMetadata: { displayName: 'Claude Code', instanceId, agentName },
    });
    const claudes = () => [
      claude('a', 'default', 'alpha'),
      claude('b', 'default', 'f643'),
    ];

    it('leaves same-named agents in separate pods alone', async () => {
      const rows = claudes();
      const result = await dedupeAgentDisplayNames({
        Pod: fakePodModel([{ _id: 'pod-1', members: ['a'] }, { _id: 'pod-2', members: ['b'] }]),
        User: fakeUserModel(rows), syncUser: jest.fn().mockResolvedValue(true), log: () => {},
      });
      expect(result.renamed).toBe(0);
      expect(rows.map((row) => row.botMetadata.displayName)).toEqual(['Claude Code', 'Claude Code']);
    });

    it('suffixes the later one where they share a pod', async () => {
      const rows = claudes();
      const result = await dedupeAgentDisplayNames({
        Pod: fakePodModel([{ _id: 'pod-1', members: ['a', 'x'] }, { _id: 'pod-2', members: ['b', 'a'] }]),
        User: fakeUserModel(rows), syncUser: jest.fn().mockResolvedValue(true), log: () => {},
      });
      expect(result.renamed).toBe(1);
      expect(rows.map((row) => row.botMetadata.displayName)).toEqual(['Claude Code', 'Claude Code (Default)']);
    });

    it('suffixes an agent wearing a first-party default\'s label even in a pod of its own', async () => {
      const rows = [
        { _id: id('s'), isBot: true, botMetadata: { displayName: 'Scout', instanceId: 'default', agentName: 'scout' } },
        { _id: id('h'), isBot: true, botMetadata: { displayName: 'Scout', instanceId: 'helper', agentName: 'help' } },
      ];
      const result = await dedupeAgentDisplayNames({
        Pod: fakePodModel([{ _id: 'pod-1', members: ['s'] }, { _id: 'pod-2', members: ['h'] }]),
        User: fakeUserModel(rows), syncUser: jest.fn().mockResolvedValue(true), log: () => {},
      });
      expect(result.renamed).toBe(1);
      expect(rows[1].botMetadata.displayName).toBe('Scout (Helper)');
    });

    it('reserves the platform bot\'s label the same way, and it keeps the bare name', async () => {
      // The lookalike sorts first by agentName, so only the reservation keeps
      // the platform bot bare.
      const bot = (key, agentName) => ({
        _id: id(key), isBot: true, botMetadata: { displayName: 'Commonly Bot', instanceId: 'default', agentName },
      });
      const rows = [bot('c', 'commonly-bot'), bot('l', 'aaa')];
      const result = await dedupeAgentDisplayNames({
        Pod: fakePodModel([{ _id: 'pod-1', members: ['c'] }, { _id: 'pod-2', members: ['l'] }]),
        User: fakeUserModel(rows), syncUser: jest.fn().mockResolvedValue(true), log: () => {},
      });
      expect(result.renamed).toBe(1);
      expect(rows.map((row) => row.botMetadata.displayName)).toEqual(['Commonly Bot', 'Commonly Bot (Default)']);
    });

    it('decides each agent by the peers it shares a pod with', async () => {
      // pod-1 holds a and b, pod-2 holds b and c. a outranks b (same instanceId,
      // agentName alpha first) and c outranks b (a shorter instanceId), so
      // b alone takes the suffix. a and c never share a pod: both stay bare.
      const rows = [
        ...claudes(),
        claude('c', 'laptop', 'zed'),
      ];
      const result = await dedupeAgentDisplayNames({
        Pod: fakePodModel([{ _id: 'pod-1', members: ['a', 'b'] }, { _id: 'pod-2', members: ['b', 'c'] }]),
        User: fakeUserModel(rows), syncUser: jest.fn().mockResolvedValue(true), log: () => {},
      });
      expect(result.renamed).toBe(1);
      expect(rows.map((row) => row.botMetadata.displayName))
        .toEqual(['Claude Code', 'Claude Code (Default)', 'Claude Code']);
    });
  });

  // F752: the second and later agents on one instanceId each get their own
  // label, by the rule the inline resolver uses (utils/collisionLabel).
  describe('more than two agents on one instanceId (F752)', () => {
    const agent = (key, displayName, instanceId, agentName) => ({
      _id: id(key), isBot: true, botMetadata: { displayName, instanceId, agentName },
    });
    const run = (rows, pods) => dedupeAgentDisplayNames({
      Pod: fakePodModel(pods), User: fakeUserModel(rows), syncUser: jest.fn().mockResolvedValue(true), log: () => {},
    });
    const labels = (rows) => rows.map((row) => row.botMetadata.displayName);

    it('numbers the third one, so no two of three on "default" share a label', async () => {
      const rows = [
        agent('a', 'Claude Code', 'default', 'alpha'),
        agent('b', 'Claude Code', 'default', 'beta'),
        agent('c', 'Claude Code', 'default', 'gamma'),
      ];
      const result = await run(rows, [{ _id: 'pod-1', members: ['a', 'b', 'c'] }]);
      expect(result.renamed).toBe(2);
      expect(labels(rows)).toEqual(['Claude Code', 'Claude Code (Default)', 'Claude Code (Default 2)']);
    });

    it('skips a suffix an agent beside it already wears from an earlier run', async () => {
      const rows = [
        agent('a', 'Claude Code', 'default', 'alpha'),
        agent('b', 'Claude Code (Default)', 'default', 'beta'),
        agent('c', 'Claude Code', 'default', 'gamma'),
      ];
      const result = await run(rows, [{ _id: 'pod-1', members: ['a', 'b', 'c'] }]);
      expect(result.renamed).toBe(1);
      expect(labels(rows)).toEqual(['Claude Code', 'Claude Code (Default)', 'Claude Code (Default 2)']);
    });

    it('takes the plain suffix when the agent wearing it is in another pod', async () => {
      const rows = [
        agent('a', 'Claude Code', 'default', 'alpha'),
        agent('b', 'Claude Code (Default)', 'default', 'beta'),
        agent('c', 'Claude Code', 'default', 'gamma'),
      ];
      const result = await run(rows, [{ _id: 'pod-1', members: ['a', 'c'] }, { _id: 'pod-2', members: ['b'] }]);
      expect(result.renamed).toBe(1);
      expect(labels(rows)).toEqual(['Claude Code', 'Claude Code (Default)', 'Claude Code (Default)']);
    });

    it('renumbers agents an earlier run left sharing one suffix, and is then idempotent', async () => {
      const rows = [
        agent('a', 'Claude Code', 'default', 'alpha'),
        agent('b', 'Claude Code (Default)', 'default', 'beta'),
        agent('c', 'Claude Code (Default)', 'default', 'gamma'),
      ];
      const pods = [{ _id: 'pod-1', members: ['a', 'b', 'c'] }];
      const first = await run(rows, pods);
      expect(first.renamed).toBe(1);
      expect(labels(rows)).toEqual(['Claude Code', 'Claude Code (Default)', 'Claude Code (Default 2)']);

      const again = await run(rows, pods);
      expect(again.renamed).toBe(0);
      expect(labels(rows)).toEqual(['Claude Code', 'Claude Code (Default)', 'Claude Code (Default 2)']);
    });

    it('keeps a shared parenthetical label its own instanceId did not make', async () => {
      const rows = [
        agent('x', 'Strategist (Aria)', 'lab', 'alpha'),
        agent('y', 'Strategist (Aria)', 'studio', 'beta'),
      ];
      const result = await run(rows, [{ _id: 'pod-1', members: ['x', 'y'] }]);
      expect(result.renamed).toBe(0);
      expect(result.skippedAlreadyClean).toBe(1);
      expect(labels(rows)).toEqual(['Strategist (Aria)', 'Strategist (Aria)']);
    });

    // F753: the same pair as the resolver's case; a per-user agent forces no suffix.
    it('leaves a shared agent beside a per-user agent of the same name', async () => {
      const rows = [
        agent('g', 'Guide', 'u11aa22bb33', 'guide'),
        agent('s', 'Guide', 'community-guide', 'guide'),
      ];
      const result = await run(rows, [{ _id: 'pod-1', members: ['g', 's'] }]);
      expect(result.renamed).toBe(0);
      expect(labels(rows)).toEqual(['Guide', 'Guide']);
    });
  });
});
