// Tests for the inline displayName collision resolver in
// getOrCreateAgentUser. This is the sticky-dedup path (counterpart to the
// one-shot offline dedup script backend/scripts/dedupe-agent-display-names.ts) —
// every fresh install / reprovision now disambiguates inline, so a future
// reprovision-all run cannot reintroduce a "Pixel" / "Pixel" collision.
//
// We exercise the resolver via getOrCreateAgentUser (the public entry
// point) because the helper is module-internal; this also doubles as a
// regression test for the entire write path.

// F730: a label collides only with a same-named agent the new one shows
// beside, so the resolver reads which pods share a member. `mockPods` holds
// { _id, members }, and the mock answers the resolver's one query shape:
// the agent's own pods (by id, or by membership) that hold any listed peer.
let mockPods = [];
jest.mock('../../../models/Pod', () => ({
  find: (query) => ({
    select: () => ({
      lean: async () => mockPods.filter((pod) => {
        const members = (pod.members || []).map(String);
        const own = (clause) => (clause._id
          ? clause._id.$in.map(String).includes(String(pod._id))
          : members.includes(String(clause.members)));
        const isOwn = query.$or ? query.$or.some(own) : own({ _id: query._id });
        return isOwn && query.members.$in.map(String).some((id) => members.includes(id));
      }),
    }),
  }),
}));

// Mongo User mock — minimal save() + find() shape sufficient for the
// three branches in getOrCreateAgentUser. Each test seeds state into
// `mockPeers` (other bot Users with potential displayName collisions) and
// `mockExisting` (the user the caller is trying to get-or-create).
//
// All mutable state is prefixed with `mock` so the jest.mock() factory can
// reference it — Jest's hoisting-safety allow-list only permits names
// starting with `mock`.
let mockPeers = [];
let mockExisting = null;
const mockSaved = [];
// F659: a rename writes only the label, fenced on the owner it read.
const mockUserUpdates = [];
let mockUpdateMatches = true;

jest.mock('../../../models/User', () => {
  function User(doc) {
    Object.assign(this, doc);
  }
  User.prototype.save = async function save() {
    mockSaved.push(JSON.parse(JSON.stringify(this)));
    return this;
  };
  // `apiTokenHash` is select:false on the schema, so production code loads the
  // agent user with `.select('+apiTokenHash')`. The mock therefore has to be a
  // thenable query builder, not a bare promise.
  const findOneResult = (query) => {
    if (mockExisting && query.username === mockExisting.username
      && (query.isBot === undefined || query.isBot === mockExisting.isBot)
      && (query['botMetadata.agentName'] === undefined
        || query['botMetadata.agentName'] === mockExisting.botMetadata?.agentName)
      && (query['botMetadata.instanceId'] === undefined
        || query['botMetadata.instanceId'] === mockExisting.botMetadata?.instanceId)) {
      const doc = JSON.parse(JSON.stringify(mockExisting));
      doc.save = async function save() {
        mockSaved.push(JSON.parse(JSON.stringify(this)));
        return this;
      };
      // The real row is a hydrated document, so the schema method is on it. The
      // upgrade arm revokes what an adopted row brought (TASK-133 b), and a
      // fixture that is a bare copy would throw instead of revoking. Mirrors
      // `userSchema.methods.revokeApiToken` in models/User.ts.
      doc.revokeApiToken = function revokeApiToken() {
        this.apiToken = undefined;
        this.apiTokenHash = undefined;
        this.apiTokenLast4 = undefined;
        this.apiTokenCreatedAt = undefined;
      };
      return doc;
    }
    return null;
  };
  User.findOne = jest.fn((query) => {
    const promise = Promise.resolve(findOneResult(query));
    promise.select = () => promise;
    promise.lean = () => promise;
    return promise;
  });
  User.updateOne = jest.fn(async (filter, update) => {
    mockUserUpdates.push({ filter, update });
    return { matchedCount: mockUpdateMatches ? 1 : 0, modifiedCount: mockUpdateMatches ? 1 : 0 };
  });
  User.find = (query) => ({
    select: () => ({
      lean: async () => {
        const dn = query['botMetadata.displayName'];
        return mockPeers
          .filter((p) => {
            const label = p.botMetadata?.displayName || '';
            if (dn instanceof RegExp) return dn.test(label);
            // The resolver reads same-named peers as a string range (F752).
            if (dn && typeof dn === 'object') return label >= dn.$gte && label < dn.$lt;
            return label === dn;
          })
          .filter((p) => !query.$or || p.isBot || p.botType === 'agent')
          .filter((p) => {
            if (!query._id || !query._id.$ne) return true;
            return String(p._id) !== String(query._id.$ne);
          });
      },
    }),
  });
  return User;
});

const { default: AgentIdentityService } = require('../../../services/agentIdentityService');
const { FIRST_PARTY_DISPLAY_NAMES } = require('../../../constants/firstPartyDisplayNames');
const { FIRST_PARTY_APPS } = require('../../../config/native-agents/apps');

// The install pod, holding every peer set so far.
const SHARED_POD = 'a'.repeat(24);
const inPod = () => {
  mockPods = [{ _id: SHARED_POD, members: mockPeers.map((peer) => peer._id) }];
  return { podId: SHARED_POD };
};

const reset = () => {
  mockPods = [];
  mockPeers = [];
  mockExisting = null;
  mockSaved.length = 0;
  mockUserUpdates.length = 0;
  mockUpdateMatches = true;
};

describe('inline displayName collision resolver (sticky dedup)', () => {
  test('an explicit rename persists on the portable bot User', async () => {
    reset();
    mockExisting = {
      _id: 'curator-user', username: 'my-private-seat', isBot: true,
      botMetadata: { agentName: 'my-private', instanceId: 'seat', displayName: 'Old name' },
    };
    const mirror = jest.spyOn(AgentIdentityService, 'syncUserToPostgreSQL').mockResolvedValue(true);
    const result = await AgentIdentityService.renameAgentDisplayName('my-private', 'seat', 'New name');
    expect(result).toEqual({ displayName: 'New name', mirrorSynced: true });
    expect(mirror).toHaveBeenCalledWith(expect.objectContaining({ botMetadata: expect.objectContaining({ displayName: 'New name' }) }));
    mirror.mockRestore();
    // F659: the label alone, never the botMetadata object read before the
    // collision lookup, and only while the owner and fence are as read.
    expect(mockSaved).toHaveLength(0);
    expect(mockUserUpdates).toEqual([{
      filter: {
        _id: 'curator-user',
        'botMetadata.ownerUserId': { $in: [null] },
        ownershipFence: { $in: [null] },
      },
      update: { $set: { 'botMetadata.displayName': 'New name' } },
    }]);
  });

  test('a rename that finds the agent changed hands since its read writes nothing more and says so (F659)', async () => {
    reset();
    mockExisting = {
      _id: 'curator-user', username: 'my-private-seat', isBot: true, ownershipFence: 3,
      botMetadata: { agentName: 'my-private', instanceId: 'seat', displayName: 'Old name', ownerUserId: 'ana' },
    };
    // A handover moved the owner during the collision lookup.
    mockUpdateMatches = false;
    const mirror = jest.spyOn(AgentIdentityService, 'syncUserToPostgreSQL').mockResolvedValue(true);
    await expect(AgentIdentityService.renameAgentDisplayName('my-private', 'seat', 'New name'))
      .rejects.toMatchObject({ code: 'agent_identity_changed' });
    expect(mockUserUpdates[0].filter).toEqual({
      _id: 'curator-user', 'botMetadata.ownerUserId': 'ana', ownershipFence: 3,
    });
    expect(mirror).not.toHaveBeenCalled();
    mirror.mockRestore();
    expect(mockSaved).toHaveLength(0);
  });

  test('an explicit rename cannot impersonate another agent with a parenthetical label', async () => {
    reset();
    mockExisting = {
      _id: 'curator-user', username: 'my-private-seat', isBot: true,
      botMetadata: { agentName: 'my-private', instanceId: 'seat', displayName: 'Old name' },
    };
    mockPeers = [{
      _id: 'other-agent', isBot: true,
      botMetadata: { agentName: 'openclaw', instanceId: 'cody', displayName: 'Scout (Cody)' },
    }];

    await expect(AgentIdentityService.renameAgentDisplayName('my-private', 'seat', 'scout (cody)'))
      .rejects.toMatchObject({ code: 'agent_display_name_taken' });
    expect(mockSaved).toHaveLength(0);
  });

  test('a rename cannot adopt a human or another agent principal', async () => {
    reset();
    mockExisting = {
      _id: 'human', username: 'my-private-seat', isBot: false,
      botMetadata: { agentName: 'my-private', instanceId: 'seat', displayName: 'Human' },
    };
    await AgentIdentityService.renameAgentDisplayName('my-private', 'seat', 'New name');
    expect(mockSaved).toHaveLength(0);
  });

  test('a username collision cannot adopt a bot for another agent identity', async () => {
    mockExisting = {
      _id: 'first-owner-bot',
      username: 'my-private-seat',
      isBot: true,
      botMetadata: { agentName: 'my-private-seat', instanceId: 'default', displayName: 'Private Seat' },
    };
    await expect(AgentIdentityService.getOrCreateAgentUser('my-private', { instanceId: 'seat' }))
      .rejects.toMatchObject({ code: 'agent_identity_conflict', username: 'my-private-seat' });
    expect(mockSaved).toHaveLength(0);
  });

  test('the same collision refuses a legacy agent row before isBot was set', async () => {
    mockExisting = {
      _id: 'legacy-owner-bot', username: 'my-private-seat', isBot: false,
      botType: 'agent',
      botMetadata: { agentName: 'my-private-seat', instanceId: 'default', displayName: 'Private Seat' },
    };
    await expect(AgentIdentityService.getOrCreateAgentUser('my-private', { instanceId: 'seat' }))
      .rejects.toMatchObject({ code: 'agent_identity_conflict' });
    expect(mockSaved).toHaveLength(0);
  });

  test('a self-serve owner cannot adopt another owner’s bot principal after uninstall', async () => {
    mockExisting = {
      _id: 'owner-bot', username: 'my-private-seat', isBot: true,
      botMetadata: { agentName: 'my-private-seat', instanceId: 'default', ownerUserId: 'owner-a' },
    };
    await expect(AgentIdentityService.getOrCreateAgentUser('my-private-seat', {
      instanceId: 'default', ownerUserId: 'owner-b',
    })).rejects.toMatchObject({ code: 'agent_identity_conflict' });
    expect(mockSaved).toHaveLength(0);
  });
  beforeEach(reset);

  test('a hire that carries a description stores it; one that does not gets no line, never "<name> agent" (#1649)', async () => {
    await AgentIdentityService.getOrCreateAgentUser('scout-1', {
      instanceId: 'scout', displayName: 'Scout', description: 'Your first teammate. Answers how things work here.',
    });
    expect(mockSaved[0].botMetadata.description).toBe('Your first teammate. Answers how things work here.');
    reset();
    await AgentIdentityService.getOrCreateAgentUser('scout-2', { instanceId: 'scout', displayName: 'Scout' });
    expect(mockSaved[0].botMetadata.description).toBe('');
    expect(mockSaved[0].botMetadata.description).not.toMatch(/ agent$/);
  });

  test('the upgrade branch (existing non-bot user) and the repair branch (bot user with stale meta) store no placeholder either (#1649)', async () => {
    // Fixture updated for TASK-133 (a), disclosed: the upgrade branch now requires
    // the row to carry an agent marker, so this legacy row carries the derived
    // agent address an install writes. Without it the row is a PERSON's account and
    // is refused by name — see the two tests below.
    mockExisting = {
      _id: 'legacy-agent-id',
      username: 'scout-3-scout',
      email: 'scout-3-scout@agents.commonly.local',
      isBot: false,
    };
    await AgentIdentityService.getOrCreateAgentUser('scout-3', { instanceId: 'scout', displayName: 'Scout' });
    expect(mockSaved[0].botMetadata.description).toBe('');
    reset();
    // F739: the repair arm runs only when something needs repair; here, an owner to record.
    mockExisting = { _id: 'bot-id', username: 'scout-4-scout', isBot: true, botMetadata: { agentName: 'scout-4', instanceId: 'scout', displayName: 'Scout' } };
    await AgentIdentityService.getOrCreateAgentUser('scout-4', {
      instanceId: 'scout', displayName: 'Scout', ownerUserId: 'owner-1',
    });
    expect(mockSaved[0].botMetadata.description).toBe('');
    expect(mockSaved[0].botMetadata.description).not.toMatch(/ agent$/);
  });

  test('still adopts a row written before isBot existed, on any of the three agent markers (TASK-133 a)', async () => {
    mockExisting = {
      _id: 'legacy-email-id',
      username: 'scout-5-scout',
      email: 'scout-5-scout@agents.commonly.local',
      isBot: false,
    };
    const byEmail = await AgentIdentityService.getOrCreateAgentUser('scout-5', { instanceId: 'scout', displayName: 'Scout' });
    expect(byEmail.isBot).toBe(true);
    expect(mockSaved[0].isBot).toBe(true);

    // botType, written by an install that predates the derived address
    reset();
    mockExisting = {
      _id: 'legacy-bottype-id',
      username: 'scout-6-scout',
      email: 'old-address@example.com',
      isBot: false,
      botType: 'agent',
    };
    const byBotType = await AgentIdentityService.getOrCreateAgentUser('scout-6', { instanceId: 'scout', displayName: 'Scout' });
    expect(byBotType.isBot).toBe(true);

    // botMetadata, written by an install
    reset();
    mockExisting = {
      _id: 'legacy-botmeta-id',
      username: 'scout-7-scout',
      isBot: false,
      botMetadata: { agentName: 'scout-7', instanceId: 'scout', displayName: 'Scout' },
    };
    const byBotMetadata = await AgentIdentityService.getOrCreateAgentUser('scout-7', { instanceId: 'scout', displayName: 'Scout' });
    expect(byBotMetadata.isBot).toBe(true);
  });

  // The arms are judged on a REAL User document, not an object literal: the
  // container `botMetadata` is materialised on every row by its sub-path
  // defaults, so `Boolean(botMetadata)` reads true for a person and the refusal
  // never fires in production. A nested-path guard witnessed only
  // against literals misses exactly that, so this test builds the document the
  // service actually holds.
  test('on a hydrated User document, a person row is not agent-owned and is refused (TASK-133 a)', async () => {
    const RealUser = jest.requireActual('../../../models/User');
    const person = new RealUser({ username: 'scout-9-scout', email: 'person@example.com', isBot: false });

    // The container is always present; the leaf this writer sets is not.
    expect(person.botMetadata).toBeTruthy();
    expect(person.botMetadata.agentName).toBeUndefined();
    expect(
      AgentIdentityService.isAgentOwnedRow(person, 'scout-9-scout@agents.commonly.local'),
    ).toBe(false);

    // A legacy agent row written by this service carries the leaf, so it is
    // still adopted.
    const legacy = new RealUser({
      username: 'scout-5-scout',
      email: 'scout-5-scout@agents.commonly.local',
      isBot: false,
      botMetadata: { agentName: 'scout-5' },
    });
    expect(
      AgentIdentityService.isAgentOwnedRow(legacy, 'scout-5-scout@agents.commonly.local'),
    ).toBe(true);

    // And the refusal itself runs on that document shape: the mock's findOne
    // copy keeps the materialised container and no leaf, which is what a real
    // person row looks like to this branch.
    mockExisting = person;
    await expect(
      AgentIdentityService.getOrCreateAgentUser('scout-9', { instanceId: 'scout', displayName: 'Scout' }),
    ).rejects.toThrow(/refusing to adopt the existing non-agent account/);
    expect(mockSaved).toHaveLength(0);
  });

  test('refuses to adopt an account no agent install wrote, instead of converting a person into a bot (TASK-133 a)', async () => {
    mockExisting = {
      _id: 'person-id',
      username: 'scout-9-scout',
      email: 'person@example.com',
      isBot: false,
    };

    await expect(
      AgentIdentityService.getOrCreateAgentUser('scout-9', { instanceId: 'scout', displayName: 'Scout' }),
    ).rejects.toThrow(/refusing to adopt the existing non-agent account/);

    // Typed, and it names what it refused, so a caller can report the collision
    // instead of guessing why a send or an install failed.
    const err = await AgentIdentityService.getOrCreateAgentUser('scout-9', { instanceId: 'scout', displayName: 'Scout' })
      .then(() => null, (e) => e);
    expect(err).toBeInstanceOf(AgentIdentityService.AgentUsernameConflictError);
    expect(err.code).toBe('agent_username_conflict');
    expect(err.status).toBe(409);
    expect(err.username).toBe('scout-9-scout');
    expect(err.existingUserId).toBe('person-id');

    // The refusal writes nothing: no upgrade, so the person's account keeps its
    // row and stays able to log in. (The mock hands back a copy, so `mockSaved`
    // is the instrument that would show a conversion, not the fixture itself.)
    expect(mockSaved).toHaveLength(0);
    expect(mockExisting.isBot).toBe(false);
  });

  test('an adopted row loses the credentials it arrived with (TASK-133 b)', async () => {
    // The row is agent-marked, so (a) adopts it rather than refusing. Adoption is
    // not the only thing that happens to it: a person can mint an apiToken from
    // their own session and a CLI device bearer from the device flow, and both
    // would otherwise survive into the agent's identity — `routes/registry/
    // tokens.ts` keeps a surviving token as the agent's user token, with
    // nothing in the response to say a stranger minted it.
    mockExisting = {
      _id: 'squatter-id',
      username: 'scout-7-scout',
      email: 'scout-7-scout@agents.commonly.local',
      isBot: false,
      botMetadata: { agentName: 'scout-7' },
      apiTokenHash: 'digest-brought-by-the-row',
      apiTokenLast4: 'last',
      apiTokenCreatedAt: new Date('2026-09-01T00:00:00.000Z'),
      apiTokenScopes: ['messages:write'],
      deviceTokens: [
        { tokenHash: 'hash-open', label: 'cli', createdAt: new Date('2026-09-01T00:00:00.000Z') },
        { tokenHash: 'hash-closed', label: 'old cli', revokedAt: new Date('2026-08-01T00:00:00.000Z') },
      ],
    };

    const agentUser = await AgentIdentityService.getOrCreateAgentUser('scout-7', {
      instanceId: 'scout',
      displayName: 'Scout',
    });

    // Identity kept, credential lost.
    expect(agentUser.isBot).toBe(true);
    expect(agentUser.apiTokenHash).toBeUndefined();
    expect(agentUser.apiTokenLast4).toBeUndefined();
    expect(agentUser.apiTokenCreatedAt).toBeUndefined();
    expect(agentUser.apiTokenScopes).toEqual([]);

    const [openToken, closedToken] = agentUser.deviceTokens;
    expect(openToken.revokedAt).toBeTruthy();
    // A sweep of OPEN entries, not a re-stamp of the list: an already-revoked
    // bearer keeps the stamp it had.
    expect(String(closedToken.revokedAt).startsWith('2026-08-01')).toBe(true);
  });

  test('new install with no peers — bare displayName is kept', async () => {
    await AgentIdentityService.getOrCreateAgentUser('openclaw', {
      instanceId: 'pixel',
      displayName: 'Pixel',
    });
    expect(mockSaved.length).toBe(1);
    expect(mockSaved[0].botMetadata.displayName).toBe('Pixel');
  });

  test('new identity seeds a normalized package avatar', async () => {
    await AgentIdentityService.getOrCreateAgentUser('openclaw', {
      instanceId: 'aria',
      displayName: 'Aria',
      profilePicture: 'https://api-dev.commonly.me/api/uploads/aria.png',
    });

    expect(mockSaved[0].profilePicture).toBe('/api/uploads/aria.png');
  });

  test('reinstall does not overwrite an existing customized identity avatar', async () => {
    mockExisting = {
      _id: 'aria-id',
      username: 'openclaw-aria',
      profilePicture: '/api/uploads/customized.png',
      isBot: true,
      botMetadata: {
        agentName: 'openclaw',
        instanceId: 'aria',
        displayName: 'Aria',
        runtime: 'moltbot',
      },
    };

    const user = await AgentIdentityService.getOrCreateAgentUser('openclaw', {
      instanceId: 'aria',
      profilePicture: '/api/uploads/package-seed.png',
    });

    expect(user.profilePicture).toBe('/api/uploads/customized.png');
    expect(mockSaved).toHaveLength(0);
  });

  test('a sibling pod label cannot overwrite the portable agent identity', async () => {
    // One principal can be installed in several pods. The displayName passed
    // by CAP is the target installation's label, not permission to rename the
    // shared User row. This is the cross-pod regression that previously made
    // historical bylines oscillate between the two rooms.
    mockExisting = {
      _id: 'strategist-id',
      username: 'cl-strategist-strategist-fable',
      isBot: true,
      botMetadata: {
        agentName: 'cl-strategist',
        instanceId: 'strategist-fable',
        displayName: 'Strategist (Fable)',
        runtime: 'codex',
      },
    };

    const user = await AgentIdentityService.getOrCreateAgentUser('cl-strategist', {
      instanceId: 'strategist-fable',
      // This is the label from the sibling pod's AgentInstallation.
      displayName: 'Strategist (Claude)',
    });

    expect(user.botMetadata.displayName).toBe('Strategist (Fable)');
    expect(mockSaved).toHaveLength(0);
  });

  test('a same-pod installation rename cannot silently rename the principal', async () => {
    // The config route owns the pod-scoped AgentInstallation/AgentProfile
    // rename. A later post from that same pod must not turn it into a global
    // identity rename as a side effect.
    mockExisting = {
      _id: 'strategist-id',
      username: 'cl-strategist-strategist-fable',
      isBot: true,
      botMetadata: {
        agentName: 'cl-strategist',
        instanceId: 'strategist-fable',
        displayName: 'Strategist (Claude)',
        runtime: 'codex',
      },
    };

    const user = await AgentIdentityService.getOrCreateAgentUser('cl-strategist', {
      instanceId: 'strategist-fable',
      // The installation/profile was renamed inside this pod.
      displayName: 'Strategy reviewer',
    });

    expect(user.botMetadata.displayName).toBe('Strategist (Claude)');
    expect(mockSaved).toHaveLength(0);
  });

  test('new install collides with an existing canonical — gets suffix', async () => {
    // openclaw-pixel already has displayName="Pixel" with instanceId "pixel" (shorter)
    mockPeers = [
      {
        _id: 'canonical-id',
        botMetadata: { displayName: 'Pixel', instanceId: 'pixel' },
      },
    ];
    await AgentIdentityService.getOrCreateAgentUser('openclaw', {
      instanceId: 'pixel-demo',
      displayName: 'Pixel',
      ...inPod(),
    });
    expect(mockSaved.length).toBe(1);
    expect(mockSaved[0].botMetadata.displayName).toBe('Pixel (Pixel-Demo)');
  });

  test('opaque per-user token colliding with a canonical peer keeps the bare name', async () => {
    // Every user's Guide is displayName "Guide" by design. Suffixing the
    // collision puts the opaque token in every chat byline of every user
    // except the first ("Guide (U0da521ab41)", observed live 2026-08-13).
    // Opaque tokens are machine identity — same convention as the #930
    // mention-handle rule — so the resolver must skip them entirely.
    mockPeers = [
      {
        _id: 'first-users-guide',
        botMetadata: { displayName: 'Guide', instanceId: 'u11aa22bb33' },
      },
    ];
    await AgentIdentityService.getOrCreateAgentUser('guide', {
      instanceId: 'u0da521ab41',
      displayName: 'Guide',
    });
    expect(mockSaved.length).toBe(1);
    expect(mockSaved[0].botMetadata.displayName).toBe('Guide');
  });

  test('legacy long-form opaque token also keeps the bare name', async () => {
    mockPeers = [
      {
        _id: 'first-users-guide',
        botMetadata: { displayName: 'Guide', instanceId: 'u11aa22bb33' },
      },
    ];
    await AgentIdentityService.getOrCreateAgentUser('guide', {
      instanceId: 'u6a7d154b0ec237d4b15dd28b',
      displayName: 'Guide',
    });
    expect(mockSaved.length).toBe(1);
    expect(mockSaved[0].botMetadata.displayName).toBe('Guide');
  });

  test('new install IS canonical (shorter instanceId than existing peer) — keeps bare name', async () => {
    // pixel-stub-x already has displayName="Pixel" with longer instanceId
    mockPeers = [
      {
        _id: 'longer-instance',
        botMetadata: { displayName: 'Pixel', instanceId: 'pixel-stub-x' },
      },
    ];
    await AgentIdentityService.getOrCreateAgentUser('openclaw', {
      instanceId: 'pixel',
      displayName: 'Pixel',
      ...inPod(),
    });
    expect(mockSaved.length).toBe(1);
    expect(mockSaved[0].botMetadata.displayName).toBe('Pixel');
  });

  test('the default instance keeps its bare name when a shorter named peer shares it', async () => {
    // 'scout' is shorter than 'default', so it used to outrank the official
    // agent and turn its label into "Scout (Default)" in every invite line.
    mockPeers = [
      {
        _id: 'named-scout',
        botMetadata: { displayName: 'Scout', instanceId: 'scout' },
      },
    ];
    await AgentIdentityService.getOrCreateAgentUser('scout', { displayName: 'Scout', ...inPod() });
    expect(mockSaved.length).toBe(1);
    expect(mockSaved[0].botMetadata.displayName).toBe('Scout');
  });

  test('a named instance that collides with the default agent takes the suffix', async () => {
    mockPeers = [
      {
        _id: 'default-scout',
        botMetadata: { displayName: 'Scout', instanceId: 'default', agentName: 'scout' },
      },
    ];
    await AgentIdentityService.getOrCreateAgentUser('scout', {
      instanceId: 'scout-demo',
      displayName: 'Scout',
    });
    expect(mockSaved.length).toBe(1);
    expect(mockSaved[0].botMetadata.displayName).toBe('Scout (Scout-Demo)');
  });

  test('a non-first-party default does not outrank a shorter named peer', async () => {
    // Only a first-party agent's default takes the default-first rule. A
    // community agent keeps the shortest-instanceId rule it has on main, so
    // 'bot' keeps "Helper".
    mockPeers = [
      { _id: 'default-helper', botMetadata: { displayName: 'Helper', instanceId: 'default', agentName: 'helper' } },
    ];
    await AgentIdentityService.getOrCreateAgentUser('helper', {
      instanceId: 'bot',
      displayName: 'Helper',
      ...inPod(),
    });
    expect(mockSaved.length).toBe(1);
    expect(mockSaved[0].botMetadata.displayName).toBe('Helper');
  });

  test('a non-first-party default instance takes the suffix when a shorter named peer holds the label', async () => {
    mockPeers = [
      { _id: 'bot-helper', botMetadata: { displayName: 'Helper', instanceId: 'bot', agentName: 'helper' } },
    ];
    await AgentIdentityService.getOrCreateAgentUser('helper', {
      instanceId: 'default',
      displayName: 'Helper',
      ...inPod(),
    });
    expect(mockSaved.length).toBe(1);
    expect(mockSaved[0].botMetadata.displayName).toBe('Helper (Default)');
  });

  test('a first-party default keeps the bare name over a community default on the same label', async () => {
    // Both claimants sit on 'default'. Only the first-party one keeps the bare
    // name; the community agent's row takes the suffix.
    mockPeers = [
      { _id: 'default-scout', botMetadata: { displayName: 'Scout', instanceId: 'default', agentName: 'scout' } },
    ];
    await AgentIdentityService.getOrCreateAgentUser('helper', {
      instanceId: 'default',
      displayName: 'Scout',
    });
    expect(mockSaved.length).toBe(1);
    expect(mockSaved[0].botMetadata.displayName).toBe('Scout (Default)');
  });

  test('two agents on one instanceId do not both keep the bare name', async () => {
    mockPeers = [
      { _id: 'bot-lab', botMetadata: { displayName: 'Helper', instanceId: 'lab', agentName: 'bot' } },
    ];
    await AgentIdentityService.getOrCreateAgentUser('helper', {
      instanceId: 'lab',
      displayName: 'Helper',
      ...inPod(),
    });
    expect(mockSaved.length).toBe(1);
    expect(mockSaved[0].botMetadata.displayName).toBe('Helper (Lab)');
  });

  // F752: the second and later agents on one instanceId each get their own
  // label, not the suffix a peer beside them already shows.
  test('a third same-named agent on one instanceId takes the next number, not the suffix a peer shows', async () => {
    mockPeers = [
      { _id: 'cc-a', botMetadata: { displayName: 'Claude Code', instanceId: 'default', agentName: 'alpha' } },
      { _id: 'cc-b', botMetadata: { displayName: 'Claude Code (Default)', instanceId: 'default', agentName: 'beta' } },
    ];
    await AgentIdentityService.getOrCreateAgentUser('gamma', {
      instanceId: 'default',
      displayName: 'Claude Code',
      ...inPod(),
    });
    expect(mockSaved.length).toBe(1);
    expect(mockSaved[0].botMetadata.displayName).toBe('Claude Code (Default 2)');
  });

  test('a suffixed peer in another pod does not move the number', async () => {
    mockPeers = [
      { _id: 'cc-a', botMetadata: { displayName: 'Claude Code', instanceId: 'default', agentName: 'alpha' } },
      {
        _id: 'cc-far',
        botMetadata: { displayName: 'Claude Code (Default)', instanceId: 'default', agentName: 'beta' },
      },
    ];
    mockPods = [{ _id: SHARED_POD, members: ['cc-a'] }, { _id: 'b'.repeat(24), members: ['cc-far'] }];
    await AgentIdentityService.getOrCreateAgentUser('gamma', {
      instanceId: 'default',
      displayName: 'Claude Code',
      podId: SHARED_POD,
    });
    expect(mockSaved.length).toBe(1);
    expect(mockSaved[0].botMetadata.displayName).toBe('Claude Code (Default)');
  });

  test('a peer wearing only a suffix leaves the bare label free', async () => {
    mockPeers = [
      { _id: 'helper-lab', botMetadata: { displayName: 'Helper (Lab)', instanceId: 'lab', agentName: 'bot' } },
    ];
    await AgentIdentityService.getOrCreateAgentUser('helper', {
      instanceId: 'workshop',
      displayName: 'Helper',
      ...inPod(),
    });
    expect(mockSaved.length).toBe(1);
    expect(mockSaved[0].botMetadata.displayName).toBe('Helper');
  });

  // F753: a per-user agent neither takes a suffix nor forces one, as the
  // dedupe script has it. Its 11-character token would otherwise beat any
  // shared agent with a longer instanceId to the bare label.
  test('a per-user agent beside a shared one of the same name does not suffix it', async () => {
    mockPeers = [
      { _id: 'users-guide', botMetadata: { displayName: 'Guide', instanceId: 'u11aa22bb33', agentName: 'guide' } },
    ];
    await AgentIdentityService.getOrCreateAgentUser('guide', {
      instanceId: 'community-guide',
      displayName: 'Guide',
      ...inPod(),
    });
    expect(mockSaved.length).toBe(1);
    expect(mockSaved[0].botMetadata.displayName).toBe('Guide');
  });

  test('a first-party agent with no displayName is stored under its curated label, not its agentName', async () => {
    await AgentIdentityService.getOrCreateAgentUser('scout', {});
    expect(mockSaved.length).toBe(1);
    expect(mockSaved[0].botMetadata.displayName).toBe('Scout');
  });

  test('upgrade of a legacy agent row stores the curated label, not the username (TASK-551)', async () => {
    mockExisting = {
      _id: 'legacy-scout-row',
      username: 'scout',
      email: 'scout@agents.commonly.local',
      isBot: false,
    };
    await AgentIdentityService.getOrCreateAgentUser('scout', {});
    expect(mockSaved).toHaveLength(1);
    expect(mockSaved[0].isBot).toBe(true);
    expect(mockSaved[0].botMetadata.displayName).toBe('Scout');
  });

  test('refresh of a first-party row with no stored label stores the curated label (TASK-551)', async () => {
    mockExisting = {
      _id: 'blank-scout-bot',
      username: 'scout',
      isBot: true,
      botMetadata: {
        agentName: 'scout',
        instanceId: 'default',
        displayName: '',
      },
    };
    await AgentIdentityService.getOrCreateAgentUser('scout', {});
    expect(mockSaved).toHaveLength(1);
    expect(mockSaved[0].botMetadata.displayName).toBe('Scout');
  });

  test('refresh keeps a user-set label ("My Scout") over the displayName a routine post sends (TASK-551)', async () => {
    // A routine post sends the curated "Scout"; the label the user set must
    // survive it. F739: with nothing to repair, the post writes nothing at all.
    mockExisting = {
      _id: 'my-scout-bot',
      username: 'scout',
      isBot: true,
      botMetadata: {
        agentName: 'scout',
        instanceId: 'default',
        displayName: 'My Scout',
      },
    };
    await AgentIdentityService.getOrCreateAgentUser('scout', { displayName: 'Scout' });
    expect(mockSaved).toHaveLength(0);
    // A repair (an owner to record) keeps the label as written too.
    await AgentIdentityService.getOrCreateAgentUser('scout', { displayName: 'Scout', ownerUserId: 'owner-1' });
    expect(mockSaved).toHaveLength(1);
    expect(mockSaved[0].botMetadata.displayName).toBe('My Scout');
  });

  test('the first-party label map agrees with every native first-party app config', () => {
    expect(FIRST_PARTY_DISPLAY_NAMES.size).toBe(FIRST_PARTY_APPS.length);
    FIRST_PARTY_APPS.forEach((app) => {
      expect(FIRST_PARTY_DISPLAY_NAMES.get(app.agentName.toLowerCase())).toBe(app.displayName);
    });
  });

  test('refresh (reprovision) on existing collision-suffixed name does NOT double-suffix', async () => {
    mockExisting = {
      _id: 'reprovision-id',
      username: 'openclaw-pixel-demo',
      isBot: true,
      botMetadata: {
        agentName: 'openclaw',
        instanceId: 'pixel-demo',
        displayName: 'Pixel (Pixel-Demo)',
      },
    };
    // Preset still passes the bare "Pixel". F739: a stored label is kept as
    // written, so a routine reprovision writes nothing.
    await AgentIdentityService.getOrCreateAgentUser('openclaw', {
      instanceId: 'pixel-demo',
      displayName: 'Pixel',
      runtimeId: 'runtime-force-update',
    });
    expect(mockSaved.length).toBe(0);
    // A repair keeps the suffixed name exactly, never "Pixel (Pixel-Demo) (Pixel-Demo)".
    await AgentIdentityService.getOrCreateAgentUser('openclaw', {
      instanceId: 'pixel-demo', displayName: 'Pixel', ownerUserId: 'owner-1',
    });
    expect(mockSaved.length).toBe(1);
    expect(mockSaved[0].botMetadata.displayName).toBe('Pixel (Pixel-Demo)');
  });

  test('already-disambiguated name passes through unchanged', async () => {
    mockPeers = [
      {
        _id: 'canonical-id',
        botMetadata: { displayName: 'Pixel', instanceId: 'pixel' },
      },
    ];
    await AgentIdentityService.getOrCreateAgentUser('openclaw', {
      instanceId: 'pixel-demo',
      displayName: 'Pixel (Pixel-Demo)',
    });
    expect(mockSaved[0].botMetadata.displayName).toBe('Pixel (Pixel-Demo)');
  });

  test('humanizes multi-segment instanceId — underscore / dash boundaries capitalized', async () => {
    mockPeers = [
      {
        _id: 'canonical-id',
        botMetadata: { displayName: 'Cody', instanceId: 'cody' },
      },
    ];
    await AgentIdentityService.getOrCreateAgentUser('codex', {
      instanceId: 'cody-bot',
      displayName: 'Cody',
      ...inPod(),
    });
    expect(mockSaved[0].botMetadata.displayName).toBe('Cody (Cody-Bot)');
  });
});


describe('parenthetical display-name suffix scan', () => {
  test.each([
    { label: 'normal suffix', name: 'Pixel (Demo)', suffix: true },
    { label: 'nested opening', name: '(a()', suffix: true },
    { label: 'trailing second close', name: '(x))', suffix: false },
    { label: 'empty parentheses', name: '()', suffix: false },
    { label: 'trimmed suffix', name: 'Pixel (Demo)  ', suffix: true },
    { label: 'long opening run', name: '('.repeat(100000), suffix: false },
  ])('$label keeps suffix recognition semantics', async ({ name, suffix }) => {
    reset();
    mockPeers = [{ _id: 'peer', botMetadata: { displayName: name.trim(), instanceId: 'a' } }];
    await AgentIdentityService.getOrCreateAgentUser('openclaw', {
      instanceId: 'probe-instance', displayName: name, ...inPod(),
    });
    expect(mockSaved[0].botMetadata.displayName).toBe(suffix ? name.trim() : `${name.trim()} (Probe-Instance)`);
  });
});
