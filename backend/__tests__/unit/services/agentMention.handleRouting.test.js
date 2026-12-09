/**
 * The intro handle and the context handle are the username mention routing
 * resolves. Fixture: displayName, instanceId and username all differ, so a
 * reader that uses any one of them by mistake fails here.
 */
const AgentIdentityService = require('../../../services/agentIdentityService');
const {
  buildMentionMap, routedMentionHandle, mentionHandleForUser, routedMentionKeys,
} = require('../../../services/agentMentionService');

const installation = {
  agentName: 'codex',
  instanceId: 'swe-dogfood',
  displayName: 'Rivet',
};

describe('mention handle routes', () => {
  test('the canonical username is a key buildMentionMap routes to the install', () => {
    const handle = AgentIdentityService.buildAgentUsername('codex', 'swe-dogfood');
    const { map } = buildMentionMap([installation], []);

    expect(handle).toBe('codex-swe-dogfood');
    expect(map.get(handle)).toEqual({ agentName: 'codex', instanceId: 'swe-dogfood' });
  });

  test('the display name is not the handle, and is not what routes', () => {
    const { map } = buildMentionMap([installation], []);

    expect(map.get('rivet')).toEqual({ agentName: 'codex', instanceId: 'swe-dogfood' });
    expect(AgentIdentityService.buildAgentUsername('codex', 'swe-dogfood')).not.toBe('rivet');
  });
});

describe('bare agentName stays governed by the single-install rule', () => {
  test('a default-instance install routes its bare name only when it is the only install', () => {
    const solo = buildMentionMap([{ agentName: 'codex', instanceId: 'default' }], []);
    expect(AgentIdentityService.buildAgentUsername('codex', 'default')).toBe('codex');
    expect(solo.map.get('codex')).toEqual({ agentName: 'codex', instanceId: 'default' });

    const pair = buildMentionMap([
      { agentName: 'codex', instanceId: 'default', displayName: 'Default codex' },
      { agentName: 'codex', instanceId: 'swe-dogfood', displayName: 'Rivet' },
    ], []);
    expect(pair.map.has('codex')).toBe(false);
    expect(pair.map.get('codex-swe-dogfood')).toEqual({ agentName: 'codex', instanceId: 'swe-dogfood' });
  });
});

// A scoped registry name normalizes to a username no other key produces, so
// only the canonical mapping can route it; and an instance alias is not unique,
// so another install's must never take a canonical username, in either order.
describe('a canonical username names one install, whatever the order', () => {
  const scoped = { agentName: '@acme/foo', instanceId: 'default', displayName: 'Acme Foo' };
  const reviewer = { agentName: 'reviewer', instanceId: 'acmefoo', displayName: 'Reviewer' };
  const scopedTarget = { agentName: '@acme/foo', instanceId: 'default' };

  test('a scoped agent is reached by its canonical username, which no other key provides', () => {
    expect(AgentIdentityService.buildAgentUsername('@acme/foo', 'default')).toBe('acmefoo');
    const { map } = buildMentionMap([scoped], []);
    expect(map.get('acmefoo')).toEqual(scopedTarget);
  });

  test.each([
    ['scoped install first', [scoped, reviewer]],
    ['reviewer install first', [reviewer, scoped]],
  ])("another install's instance alias never takes it (%s)", (_label, installs) => {
    const { map } = buildMentionMap(installs, []);
    expect(map.get('acmefoo')).toEqual(scopedTarget);
    expect(map.get('reviewer-acmefoo')).toEqual({ agentName: 'reviewer', instanceId: 'acmefoo' });
  });
});

// F607: with no display names, both installs' display slugs are the bare
// agentName, so the bare handle is a loose key the later install takes. The
// explicit `<agentName>-default` key is what reaches the default install, in
// either order, and it is the handle the composer inserts beside a sibling.
describe('beside a sibling, <agentName>-default reaches the default install and the bare name does not', () => {
  const dflt = { agentName: 'codex', instanceId: 'default' };
  const ops = { agentName: 'codex', instanceId: 'ops' };

  test.each([
    ['default first', [dflt, ops]],
    ['sibling first', [ops, dflt]],
  ])('%s', (_order, installs) => {
    const { map } = buildMentionMap(installs, []);
    expect(map.get('codex-default')).toEqual({ agentName: 'codex', instanceId: 'default' });
    expect(map.get('codex-ops')).toEqual({ agentName: 'codex', instanceId: 'ops' });
  });

  test('the bare name falls to the display slug, which the later install takes', () => {
    const { map } = buildMentionMap([dflt, ops], []);
    expect(map.get('codex')).toEqual({ agentName: 'codex', instanceId: 'ops' });
  });
});

describe('routedMentionHandle names a handle that routes to the install in this pod', () => {
  const pair = [
    { agentName: 'codex', instanceId: 'default', displayName: 'Default codex' },
    { agentName: 'codex', instanceId: 'swe-dogfood', displayName: 'Rivet' },
  ];

  test('its canonical username, when that routes', () => {
    const { map } = buildMentionMap(pair, []);
    expect(routedMentionHandle(map, { agentName: 'codex', instanceId: 'swe-dogfood' })).toBe('codex-swe-dogfood');
  });

  test('a default install beside a sibling gets its explicit key, since its bare name routes nowhere', () => {
    const { map } = buildMentionMap(pair, []);
    const handle = routedMentionHandle(map, { agentName: 'codex', instanceId: 'default' });
    expect(handle).toBe('codex-default');
    expect(map.get(handle)).toEqual({ agentName: 'codex', instanceId: 'default' });
  });

  test('a lone default install keeps its bare name', () => {
    const { map } = buildMentionMap([pair[0]], []);
    expect(routedMentionHandle(map, { agentName: 'codex', instanceId: 'default' })).toBe('codex');
  });

  test('an install the pod does not have gets no handle', () => {
    const { map } = buildMentionMap(pair, []);
    expect(routedMentionHandle(map, { agentName: 'codex', instanceId: 'elsewhere' })).toBe('');
  });
});

// An explicit agent-instance key outranks a display slug that spells the same
// thing: the slug is a label anyone can choose, the key is the install.
describe('an explicit agent-instance key beats a display slug equal to it', () => {
  const owner = { agentName: 'codex', instanceId: 'default', displayName: 'Codex' };
  const lookalike = { agentName: 'claude', instanceId: 'desk', displayName: 'Codex Default' };

  test.each([
    ['owner first', [owner, lookalike]],
    ['look-alike first', [lookalike, owner]],
  ])('%s', (_order, installs) => {
    const { map } = buildMentionMap(installs, []);
    expect(map.get('codex-default')).toEqual({ agentName: 'codex', instanceId: 'default' });
  });
});

// F645: an instanceId is the install's own name and outranks another install's
// display slug that spells it, in either order, so `@review` wakes the install
// the composer labels it as.
describe('an instanceId beats a sibling display slug equal to it', () => {
  const dflt = { agentName: 'assistant', instanceId: 'default', displayName: 'Review' };
  const sibling = { agentName: 'assistant', instanceId: 'review', displayName: 'Second Reviewer' };

  test.each([
    ['default first', [dflt, sibling]],
    ['sibling first', [sibling, dflt]],
  ])('%s', (_order, installs) => {
    const { map } = buildMentionMap(installs, []);
    expect(map.get('review')).toEqual({ agentName: 'assistant', instanceId: 'review' });
    expect(map.get('assistant-default')).toEqual({ agentName: 'assistant', instanceId: 'default' });
  });
});

describe('routedMentionHandle tries a preferred key only while it routes here', () => {
  const helper = { agentName: 'codex', instanceId: 'helper', displayName: 'Assistant' };
  const desk = { agentName: 'claude', instanceId: 'desk', displayName: 'Assistant' };

  test('the preferred slug, when it routes to this install', () => {
    const { map } = buildMentionMap([helper], []);
    expect(routedMentionHandle(map, { agentName: 'codex', instanceId: 'helper' }, { prefer: ['assistant'] }))
      .toBe('assistant');
  });

  test('the routed handle instead, when a later install owns the slug', () => {
    const { map } = buildMentionMap([helper, desk], []);
    expect(map.get('assistant')).toEqual({ agentName: 'claude', instanceId: 'desk' });
    expect(routedMentionHandle(map, { agentName: 'codex', instanceId: 'helper' }, { prefer: ['assistant'] }))
      .toBe('codex-helper');
  });
});

describe('mentionHandleForUser', () => {
  const { map } = buildMentionMap([{ agentName: 'codex', instanceId: 'swe-dogfood', displayName: 'Rivet' }], []);

  test('an agent author gets the handle that routes to its install', () => {
    expect(mentionHandleForUser(map, {
      username: 'codex-swe-dogfood', isBot: true, botMetadata: { agentName: 'codex', instanceId: 'swe-dogfood' },
    })).toBe('codex-swe-dogfood');
  });

  test('a human gets their username, unless an agent in the pod already answers to it', () => {
    expect(mentionHandleForUser(map, { username: 'lily-shen', isBot: false })).toBe('lily-shen');
    expect(mentionHandleForUser(map, { username: 'rivet', isBot: false })).toBe('');
  });

  test('a deleted author, or an agent not installed here, gets no handle', () => {
    expect(mentionHandleForUser(map, null)).toBe('');
    expect(mentionHandleForUser(map, {
      username: 'codex-gone', isBot: true, botMetadata: { agentName: 'codex', instanceId: 'gone' },
    })).toBe('');
  });
});

// F730: two agents named where each was alone can both be "Claude Code" in a
// pod they later share. Their slug goes to whichever install claimed it last,
// so the composer inserts each one's own handle, and each of those routes.
describe('two installs labelled alike route by their own handles (F730)', () => {
  test('each username reaches its own install; the shared slug reaches only one', () => {
    const { map } = buildMentionMap([
      { agentName: 'alpha-claude', instanceId: 'default', displayName: 'Claude Code' },
      { agentName: 'f643-claude', instanceId: 'default', displayName: 'Claude Code' },
    ], []);
    expect(map.get('alpha-claude')).toEqual({ agentName: 'alpha-claude', instanceId: 'default' });
    expect(map.get('f643-claude')).toEqual({ agentName: 'f643-claude', instanceId: 'default' });
    // F740: by the label resolver's rank (equal instanceIds, then agentName), not row order.
    expect(map.get('claude-code')).toEqual({ agentName: 'alpha-claude', instanceId: 'default' });
  });

  test('beside another install of its own agent, the explicit key reaches it', () => {
    const { map } = buildMentionMap([
      { agentName: 'alpha-claude', instanceId: 'default', displayName: 'Claude Code' },
      { agentName: 'pixel', instanceId: 'demo', displayName: 'Demo' },
      { agentName: 'pixel', instanceId: 'pixel', displayName: 'Claude Code' },
    ], []);
    expect(map.get('pixel-pixel')).toEqual({ agentName: 'pixel', instanceId: 'pixel' });
    expect(map.get('pixel-demo')).toEqual({ agentName: 'pixel', instanceId: 'demo' });
    // Its instanceId, which only it claims, reaches it too: the composer's pick.
    expect(map.get('pixel')).toEqual({ agentName: 'pixel', instanceId: 'pixel' });
  });

  // One agent's explicit key can spell another's bare name. The composer picks
  // `alpha` and `alpha-default-default`; each reaches its own install in either order.
  test.each([
    ['alpha first', ['alpha', 'alpha-default']],
    ['alpha-default first', ['alpha-default', 'alpha']],
  ])("an explicit key outranks a bare name it spells (%s)", (_order, names) => {
    const { map } = buildMentionMap(names.map((agentName) => (
      { agentName, instanceId: 'default', displayName: 'Claude Code' })), []);
    expect(map.get('alpha-default')).toEqual({ agentName: 'alpha', instanceId: 'default' });
    expect(map.get('alpha-default-default')).toEqual({ agentName: 'alpha-default', instanceId: 'default' });
    expect(map.get('alpha')).toEqual({ agentName: 'alpha', instanceId: 'default' });
  });

  test('two installs on one instanceId: each username reaches its own install', () => {
    const { map } = buildMentionMap([
      { agentName: 'codex', instanceId: 'laptop', displayName: 'Laptop' },
      { agentName: 'claude-code', instanceId: 'laptop', displayName: 'Laptop' },
    ], []);
    expect(map.get('codex-laptop')).toEqual({ agentName: 'codex', instanceId: 'laptop' });
    expect(map.get('claude-code-laptop')).toEqual({ agentName: 'claude-code', instanceId: 'laptop' });
  });
});

// F740: a person reads the identity's label (the roster, the byline), which the
// label resolver may have suffixed; the install's label can still be the bare
// one. Before this, the slug a person typed went to whichever install claimed it
// last, so a new same-named agent took `@claude-code` from the one still shown
// as "Claude Code", and the suffixed name's own slug reached nobody.
describe('a display slug goes to the install whose identity shows it (F740)', () => {
  // zed-claude shows "Claude Code"; alpha-claude, which the resolver's rank alone
  // would prefer, shows "Claude Code (Default)". Both installs say "Claude Code".
  const zed = { agentName: 'zed-claude', instanceId: 'default', displayName: 'Claude Code' };
  const alpha = { agentName: 'alpha-claude', instanceId: 'default', displayName: 'Claude Code' };
  const labels = new Map([
    ['zed-claude', 'Claude Code'],
    ['alpha-claude', 'Claude Code (Default)'],
  ]);

  test.each([
    ['zed first', [zed, alpha]],
    ['alpha first', [alpha, zed]],
  ])('the bare slug reaches the agent shown with the bare label, and the suffixed slug the other (%s)', (_o, rows) => {
    const { map } = buildMentionMap(rows, [], labels);
    expect(map.get('claude-code')).toEqual({ agentName: 'zed-claude', instanceId: 'default' });
    expect(map.get('claude-code-default')).toEqual({ agentName: 'alpha-claude', instanceId: 'default' });
  });

  test('the roster lists the suffixed slug among the keys that reach that install', () => {
    const { map } = buildMentionMap([zed, alpha], [], labels);
    expect(routedMentionKeys(map, { agentName: 'alpha-claude', instanceId: 'default' })).toContain('claude-code-default');
    expect(routedMentionKeys(map, { agentName: 'alpha-claude', instanceId: 'default' })).not.toContain('claude-code');
  });

  test.each([
    ['first', (rows) => rows],
    ['second', (rows) => [...rows].reverse()],
  ])('two identities shown alike: the resolver\'s rank picks, whichever row is %s', (_o, order) => {
    const rows = order([
      { agentName: 'f643-claude', instanceId: 'default', displayName: 'Claude Code' },
      { agentName: 'alpha-claude', instanceId: 'default', displayName: 'Claude Code' },
    ]);
    const { map } = buildMentionMap(rows, [], new Map([
      ['f643-claude', 'Claude Code'], ['alpha-claude', 'Claude Code'],
    ]));
    expect(map.get('claude-code')).toEqual({ agentName: 'alpha-claude', instanceId: 'default' });
  });

  test('an instanceId still beats an identity slug that spells it', () => {
    const { map } = buildMentionMap([
      { agentName: 'codex', instanceId: 'helper', displayName: 'Rivet' },
      { agentName: 'claude', instanceId: 'desk', displayName: 'Desk' },
    ], [], new Map([['claude-desk', 'Helper']]));
    expect(map.get('helper')).toEqual({ agentName: 'codex', instanceId: 'helper' });
  });

  test('with no identity labels, the install label keys stay as they were', () => {
    const { map } = buildMentionMap([zed], []);
    expect(map.get('claude-code')).toEqual({ agentName: 'zed-claude', instanceId: 'default' });
    expect(map.has('claude-code-default')).toBe(false);
  });
});
