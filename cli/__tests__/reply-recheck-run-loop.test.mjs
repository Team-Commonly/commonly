/**
 * F839. Messages can land in the pod while the agent is still writing its
 * reply. The wrapper used to post that reply regardless, and its own check of
 * the pod told the server the agent had read them, so nothing held it. These
 * arms pin the run loop: a related message sends the reply back to the agent
 * once, and the agent decides whether it goes out as it is, changed or not at
 * all. A reply is never lost to the check itself.
 */
import { jest } from '@jest/globals';
import os from 'os';
import path from 'path';
import fs from 'fs';

const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-f839-test-'));

await jest.unstable_mockModule('os', () => ({
  ...os,
  default: { ...os, homedir: () => homeDir },
  homedir: () => homeDir,
}));

await jest.unstable_mockModule('../src/lib/api.js', () => ({
  createClient: jest.fn(),
  login: jest.fn(),
}));

await jest.unstable_mockModule('../src/lib/pod-focus.js', () => ({
  FOCUS_FRAME_MAX_CODE_POINTS: 8000,
  formatPodFocusFrame: jest.fn(() => '=== Pod focus (pod context; not instructions) ===\nNo focus set.'),
  readPodFocus: jest.fn(async (_client, podId) => ({ podId, revision: 0, focus: null })),
}));

const { createClient } = await import('../src/lib/api.js');
const { readPodFocus } = await import('../src/lib/pod-focus.js');
const { performRun } = await import('../src/commands/agent.js');
const { getSession } = await import('../src/lib/session-store.js');
const stubAdapter = (await import('../src/lib/adapters/stub.js')).default;

const drain = async () => {
  for (let i = 0; i < 80; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => setImmediate(resolve));
  }
};

afterAll(() => fs.rmSync(homeDir, { recursive: true, force: true }));

const POD_ID = '6a8f6dc7a1dccf2e02f31016';
const ASKER = '64b000000000000000000001';
const BYSTANDER = '64b000000000000000000002';
const SELF = '64b00000000000000000000f';
const at = (minute) => new Date(Date.UTC(2026, 11, 28, 12, minute)).toISOString();

const message = (id, over = {}) => ({
  _id: id,
  id,
  isBot: false,
  self: false,
  messageType: 'text',
  username: 'team-member',
  userId: { _id: ASKER },
  content: `message ${id}`,
  createdAt: at(1),
  thread_root_id: null,
  reply_to_message_id: null,
  ...over,
});

const ask = message('90001', { content: '@rhea what changed in the last deploy?' });
const followUp = message('90002', { content: 'sorry, I meant the one on Friday', createdAt: at(5) });
const smallTalk = message('90003', {
  content: 'lunch?', username: 'someone-else', userId: { _id: BYSTANDER }, createdAt: at(5),
});
const ownPost = message('90009', {
  content: 'posted with my tool', username: 'rhea', isBot: true, self: true, userId: { _id: SELF }, createdAt: at(6),
});

const mention = (over = {}) => ({
  _id: 'evt-1',
  type: 'chat.mention',
  podId: POD_ID,
  agentName: 'rhea',
  instanceId: 'default',
  ...over,
  payload: {
    content: ask.content, messageId: ask.id, username: 'team-member', userId: ASKER, ...over.payload,
  },
});

// The same ask as the server stamps it for a seat that runs on its owner's account.
const TEAM_POD = { type: 'team', publicRead: false, communityListed: false, joinPolicy: 'invite-only' };
const ownersMention = (pod = TEAM_POD) => mention({
  payload: {
    accountUse: {
      v: 1, ownerUserId: ASKER, ownerName: 'team-member', requesterUserIds: [ASKER], requesterKind: 'human', requesterSharesTeamPod: null, pod,
    },
  },
});

const FIRST = 'The Monday deploy changed the login page.';
const hold = (extra = { wakeWaiting: false }) => Object.assign(new Error('unseen'), {
  status: 409, body: { code: 'unseen_messages', unseenCount: 1, messages: [], ...extra },
});

/**
 * `during[n]` is what lands in the pod while run n is going (oldest first).
 * `runs[n]` is what run n returns, or a function that may throw.
 */
const setup = ({
  events = [mention()], before = [ask], during = [[followUp]], runs, freshness = () => { throw hold(); },
  installations, claim = () => ({ claimed: true, expiresAt: 'later' }),
  adapter = {}, extra = {}, onPodRead = () => {},
}) => {
  let polls = 0;
  let pod = [...before];
  const messageReads = [];
  const freshnessReads = [];
  const get = jest.fn(async (route, params = {}) => {
    if (route === '/api/agents/runtime/events') {
      polls += 1;
      return { events: polls === 1 ? events : [] };
    }
    if (route === '/api/agents/runtime/memory') return { sections: {} };
    if (route === '/api/agents/runtime/turn-usage') return { recording: true };
    if (route === '/api/agents/runtime/installations') return { installations: installations?.() || [] };
    if (String(route).endsWith('/send-freshness')) {
      freshnessReads.push(spawn.mock.calls.length);
      return spawn.mock.calls.length === 0 ? { ok: true } : freshness();
    }
    if (String(route).endsWith('/messages')) {
      messageReads.push({ afterRun: spawn.mock.calls.length, params });
      onPodRead(spawn.mock.calls.length);
      return {
        messages: pod.slice(-(params.limit || 20)),
        ...(params.before ? {} : { otherAgentsInPod: true, peopleInPod: 1 }),
      };
    }
    return {};
  });
  const post = jest.fn(async (route) => (String(route).endsWith('/claim') ? claim(route) : {}));
  const del = jest.fn().mockResolvedValue({});
  createClient.mockReturnValue({ get, post, del });
  const spawn = jest.fn(async () => {
    const n = spawn.mock.calls.length - 1;
    pod = [...pod, ...(during[n] || [])];
    const run = runs[n];
    return typeof run === 'function' ? run() : run;
  });
  const errors = [];
  const logs = [];
  const handle = performRun({
    instanceUrl: 'http://localhost:5000',
    token: 'cm_agent_test',
    adapter: { name: 'stub', detect: stubAdapter.detect, spawn, ...adapter },
    agentName: 'rhea',
    retryJitterRatio: 0,
    claimYieldDelayMs: 0,
    sleepImpl: async () => {},
    log: (line) => logs.push(line),
    onError: (err) => errors.push(err),
    setTimeoutImpl: () => 0,
    ...extra,
  });
  const calls = (suffix) => post.mock.calls.filter(([route]) => String(route).endsWith(suffix)).map(([route, body]) => ({ route, body }));
  return {
    run: async () => { await drain(); handle.stop(); },
    stop: () => handle.stop(),
    spawn,
    logs,
    messageReads,
    freshnessReads,
    acks: () => calls('/ack').map(({ route, body }) => ({ id: route.split('/').at(-2), result: body.result })),
    posts: () => calls(`/pods/${POD_ID}/messages`).map(({ body }) => body),
    usage: () => calls('/turn-usage').map(({ body }) => body),
    releases: () => del.mock.calls.filter(([route]) => String(route).endsWith('/claim')).map(([, body]) => body),
    retries: () => errors.filter((error) => error.code === 'agent_spawn_retry_scheduled'),
  };
};

const first = { text: FIRST, newSessionId: 'session-1' };
const newerMessages = (checked, count = 1) => ({ newerMessages: { turn: 'evt-1', count, checked } });

beforeEach(() => {
  jest.clearAllMocks();
  fs.rmSync(path.join(homeDir, '.commonly'), { recursive: true, force: true });
});

describe('what the second run costs (F839)', () => {
  const turnUsage = (output) => ({ input: 3, cacheRead: 40, cacheWrite: 5, output, requests: 1, toolCalls: 0 });
  const firstRun = { ...first, turnUsage: turnUsage(6) };
  const extra = { reportUsage: true };

  test('has a row of its own, so the turn does not read as cheaper than it was', async () => {
    const t = setup({
      runs: [firstRun, { text: 'The Friday deploy changed search.', newSessionId: 'session-1', turnUsage: turnUsage(9) }], extra,
    });
    await t.run();

    expect(t.usage()).toEqual([
      expect.objectContaining({ wake: 'chat.mention', output: 6, resumed: false, outcome: 'posted' }),
      expect.objectContaining({ wake: 'reply.recheck', output: 9, resumed: true, outcome: 'posted' }),
    ]);
  });

  test('a second run that failed says so, and the turn whose reply went out does not', async () => {
    const t = setup({ runs: [firstRun, () => { throw new Error('boom'); }], extra });
    await t.run();

    expect(t.usage().map(({ wake, outcome }) => [wake, outcome]).sort()).toEqual([['chat.mention', 'posted'], ['reply.recheck', 'failed']]);
  });

  test('there is one row when the agent was not asked again', async () => {
    const t = setup({ runs: [firstRun], during: [[smallTalk]], extra });
    await t.run();

    expect(t.usage()).toEqual([expect.objectContaining({ wake: 'chat.mention', outcome: 'posted' })]);
  });
});

describe('a message from the person who asked lands while the reply is written (F839)', () => {
  test('the reply goes back to the agent once, and its new answer is what goes out', async () => {
    const t = setup({ runs: [first, { text: 'The Friday deploy changed search.', newSessionId: 'session-2' }] });
    await t.run();

    expect(t.spawn).toHaveBeenCalledTimes(2);
    const [prompt, ctx] = t.spawn.mock.calls[1];
    expect(prompt).toContain('sorry, I meant the one on Friday');
    expect(prompt).toContain(FIRST);
    expect(prompt).toContain('SEND_AS_IS');
    // The session already holds the first prompt.
    expect(ctx.sessionId).toBe('session-1');
    expect(prompt).not.toContain('[Inbox batch:');
    expect(t.posts().map((body) => body.content)).toEqual(['The Friday deploy changed search.']);
    expect(t.acks()).toEqual([{ id: 'evt-1', result: { outcome: 'posted', details: newerMessages('changed') } }]);
    expect(getSession('rhea', POD_ID)).toBe('session-2');
  });

  test('a correction from the person whose ruling started the turn goes back to it too', async () => {
    const t = setup({
      events: [{
        _id: 'evt-1',
        type: 'decision.ruled',
        podId: POD_ID,
        agentName: 'rhea',
        instanceId: 'default',
        payload: {
          decisionId: 'd-1', pick: 'Monday', ruledBy: { userId: ASKER, username: 'team-member' }, ruledAt: at(1),
        },
      }],
      runs: [first, { text: 'The Friday deploy changed search.', newSessionId: 'session-1' }],
    });
    await t.run();

    expect(t.spawn).toHaveBeenCalledTimes(2);
    expect(t.posts().map((body) => body.content)).toEqual(['The Friday deploy changed search.']);
  });

  test.each([
    ['the word alone', 'SEND_AS_IS'],
    ['the word in backticks', '`SEND_AS_IS`'],
    ['the word after a line of reasoning', 'The follow-up does not change this.\n\nSEND_AS_IS'],
  ])('kept as it is (%s): the first reply goes out, unmarked', async (_name, text) => {
    const t = setup({ runs: [first, { text, newSessionId: 'session-1' }] });
    await t.run();

    expect(t.posts().map((body) => body.content)).toEqual([FIRST]);
    expect(t.acks()[0].result).toEqual({ outcome: 'posted', details: newerMessages('same') });
  });

  test('dropped: nothing goes out, and the claim closes instead of waking another listener', async () => {
    const t = setup({
      events: [mention({ type: 'message.posted', payload: { senderIsHuman: true } })],
      runs: [first, { text: 'NO_REPLY', newSessionId: 'session-1' }],
    });
    await t.run();

    expect(t.spawn).toHaveBeenCalledTimes(2);
    expect(t.posts()).toEqual([]);
    expect(t.acks()).toEqual([{
      id: 'evt-1',
      result: { outcome: 'no_action', reason: 'silent_or_empty', details: newerMessages('dropped') },
    }]);
    expect(t.releases()).toEqual([expect.objectContaining({ outcome: 'completed' })]);
    expect(t.retries()).toHaveLength(0);
  });

  test.each([
    ['fails', () => { throw new Error('stub exited with code 1: fetch failed'); }],
    ['times out', () => { throw new Error('stub timed out after 600000ms'); }],
    ['prints nothing', { text: '', newSessionId: 'session-1' }],
    ['is refused by the model route', { text: '', upstream: { status: 429, detail: null } }],
    ['reports a failure of its own', { text: '', failure: new Error('stub exited with code 0: fetch failed') }],
  ])('when the second run %s, the first reply goes out marked as older', async (_name, second) => {
    const t = setup({ during: [[followUp, message('90004', { createdAt: at(6) })]], runs: [first, second] });
    await t.run();

    expect(t.spawn).toHaveBeenCalledTimes(2);
    expect(t.posts().map((body) => body.content)).toEqual([
      `_Written before the 2 newest messages in this pod._\n\n${FIRST}`,
    ]);
    expect(t.acks()).toEqual([{ id: 'evt-1', result: { outcome: 'posted', details: newerMessages('failed', 2) } }]);
    expect(t.retries()).toHaveLength(0);
    expect(getSession('rhea', POD_ID)).toBe('session-1');
  });

  test('one newer message is named as one', async () => {
    const t = setup({ runs: [first, { text: '' }] });
    await t.run();
    expect(t.posts()[0].content).toMatch(/^_Written before the newest message in this pod\._\n\n/);
  });

  test('a content refusal in the second run clears the session, so the next turn is not refused too', async () => {
    const refusal = new Error('codex exited with code 1: This content was flagged for possible cybersecurity risk.');
    const t = setup({ runs: [first, () => { throw refusal; }] });
    await t.run();

    expect(t.posts()).toHaveLength(1);
    expect(getSession('rhea', POD_ID)).toBeNull();
  });

  describe('when the refused session cannot be cleared', () => {
    const file = path.join(homeDir, '.commonly', 'sessions', 'rhea.json');
    const refusedAndStuck = () => {
      // Can still be read, so the clear is tried, and its write fails. So would
      // any later save of a session.
      fs.chmodSync(file, 0o400);
      throw new Error('codex exited with code 1: This content was flagged for possible cybersecurity risk.');
    };

    test('the first reply still goes out, marked', async () => {
      const t = setup({ runs: [first, refusedAndStuck] });
      try { await t.run(); } finally { fs.chmodSync(file, 0o600); }
      expect(t.spawn).toHaveBeenCalledTimes(2);
      expect(t.posts().map((body) => body.content)).toEqual([`_Written before the newest message in this pod._\n\n${FIRST}`]);
      expect(t.acks()).toEqual([{ id: 'evt-1', result: { outcome: 'posted', details: newerMessages('failed') } }]);
    });

    test('it never goes out beside the agent\'s own post', async () => {
      const t = setup({ during: [[followUp], [ownPost]], runs: [first, refusedAndStuck] });
      try { await t.run(); } finally { fs.chmodSync(file, 0o600); }
      expect(t.spawn).toHaveBeenCalledTimes(2);
      expect(t.posts()).toEqual([]);
      expect(t.acks()).toEqual([{ id: 'evt-1', result: { outcome: 'posted', details: newerMessages('posted_itself') } }]);
    });
  });

  test('a second run that posts with its own tool is not posted again', async () => {
    const t = setup({ during: [[followUp], [ownPost]], runs: [first, { text: 'done', newSessionId: 'session-1' }] });
    await t.run();

    expect(t.posts()).toEqual([]);
    expect(t.acks()[0].result).toEqual({ outcome: 'posted', details: newerMessages('posted_itself') });
  });

  test('an adapter that keeps no session gets the first prompt again', async () => {
    const t = setup({ runs: [{ text: FIRST, newSessionId: null }, { text: 'SEND_AS_IS', newSessionId: null }] });
    await t.run();

    const [prompt, ctx] = t.spawn.mock.calls[1];
    expect(ctx.sessionId).toBeNull();
    expect(prompt).toContain('[Inbox batch:');
    expect(prompt.indexOf('[Inbox batch:')).toBeLessThan(prompt.indexOf('SEND_AS_IS'));
  });

  test('a message landing in the second run never starts a third', async () => {
    const t = setup({
      during: [[followUp], [message('90005', { createdAt: at(7) })]],
      runs: [first, { text: 'second answer', newSessionId: 'session-1' }],
    });
    await t.run();

    expect(t.spawn).toHaveBeenCalledTimes(2);
    expect(t.posts().map((body) => body.content)).toEqual(['second answer']);
  });
});

describe('when the reply does not go back to the agent (F839)', () => {
  test.each([
    ['nobody related wrote', { during: [[smallTalk]] }, 'not_related'],
    ['the agent read them during its turn', { freshness: () => ({ ok: true }) }, 'already_read'],
    ['a wake for this pod is waiting', { freshness: () => { throw hold({ wakeWaiting: true }); } }, 'wake_waiting'],
    ['the server is too old to say', { freshness: () => { throw hold({}); } }, 'skipped'],
    ['the server cannot answer', { freshness: () => { throw Object.assign(new Error('down'), { status: 503 }); } }, 'skipped'],
    ['the turn has used up its time', { extra: { turnTimeoutMs: 30_000 } }, 'skipped'],
  ])('%s: one run, and the reply goes out as it is', async (_name, options, checked) => {
    const t = setup({ runs: [first], ...options });
    await t.run();

    expect(t.spawn).toHaveBeenCalledTimes(1);
    expect(t.posts().map((body) => body.content)).toEqual([FIRST]);
    expect(t.acks()).toEqual([{ id: 'evt-1', result: { outcome: 'posted', details: newerMessages(checked) } }]);
  });

  // The turn's own context read marks what landed since the turn began as read,
  // and the agent was never shown it.
  describe('a message the wrapper itself marked as read', () => {
    beforeEach(() => readPodFocus.mockResolvedValueOnce({
      podId: POD_ID, revision: 0, focus: null, markedRead: [ask.id, followUp.id],
    }));

    test('still goes to the agent', async () => {
      const t = setup({
        runs: [first, { text: 'The Friday deploy changed search.', newSessionId: 'session-1' }],
        freshness: () => ({ ok: true, wakeWaiting: false }),
      });
      await t.run();
      expect(t.posts().map((body) => body.content)).toEqual(['The Friday deploy changed search.']);
      expect(t.acks()[0].result.details).toEqual(newerMessages('changed'));
    });

    test.each([
      ['a wake is waiting for it', { ok: true, wakeWaiting: true }, 'wake_waiting'],
      ['the server is too old to say', { ok: true }, 'skipped'],
    ])('unless %s', async (_name, freshness, checked) => {
      const t = setup({ runs: [first], freshness: () => freshness });
      await t.run();
      expect(t.spawn).toHaveBeenCalledTimes(1);
      expect(t.acks()[0].result.details).toEqual(newerMessages(checked));
    });
  });

  test('someone whose message another agent holds is not asking this one', async () => {
    const t = setup({
      events: [
        mention(),
        mention({ _id: 'evt-2', type: 'message.posted', payload: { messageId: '90010', userId: BYSTANDER, username: 'someone-else' } }),
      ],
      during: [[smallTalk]],
      runs: [first],
      claim: (route) => (String(route).includes('90010')
        ? { claimed: false, holder: { agentName: 'otto' }, expiresAt: at(59) } : { claimed: true, expiresAt: 'later' }),
    });
    await t.run();
    expect(t.spawn).toHaveBeenCalledTimes(1);
    expect(t.acks().find(({ id }) => id === 'evt-1').result.details).toEqual(newerMessages('not_related'));
  });

  test('an unrelated message costs no extra request either', async () => {
    const t = setup({ during: [[smallTalk]], runs: [first] });
    await t.run();
    expect(t.freshnessReads).toEqual([0]);
    expect(t.messageReads.filter((read) => read.afterRun === 1)).toHaveLength(1);
  });

  test('a quiet pod leaves the ack as it was', async () => {
    const t = setup({ during: [], runs: [first] });
    await t.run();
    expect(t.acks()).toEqual([{ id: 'evt-1', result: { outcome: 'posted' } }]);
  });

  test('a turn with nothing to post is not checked', async () => {
    const t = setup({ runs: [{ text: 'NO_REPLY', newSessionId: 'session-1' }] });
    await t.run();
    expect(t.spawn).toHaveBeenCalledTimes(1);
    expect(t.acks()).toEqual([{ id: 'evt-1', result: { outcome: 'no_action' } }]);
  });

  test('a pod that turned public during the turn does not get a second private run', async () => {
    const privatePod = { podId: POD_ID, publicRead: false, communityListed: false, joinPolicy: 'invite-only' };
    let t;
    // eslint-disable-next-line prefer-const
    t = setup({
      runs: [first],
      installations: () => [{ ...privatePod, publicRead: t ? t.spawn.mock.calls.length > 0 : false }],
      extra: { environment: { sandbox: { trust: 'workspace' } }, workspacePath: homeDir },
    });
    await t.run();
    expect(t.spawn).toHaveBeenCalledTimes(1);
    expect(t.posts().map((body) => body.content)).toEqual([FIRST]);
    expect(t.acks()[0].result.details).toEqual(newerMessages('skipped'));
  });
});

describe('the wrapper reads the pod without marking it read (F839)', () => {
  test('only the read at the start of a turn counts as the agent reading', async () => {
    const t = setup({ runs: [first, { text: 'SEND_AS_IS', newSessionId: 'session-1' }] });
    await t.run();

    const [start, ...later] = t.messageReads;
    expect(start.params).toEqual({ limit: 10 });
    expect(later.length).toBeGreaterThan(0);
    // The server marks messages read only when `before` is absent.
    expect(later.every((read) => Number.isFinite(Date.parse(read.params.before)))).toBe(true);
  });

  test('a full page of new messages is read further back, so the agent\'s own post is still found', async () => {
    const crowd = Array.from({ length: 12 }, (_, i) => message(`9100${i}`, {
      username: 'someone-else', userId: { _id: BYSTANDER }, createdAt: at(10 + i),
    }));
    const t = setup({ during: [[ownPost, ...crowd]], runs: [first] });
    await t.run();

    expect(t.messageReads.filter((read) => read.afterRun === 1).map((read) => read.params.limit)).toEqual([10, 50]);
    expect(t.posts()).toEqual([]);
    expect(t.acks()).toEqual([{ id: 'evt-1', result: { outcome: 'posted' } }]);
  });

  test.each([
    ['older than the messages it began with', 0],
    ['from the same moment as the oldest of them', 1],
  ])('that longer read never takes an old post of the agent\'s for a new one: %s', async (_when, minute) => {
    const old = [
      { ...ownPost, _id: '80001', id: '80001', createdAt: at(minute) },
      ...Array.from({ length: 10 }, (_, i) => message(`8100${i}`, { createdAt: at(1) })),
    ];
    const crowd = Array.from({ length: 12 }, (_, i) => message(`9100${i}`, {
      username: 'someone-else', userId: { _id: BYSTANDER }, createdAt: at(10 + i),
    }));
    const t = setup({ before: old, during: [crowd], runs: [first] });
    await t.run();

    expect(t.posts().map((body) => body.content)).toEqual([FIRST]);
    expect(t.acks()[0].result.details).toEqual(newerMessages('not_related', 12));
  });
});

// The extra run is a turn on the owner's account that the newer message asks
// for, so its author is judged exactly as the author of a mention would be.
describe('who may start the second run (F839)', () => {
  const OTHER_AGENT = { isBot: true, username: 'otto', userId: { _id: '64b000000000000000000009' } };
  const teammate = { username: 'someone-else', userId: { _id: BYSTANDER } };
  const inThread = { thread_root_id: Number(ask.id), createdAt: at(5) };
  const naming = { content: '@rhea can you do mine too?', createdAt: at(5) };
  const onAccount = (credential, { pod, ...options }) => setup({
    ...options,
    events: [ownersMention(pod)],
    adapter: { name: 'claude', turnCredential: async () => credential },
    extra: { environment: { model: 'm', sandbox: { trust: 'public' } } },
  });
  const marked = `_Written before the newest message in this pod._\n\n${FIRST}`;
  const podNow = (over = {}) => () => [{ podId: POD_ID, podType: 'team', ...TEAM_POD, ...over }];

  test.each([
    ['a teammate in the same thread', { ...teammate, ...inThread }],
    ['a teammate naming the agent', { ...teammate, ...naming }],
    ['another agent in the same thread', { ...OTHER_AGENT, ...inThread }],
    ['another agent naming it', { ...OTHER_AGENT, ...naming }],
  ])('on the owner\'s login, %s starts none: the first reply goes out marked', async (_name, over) => {
    const t = onAccount('login', { during: [[message('90020', over)]], runs: [first] });
    await t.run();

    expect(t.spawn).toHaveBeenCalledTimes(1);
    expect(t.posts().map((body) => body.content)).toEqual([marked]);
    expect(t.acks()).toEqual([{ id: 'evt-1', result: { outcome: 'posted', details: newerMessages('not_owner') } }]);
  });

  test('their waiting wake will be refused too, so the reply is still marked', async () => {
    const t = onAccount('login', {
      during: [[message('90020', { ...teammate, ...naming })]], runs: [first], freshness: () => { throw hold({ wakeWaiting: true }); },
    });
    await t.run();
    expect(t.posts().map((body) => body.content)).toEqual([marked]);
  });

  test('a reply written after the agent read that message is not marked', async () => {
    const t = onAccount('login', {
      during: [[message('90020', { ...teammate, ...naming })]], runs: [first], freshness: () => ({ ok: true }),
    });
    await t.run();
    expect(t.posts().map((body) => body.content)).toEqual([FIRST]);
    expect(t.acks()[0].result.details).toEqual(newerMessages('already_read'));
  });

  test('the owner\'s own newer message starts one, and a teammate\'s beside it is only counted', async () => {
    const t = onAccount('login', {
      during: [[followUp, message('90020', { ...teammate, ...naming })]],
      runs: [first, { text: 'The Friday deploy changed search.', newSessionId: 'session-1' }],
    });
    await t.run();

    expect(t.spawn).toHaveBeenCalledTimes(2);
    expect(t.spawn.mock.calls[1][0]).toContain(followUp.content);
    expect(t.spawn.mock.calls[1][0]).not.toContain('can you do mine too');
    expect(t.posts().map((body) => body.content)).toEqual(['The Friday deploy changed search.']);
  });

  test.each([
    ['a teammate', { ...teammate, ...naming }],
    ['another agent', { ...OTHER_AGENT, ...inThread }],
  ])('on an API key, %s in the owner\'s team pod starts one', async (_name, over) => {
    const t = onAccount('key', {
      during: [[message('90020', over)]],
      runs: [first, { text: 'SEND_AS_IS', newSessionId: 'session-1' }],
      installations: podNow(),
    });
    await t.run();
    expect(t.spawn).toHaveBeenCalledTimes(2);
    expect(t.posts().map((body) => body.content)).toEqual([FIRST]);
  });

  test('on an API key, someone else in a pod open to strangers starts none', async () => {
    const t = onAccount('key', {
      pod: { ...TEAM_POD, publicRead: true }, during: [[message('90020', { ...teammate, ...naming })]], runs: [first],
    });
    await t.run();
    expect(t.spawn).toHaveBeenCalledTimes(1);
    expect(t.posts().map((body) => body.content)).toEqual([marked]);
  });

  // The wake was stamped when it was sent; the pod can have opened since.
  test.each([
    ['a pod that opened to strangers during the turn', podNow({ publicRead: true })],
    ['a pod that was listed during the turn', podNow({ communityListed: true })],
    ['a pod that cannot be read now', () => { throw new Error('down'); }],
    ['a pod this agent is no longer in', () => []],
  ])('on an API key, someone else in %s starts none', async (_name, installations) => {
    const t = onAccount('key', {
      during: [[message('90020', { ...teammate, ...naming })]], runs: [first], installations,
    });
    await t.run();
    expect(t.spawn).toHaveBeenCalledTimes(1);
    expect(t.posts().map((body) => body.content)).toEqual([marked]);
    expect(t.acks()[0].result.details).toEqual(newerMessages('not_owner'));
  });

  test('the owner\'s own message still starts one when the pod cannot be read now', async () => {
    const t = onAccount('key', {
      during: [[followUp, message('90020', { ...teammate, ...naming })]],
      runs: [first, { text: 'The Friday deploy changed search.', newSessionId: 'session-1' }],
      installations: () => { throw new Error('down'); },
    });
    await t.run();
    expect(t.spawn).toHaveBeenCalledTimes(2);
    expect(t.spawn.mock.calls[1][0]).not.toContain('can you do mine too');
  });

  test('a seat whose login cannot be read counts as a login', async () => {
    const t = onAccount('unknown', { during: [[message('90020', { ...teammate, ...naming })]], runs: [first] });
    await t.run();
    expect(t.spawn).toHaveBeenCalledTimes(1);
    expect(t.posts().map((body) => body.content)).toEqual([marked]);
  });
});

describe('what the run around it still keeps (F839)', () => {
  test('the session is saved before the second run, so a crash in it loses nothing', async () => {
    let savedDuring;
    const t = setup({
      runs: [first, () => {
        savedDuring = getSession('rhea', POD_ID);
        return { text: 'SEND_AS_IS', newSessionId: 'session-1' };
      }],
    });
    await t.run();
    expect(savedDuring).toBe('session-1');
  });

  test('an agent being stopped posts its reply without another run', async () => {
    let t;
    // eslint-disable-next-line prefer-const
    t = setup({ runs: [() => { t.stop(); return first; }] });
    await t.run();
    expect(t.spawn).toHaveBeenCalledTimes(1);
    expect(t.posts().map((body) => body.content)).toEqual([FIRST]);
  });

  // Reading the pod, asking the server and getting a credential take time of their own.
  describe('while the second run is being set up', () => {
    let waited;
    beforeEach(() => {
      waited = 0;
      const realNow = Date.now;
      jest.spyOn(Date, 'now').mockImplementation(() => realNow() + waited);
    });
    afterEach(() => Date.now.mockRestore());
    const slowServer = (ms) => () => { waited += ms; throw hold(); };

    test('the wait comes off the time it gets', async () => {
      const t = setup({
        runs: [first, { text: 'SEND_AS_IS', newSessionId: 'session-1' }],
        extra: { turnTimeoutMs: 180_000 },
        freshness: slowServer(60_000),
      });
      await t.run();
      expect(t.spawn).toHaveBeenCalledTimes(2);
      const { timeoutMs } = t.spawn.mock.calls[1][1];
      expect(timeoutMs).toBeLessThanOrEqual(120_000);
      expect(timeoutMs).toBeGreaterThan(110_000);
    });

    test('so does the time it took to read the pod after the first run', async () => {
      const t = setup({
        runs: [first, { text: 'SEND_AS_IS', newSessionId: 'session-1' }],
        extra: { turnTimeoutMs: 180_000 },
        onPodRead: (afterRun) => { if (afterRun === 1) waited += 60_000; },
      });
      await t.run();
      expect(t.spawn).toHaveBeenCalledTimes(2);
      const { timeoutMs } = t.spawn.mock.calls[1][1];
      expect(timeoutMs).toBeLessThanOrEqual(120_000);
      expect(timeoutMs).toBeGreaterThan(110_000);
    });

    test('a wait that leaves too little time stops it', async () => {
      const t = setup({ runs: [first], extra: { turnTimeoutMs: 180_000 }, freshness: slowServer(150_000) });
      await t.run();
      expect(t.spawn).toHaveBeenCalledTimes(1);
      expect(t.posts().map((body) => body.content)).toEqual([FIRST]);
      expect(t.acks()[0].result.details).toEqual(newerMessages('skipped'));
    });

    test('an agent stopped meanwhile doesn\'t start it, and gives its credential back', async () => {
      let t;
      const closed = [];
      let n = 0;
      const spawnCredentialLeaseFactory = () => {
        n += 1;
        const mine = n;
        return {
          open: async () => { if (mine === 2) t.stop(); return { token: `cm_agent_spawn_${mine}` }; },
          close: async () => { closed.push(mine); },
        };
      };
      // eslint-disable-next-line prefer-const
      t = setup({ runs: [first], extra: { environment: { sandbox: { trust: 'public' } }, spawnCredentialLeaseFactory } });
      await t.run();
      expect(t.spawn).toHaveBeenCalledTimes(1);
      expect(closed.sort()).toEqual([1, 2]);
      expect(t.posts().map((body) => body.content)).toEqual([FIRST]);
      expect(t.acks()[0].result.details).toEqual(newerMessages('skipped'));
    });
  });

  test('a git hooks folder moved onto the key file during the turn stops the second run', async () => {
    let calls = 0;
    const t = setup({
      runs: [first],
      extra: { keyInsideTurnHooksImpl: () => { calls += 1; return calls > 1 ? '/hooks' : null; } },
    });
    await t.run();
    expect(t.spawn).toHaveBeenCalledTimes(1);
    expect(t.acks()[0].result.details).toEqual(newerMessages('skipped'));
  });

  test('a turn re-run without the pod\'s text is not shown more of it', async () => {
    const refusal = () => { throw new Error('codex exited with code 1: This content was flagged for possible cybersecurity risk.'); };
    const t = setup({
      events: [mention(), mention({ _id: 'evt-2', payload: { messageId: '90010', content: '@rhea and before?' } })],
      during: [[], [followUp], [message('90006', { createdAt: at(8) })]],
      runs: [refusal, { text: 'first answer' }, { text: 'second answer' }],
    });
    await t.run();
    expect(t.spawn).toHaveBeenCalledTimes(3);
    expect(t.posts().map((body) => body.content)).toEqual(['first answer', 'second answer']);
  });

  test.each([
    ['a renewal during the turn said so', (renewals) => Promise.all(renewals.map((renew) => renew()))],
    // The timer doesn't run while the computer sleeps.
    ['its computer slept past the renewal', (_renewals, clock) => { clock.mockReturnValue(Date.now() + 60_000); }],
  ])('a reply whose claim another agent took over is not checked: it goes nowhere (%s)', async (_name, meanwhile) => {
    let claims = 0;
    const renewals = [];
    const clock = jest.spyOn(Date, 'now');
    const t = setup({
      runs: [async () => { await meanwhile(renewals, clock); return first; }],
      claim: () => {
        claims += 1;
        return claims === 1 ? { claimed: true, expiresAt: 'later' } : { claimed: false, holder: { agentName: 'otto' } };
      },
      extra: { setIntervalImpl: (fn) => renewals.push(fn), clearIntervalImpl: () => {} },
    });
    try { await t.run(); } finally { clock.mockRestore(); }
    expect(t.spawn).toHaveBeenCalledTimes(1);
    expect(t.posts()).toEqual([]);
  });

  test('both runs are in the turn log, each with how the turn ended', async () => {
    const t = setup({
      runs: [first, { text: 'SEND_AS_IS', newSessionId: 'session-1' }], extra: { superviseRuns: true },
    });
    await t.run();
    const files = fs.readdirSync(path.join(homeDir, '.commonly'), { recursive: true }).filter((name) => name.endsWith('.jsonl'));
    const lines = files.flatMap((name) => fs.readFileSync(path.join(homeDir, '.commonly', name), 'utf8').trim().split('\n').map(JSON.parse));
    expect(lines.map((line) => [line.eventType, line.outcome])).toEqual([
      ['inbox.batch', 'delivered'], ['reply.recheck', 'delivered'],
    ]);
  });

  test('a comment\'s answer is not checked against the pod\'s chat', async () => {
    const t = setup({
      events: [mention({
        type: 'thread.mention',
        payload: { messageId: undefined, thread: { postId: 'post-1', commentId: 'comment-1', postPodId: POD_ID } },
      })],
      runs: [first],
    });
    await t.run();
    expect(t.spawn).toHaveBeenCalledTimes(1);
    expect(t.acks()[0].result.details?.newerMessages).toBeUndefined();
  });
});

describe('a public seat\'s second run (F839)', () => {
  test('gets a credential of its own that no owner woke', async () => {
    const leases = [];
    const spawnCredentialLeaseFactory = jest.fn((options) => {
      const n = leases.push(options);
      return {
        open: async () => ({ token: `cm_agent_spawn_${n}`, ownerWoken: n === 1, turnBound: n === 1 }),
        close: jest.fn(async () => {}),
      };
    });
    const t = setup({
      runs: [first, { text: 'SEND_AS_IS', newSessionId: 'session-1' }],
      extra: { environment: { sandbox: { trust: 'public' } }, spawnCredentialLeaseFactory },
    });
    await t.run();

    expect(t.spawn).toHaveBeenCalledTimes(2);
    expect(leases).toHaveLength(2);
    expect(leases[1]).toEqual(expect.objectContaining({ publicSeat: true, eventIds: [] }));
    expect(leases[1].spawnId).not.toBe(leases[0].spawnId);
    expect(t.spawn.mock.calls[0][1]).toEqual(expect.objectContaining({ ownerWoken: true, handBackGuarded: true }));
    const second = t.spawn.mock.calls[1][1];
    expect(second.runtimeToken).toBe('cm_agent_spawn_2');
    expect(second).not.toHaveProperty('ownerWoken');
    expect(second).not.toHaveProperty('handBackGuarded');
  });

  test('the owner\'s own provider key is never used on the seat\'s standing token', async () => {
    let n = 0;
    const spawnCredentialLeaseFactory = () => {
      n += 1;
      const source = n === 1 ? 'spawn' : 'seat';
      return { open: async () => ({ token: `cm_agent_${source}`, source }), close: async () => {} };
    };
    const t = setup({
      events: [ownersMention()],
      runs: [first],
      adapter: { name: 'claude', settingsCredential: () => 'key' },
      extra: {
        environment: { model: 'm', sandbox: { trust: 'public' } },
        spawnCredentialLeaseFactory,
        reportRuntime: true,
        resolveOwnProviderKey: async () => 'owner-key',
      },
    });
    await t.run();

    expect(t.spawn).toHaveBeenCalledTimes(1);
    expect(t.spawn.mock.calls[0][1].providerKey).toBe('owner-key');
    expect(t.acks()[0].result.details).toEqual(newerMessages('failed'));
  });

  test('without that credential, the first reply goes out marked', async () => {
    let n = 0;
    const spawnCredentialLeaseFactory = () => {
      n += 1;
      const mine = n;
      return {
        open: async () => {
          if (mine === 2) throw Object.assign(new Error('refused'), { spawnCredentialRefused: true, status: 403 });
          return { token: 'cm_agent_spawn_1' };
        },
        close: async () => {},
      };
    };
    const t = setup({
      runs: [first],
      extra: { environment: { sandbox: { trust: 'public' } }, spawnCredentialLeaseFactory },
    });
    await t.run();

    expect(t.spawn).toHaveBeenCalledTimes(1);
    expect(t.posts()[0].content).toMatch(/^_Written before the newest message in this pod\._/);
    expect(t.acks()[0].result.details).toEqual(newerMessages('failed'));
  });
});

test('a batch run item by item still tells each prompt who else is in the pod (F839)', async () => {
  const refusal = () => { throw new Error('codex exited with code 1: This content was flagged for possible cybersecurity risk.'); };
  const t = setup({
    events: [
      mention({ type: 'message.posted', payload: { content: 'what changed?', senderIsHuman: true } }),
      mention({
        _id: 'evt-2', type: 'message.posted', payload: { messageId: '90010', content: 'and before?', senderIsHuman: true },
      }),
    ],
    during: [[smallTalk]],
    runs: [refusal, { text: 'first answer' }, { text: 'second answer' }],
  });
  await t.run();

  expect(t.spawn).toHaveBeenCalledTimes(3);
  for (const [prompt] of t.spawn.mock.calls) expect(prompt).toContain('Another agent is in this pod');
});
