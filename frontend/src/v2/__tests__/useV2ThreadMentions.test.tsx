// @ts-nocheck
// The @ picker (C14 rehearsal, 2026-10-20): typing "@eng" listed the person's
// own account first and the agent second, so Enter mentioned themself and the
// agent never woke. The picker never offers your own handle, and among matches
// it puts prefix matches first and agents before people.
import React from 'react';
import { renderHook, act } from '@testing-library/react';
import { AuthContext } from '../../context/AuthContext';
import { useV2ThreadMentions } from '../hooks/useV2ThreadMentions';

const auth = (username) => ({
  currentUser: { _id: 'u-self', username }, user: { _id: 'u-self', username }, token: 't', loading: false,
  error: null, isAuthenticated: true, register: jest.fn(), login: jest.fn(), logout: jest.fn(), updateProfile: jest.fn(),
});

const members = [
  { _id: 'u-self', username: 'laruiss' },
  { _id: 'u-other', username: 'larissa' },
  { _id: 'u-agnes', username: 'agnes' },
  { _id: 'b-1', username: 'laruiss-agent' },
];
const agents = [{ agentName: 'laruiss-agent', instanceId: 'default', displayName: 'laruiss-agent' }];

const open = (query, username = 'laruiss', podMembers = members) => {
  const draft = `@${query}`;
  const inputRef = { current: { selectionStart: draft.length, focus: jest.fn(), setSelectionRange: jest.fn() } };
  const wrapper = ({ children }) => <AuthContext.Provider value={auth(username)}>{children}</AuthContext.Provider>;
  const { result } = renderHook(() => useV2ThreadMentions({
    members: podMembers, agents, agentStateByHandle: new Map(), draft, setDraft: jest.fn(), inputRef,
  }), { wrapper });
  act(() => { result.current.updateMentionState(draft, draft.length); });
  return result.current.filteredMentions.map((item) => item.value || item.label);
};

describe('@ picker', () => {
  test('never offers your own handle', () => {
    expect(open('lar')).not.toContain('laruiss');
  });

  test('the agent comes first, so Enter picks it', () => {
    expect(open('lar')[0]).toBe('laruiss-agent');
  });

  test('other people are still offered, after the agent', () => {
    const list = open('lar');
    expect(list).toContain('larissa');
    expect(list.indexOf('laruiss-agent')).toBeLessThan(list.indexOf('larissa'));
  });

  test('a prefix match outranks a match in the middle, even a person over an agent', () => {
    // "ag" is a prefix of agnes and only inside laruiss-agent: the person
    // typing "@ag" means agnes.
    const list = open('ag');
    expect(list).toEqual(expect.arrayContaining(['agnes', 'laruiss-agent']));
    expect(list[0]).toBe('agnes');
  });

  // sprint-review on #2366: with more matches than the picker shows, ranking
  // must happen before the cap, or an agent late in pod order drops out.
  test('ranking happens before the 8-item cap: the agent last in pod order still leads', () => {
    const crowd = Array.from({ length: 10 }, (_, i) => ({ _id: `u-${i}`, username: `lar${i}` }));
    const list = open('lar', 'laruiss', [...crowd, { _id: 'b-1', username: 'laruiss-agent' }]);
    expect(list).toHaveLength(8);
    expect(list[0]).toBe('laruiss-agent');
  });

  test('the self-skip ignores case', () => {
    expect(open('lar', 'LaRuiss')).not.toContain('laruiss');
  });

  test('someone else signed in sees laruiss as a member', () => {
    expect(open('lar', 'larissa')).toContain('laruiss');
  });
});

// F607: a pod can hold a default install and a sibling of the same agent. The
// bare name then routes to whichever install the backend's loose display-slug
// key gave it last, so picking the default inserts its explicit
// `<agentName>-default` key, which always reaches it. A lone default keeps the
// bare handle, and a sibling keeps its own handle.
describe('@ picker beside a sibling install (F607)', () => {
  const dflt = { agentName: 'codex', instanceId: 'default' };
  const ops = { agentName: 'codex', instanceId: 'ops' };

  const pick = (podAgents, query = 'codex') => {
    const draft = `@${query}`;
    const setDraft = jest.fn();
    const inputRef = { current: { selectionStart: draft.length, focus: jest.fn(), setSelectionRange: jest.fn() } };
    const wrapper = ({ children }) => <AuthContext.Provider value={auth('laruiss')}>{children}</AuthContext.Provider>;
    const { result } = renderHook(() => useV2ThreadMentions({
      members: [], agents: podAgents, agentStateByHandle: new Map(), draft, setDraft, inputRef,
    }), { wrapper });
    act(() => { result.current.updateMentionState(draft, draft.length); });
    return {
      values: result.current.filteredMentions.map((item) => item.value),
      insert: (value) => {
        const item = result.current.filteredMentions.find((row) => row.value === value);
        act(() => { result.current.selectMention(item); });
        return setDraft.mock.calls[0][0];
      },
    };
  };

  test('picking the default beside a sibling inserts @codex-default', () => {
    const { values, insert } = pick([dflt, ops]);
    expect(values).toEqual(expect.arrayContaining(['codex-default', 'ops']));
    expect(values).not.toContain('codex');
    expect(insert('codex-default')).toBe('@codex-default ');
  });

  test('the sibling listed first still gives the default its explicit handle', () => {
    expect(pick([ops, dflt]).values).toEqual(expect.arrayContaining(['codex-default', 'ops']));
  });

  test('a lone default keeps the bare @codex', () => {
    const { values, insert } = pick([dflt]);
    expect(values).toEqual(['codex']);
    expect(insert('codex')).toBe('@codex ');
  });

  test('the sibling inserts its own handle, as before', () => {
    expect(pick([dflt, ops]).insert('ops')).toBe('@ops ');
  });

  test('a different agent beside the default is not a sibling', () => {
    expect(pick([dflt, { agentName: 'claude', instanceId: 'ops' }]).values).toContain('codex');
  });
});

// F622: an install whose instanceId is an opaque per-user token and that has
// no display name would insert the bare `@<agentName>` beside a sibling, a
// loose key either install can win. It inserts its canonical username, which
// the backend claims at the top rank for exactly that install.
describe('@ picker for an opaque-token sibling with no display name (F622)', () => {
  const dflt = { agentName: 'codex', instanceId: 'default' };
  const opaque = { agentName: 'codex', instanceId: 'u3f9c2a1b7d' };

  const valuesFor = (podAgents) => {
    const draft = '@codex';
    const inputRef = { current: { selectionStart: draft.length, focus: jest.fn(), setSelectionRange: jest.fn() } };
    const wrapper = ({ children }) => <AuthContext.Provider value={auth('laruiss')}>{children}</AuthContext.Provider>;
    const { result } = renderHook(() => useV2ThreadMentions({
      members: [], agents: podAgents, agentStateByHandle: new Map(), draft, setDraft: jest.fn(), inputRef,
    }), { wrapper });
    act(() => { result.current.updateMentionState(draft, draft.length); });
    return result.current.filteredMentions.map((item) => item.value);
  };

  test('beside the default it inserts its canonical username', () => {
    const values = valuesFor([dflt, opaque]);
    expect(values).toContain('codex-u3f9c2a1b7d');
    expect(values).toContain('codex-default');
    expect(values).not.toContain('codex');
  });

  test('beside another opaque install each gets its own canonical username', () => {
    const other = { agentName: 'codex', instanceId: 'u0a1b2c3d4e' };
    expect(valuesFor([opaque, other])).toEqual(
      expect.arrayContaining(['codex-u3f9c2a1b7d', 'codex-u0a1b2c3d4e']),
    );
  });

  test('a display name keeps its slug handle', () => {
    expect(valuesFor([dflt, { ...opaque, displayName: 'Scout' }])).toContain('scout');
  });

  test('a display name held only in profile keeps its slug handle', () => {
    const values = valuesFor([dflt, { ...opaque, profile: { displayName: 'Scout' } }]);
    expect(values).toContain('scout');
    expect(values).not.toContain('codex-u3f9c2a1b7d');
  });

  test('a readable instanceId keeps it', () => {
    expect(valuesFor([dflt, { agentName: 'codex', instanceId: 'ops' }])).toContain('ops');
  });

  test('a lone opaque install keeps the bare name', () => {
    expect(valuesFor([opaque])).toEqual(['codex']);
  });
});

// F730: two agents can both be "Claude Code" in one pod when each was named
// where it was alone. The backend gives their shared slug to whichever install
// claimed it last, so each inserts a handle only it answers to.
describe('@ picker beside an agent with the same label (F730)', () => {
  const alice = { agentName: 'alpha-claude', instanceId: 'default', displayName: 'Claude Code' };
  const bob = { agentName: 'f643-claude', instanceId: 'default', displayName: 'Claude Code' };

  const valuesFor = (podAgents, query = 'claude') => {
    const draft = `@${query}`;
    const inputRef = { current: { selectionStart: draft.length, focus: jest.fn(), setSelectionRange: jest.fn() } };
    const wrapper = ({ children }) => <AuthContext.Provider value={auth('laruiss')}>{children}</AuthContext.Provider>;
    const { result } = renderHook(() => useV2ThreadMentions({
      members: [], agents: podAgents, agentStateByHandle: new Map(), draft, setDraft: jest.fn(), inputRef,
    }), { wrapper });
    act(() => { result.current.updateMentionState(draft, draft.length); });
    return result.current.filteredMentions.map((item) => item.value);
  };

  test('each inserts its own name, never the shared @claude-code', () => {
    const values = valuesFor([alice, bob]);
    expect(values).toEqual(expect.arrayContaining(['alpha-claude', 'f643-claude']));
    expect(values).not.toContain('claude-code');
  });

  test('alone, the agent keeps @claude-code', () => {
    expect(valuesFor([alice])).toEqual(['claude-code']);
  });

  test('an instanceId that spells the slug keeps it, and the labelled agent steps aside', () => {
    const values = valuesFor([alice, { agentName: 'helper', instanceId: 'claude-code' }]);
    expect(values).toEqual(expect.arrayContaining(['claude-code', 'alpha-claude']));
  });

  test('beside another install of its own agent it inserts a key only it claims', () => {
    // Its username is the bare `pixel`, which routes as its instanceId: the
    // bare-name rule is off beside pixel-demo, and no other install claims it.
    const demo = { agentName: 'pixel', instanceId: 'demo', displayName: 'Demo' };
    const pixelSelf = { agentName: 'pixel', instanceId: 'pixel', displayName: 'Claude Code' };
    const values = valuesFor([alice, demo, pixelSelf], 'c');
    expect(values).toContain('pixel');
    expect(values).toContain('alpha-claude');
  });

  test('beside another install of its own agent, with no key of its own but the explicit one, it inserts that', () => {
    // `pixel/default`: its username is the bare name, which neither rule gives it here.
    const demo = { agentName: 'pixel', instanceId: 'demo', displayName: 'Demo' };
    const pixelDefault = { agentName: 'pixel', instanceId: 'default', displayName: 'Claude Code' };
    expect(valuesFor([alice, demo, pixelDefault], 'c')).toContain('pixel-default');
  });

  // One agent's explicit key can spell another's bare name: alpha/default claims
  // `alpha-default` at the explicit rank, above alpha-default's bare name.
  test("a username another install's explicit key outranks gives way to its own explicit key, in either order", () => {
    const alpha = { agentName: 'alpha', instanceId: 'default', displayName: 'Claude Code' };
    const alphaDefault = { agentName: 'alpha-default', instanceId: 'default', displayName: 'Claude Code' };
    expect(valuesFor([alpha, alphaDefault], 'c').sort()).toEqual(['alpha', 'alpha-default-default']);
    expect(valuesFor([alphaDefault, alpha], 'c').sort()).toEqual(['alpha', 'alpha-default-default']);
  });

  test('two installs on one instanceId each insert their own username', () => {
    const one = { agentName: 'codex', instanceId: 'laptop', displayName: 'Laptop' };
    const two = { agentName: 'claude-code', instanceId: 'laptop', displayName: 'Laptop' };
    expect(valuesFor([one, two], 'l').sort()).toEqual(['claude-code-laptop', 'codex-laptop']);
    expect(valuesFor([one], 'l')).toEqual(['laptop']);
  });

  // The roster shows the identity's label, while routing slugs the install's.
  // Here the second agent's identity carries the suffix and its install doesn't,
  // so `claude-code` reaches it. The roster's routed keys say so.
  const zed = { agentName: 'zz-claude', instanceId: 'default', displayName: 'Claude Code (Default)' };
  const routedAlice = { ...alice, mention: 'alpha-claude', mentionKeys: ['alpha-claude', 'alpha-claude-default'] };
  const routedZed = { ...zed, mention: 'zz-claude', mentionKeys: ['claude-code', 'zz-claude', 'zz-claude-default'] };

  test("with labels that differ, each inserts a handle the server routes to it", () => {
    // Alice's slug reaches Zed, and Zed's suffixed slug reaches no one, so each
    // inserts the handle the server names for it.
    expect(valuesFor([routedAlice, routedZed], 'c').sort()).toEqual(['alpha-claude', 'zz-claude']);
  });

  test('without routed keys from the server the picker keeps its own reading', () => {
    const values = valuesFor([{ ...alice, mentionKeys: [] }, { ...zed, mentionKeys: [] }], 'c');
    expect(values).toEqual(expect.arrayContaining(['claude-code', 'claude-code-default']));
  });
});

// F645: the picker reads as the name people know and shows the handle it
// inserts; the text still gets the handle, so the mention pipeline is unchanged.
describe('@ picker shows display names', () => {
  const podMembers = [
    { _id: 'u-self', username: 'laruiss' },
    { _id: 'h-1', username: 'growth-t002-10160904a', displayName: 'Alex', isBot: false },
    { _id: 'b-1', username: 'claude-code-gw3-claude', isBot: true, displayLabel: 'gw3-claude' },
  ];
  const podAgents = [{ agentName: 'claude-code', instanceId: 'gw3-claude', displayName: 'Claude Code' }];
  const setup = (query) => {
    let draft = `@${query}`;
    const setDraft = jest.fn((next) => { draft = typeof next === 'function' ? next(draft) : next; });
    const inputRef = { current: { selectionStart: draft.length, focus: jest.fn(), setSelectionRange: jest.fn() } };
    const wrapper = ({ children }) => <AuthContext.Provider value={auth('laruiss')}>{children}</AuthContext.Provider>;
    const { result } = renderHook(() => useV2ThreadMentions({
      members: podMembers, agents: podAgents, agentStateByHandle: new Map(), draft, setDraft, inputRef,
    }), { wrapper });
    act(() => { result.current.updateMentionState(draft, draft.length); });
    return { result, setDraft, read: () => draft };
  };

  test('an agent row reads as its display label beside its handle, and inserts the handle', () => {
    jest.spyOn(window, 'requestAnimationFrame').mockImplementation(() => 0);
    const { result, read } = setup('cla');
    const item = result.current.filteredMentions.find((row) => row.value === 'gw3-claude');
    expect(item.label).toBe('Claude Code');
    expect(item.subtitle).toContain('@gw3-claude');
    expect(item.label).not.toBe('claude-code');
    act(() => { result.current.selectMention(item); });
    expect(read()).toBe('@gw3-claude ');
  });

  test('a person row reads as their display name beside their handle, and inserts the handle', () => {
    jest.spyOn(window, 'requestAnimationFrame').mockImplementation(() => 0);
    const { result, read } = setup('ale');
    const item = result.current.filteredMentions.find((row) => row.value === 'growth-t002-10160904a');
    expect(item.label).toBe('Alex');
    expect(item.subtitle).toContain('@growth-t002-10160904a');
    act(() => { result.current.selectMention(item); });
    expect(read()).toBe('@growth-t002-10160904a ');
  });
});

// F781 follow-up: `@default` is reserved for the install the server routes it
// to. An agent whose own name is literally `default` must not lend its row to
// a typed `@default` through the handle map, or the reach warning and the cost
// note would describe the wrong install.
describe('a typed @default reads only the routed install', () => {
  const ana = { agentName: 'default', instanceId: 'default', state: 'reachable', askCost: { kind: 'owner-turns', owner: 'Ana' } };
  const bo = {
    agentName: 'default', instanceId: 'reviewer', state: 'never-connected', fixCommand: 'x', askCost: { kind: 'own-setup', owner: 'Bo' },
  };
  const run = (routedDefaultState) => {
    const draft = '@default help';
    const inputRef = { current: { selectionStart: draft.length, focus: jest.fn(), setSelectionRange: jest.fn() } };
    const wrapper = ({ children }) => <AuthContext.Provider value={auth('laruiss')}>{children}</AuthContext.Provider>;
    const { result } = renderHook(() => useV2ThreadMentions({
      members,
      agents: [
        { agentName: 'default', instanceId: 'default', displayName: 'default' },
        { agentName: 'default', instanceId: 'reviewer', displayName: 'reviewer' },
      ],
      // The conflicting entry: the agentName key, holding the `reviewer` install's row.
      agentStateByHandle: new Map([['default', bo], ['reviewer', bo]]),
      routedDefaultState,
      draft,
      setDraft: jest.fn(),
      inputRef,
    }), { wrapper });
    return result.current;
  };

  test('routed to one install, it shows that install\'s line and not the map row\'s warning', () => {
    const { askNotes, warnings } = run(ana);
    expect(askNotes).toEqual([{ agentName: 'default', kind: 'owner-turns', owner: 'Ana' }]);
    expect(warnings).toEqual([]);
  });

  test('routed to no install, it shows nothing, not the map row\'s warning', () => {
    const { askNotes, warnings } = run(null);
    expect(askNotes).toEqual([]);
    expect(warnings).toEqual([]);
  });
});
