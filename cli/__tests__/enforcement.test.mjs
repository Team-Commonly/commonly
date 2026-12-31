/**
 * enforcement.test.mjs — ADR-018 D3, wrapper-side deterministic enforcement.
 *
 * Pure-unit coverage of cli/src/lib/enforcement.js:
 *  - classifyTrigger: dmKind first, snapshot isBot second, the kernel's stamp third, fail-open last
 *  - createCascadeGovernor: cap, human reset, decay, no double-count on retry
 *  - createClaimKeeper: win/lose/fail-open, renewal loss, release semantics
 *  - splitForChat: short passthrough, boundary preference, fences atomic,
 *    never cuts content
 *  - deliverChatReply: single/split/attach/attach-fallback modes, and the
 *    end-of-turn unseen-messages hold (TASK-535)
 *
 * The run-loop wiring of these pieces is covered in run-loop.test.mjs.
 */

import { jest } from '@jest/globals';
import {
  ADDRESSED_EVENT_TYPES,
  CASCADE_DEFAULTS,
  CASCADE_ENV_VARS,
  CLAIMABLE_EVENT_TYPES,
  DECISION_FORK_FRAME,
  MENTION_EVENT_TYPES,
  classifyTrigger,
  isPersonMention,
  createCascadeGovernor,
  createClaimHandicap,
  createClaimKeeper,
  peerHoldsFrame,
  resolveCascadeSettings,
  splitForChat,
  deliverChatReply,
  frameDecisionForkRule,
  pickAdmissionEntry,
  takesAddressedGrace,
} from '../src/lib/enforcement.js';

describe('decision-fork prompt rule', () => {
  // Three prose asks from the workspace artboard review. They are real forks
  // phrased as ordinary @-questions; each must enter the model prompt with
  // the durable-card instruction rather than relying on advisory tool text.
  test.each([
    'Is the decision card primary option cobalt or ink?',
    'Is the rail brand mark cobalt or ink?',
    'Does accent fill mean any cobalt background or only a ground-covering block?',
  ])('frames prose fork: %s', (proseAsk) => {
    const prompt = frameDecisionForkRule(proseAsk);
    expect(prompt).toContain(DECISION_FORK_FRAME);
    expect(prompt).toContain('MCP: commonly_request_decision');
    expect(prompt).toContain('include that person\'s real @handle when a specific person should rule');
    expect(prompt).toContain('do not duplicate the card with a prose @ask');
    expect(prompt).toContain(proseAsk);
  });
});

describe('isPersonMention', () => {
  test('is a person naming the seat in a pod, and nothing else', () => {
    expect(isPersonMention({ type: 'chat.mention', payload: {} }, 'human')).toBe(true);
    for (const trigger of ['agent', 'kernel', 'unknown']) {
      expect(isPersonMention({ type: 'chat.mention', payload: {} }, trigger)).toBe(false);
    }
    expect(isPersonMention({ type: 'chat.mention', payload: { dmKind: 'user-agent' } }, 'human')).toBe(false);
    expect(isPersonMention({ type: 'dm.message', payload: {} }, 'human')).toBe(false);
    expect(isPersonMention({ type: 'message.posted', payload: { addressed: true } }, 'human')).toBe(false);
    expect(isPersonMention({ type: 'heartbeat', payload: {} }, 'human')).toBe(false);
    // No turn carries this type: it isn't a prompt event.
    expect(isPersonMention({ type: 'thread.mention', payload: {} }, 'human')).toBe(false);
  });

  test.each(['welcomeWake', 'adjacentReply', 'implicitReply'])('%s is a person, but not a mention', (flag) => {
    expect(isPersonMention({ type: 'chat.mention', payload: { [flag]: true } }, 'human')).toBe(false);
  });
});

describe('classifyTrigger', () => {
  const event = (payload) => ({ type: 'chat.mention', payload });

  test('dmKind agent-agent → agent, user-agent → human, regardless of snapshot', () => {
    expect(classifyTrigger(event({ dmKind: 'agent-agent', messageId: 'm1' }), [])).toBe('agent');
    expect(classifyTrigger(event({ dmKind: 'user-agent', messageId: 'm1' }), [])).toBe('human');
  });

  // ADR-024 D1 board wakes carry `dmKind` and NO `messageId` — deliberately, so
  // every opted-in seat looks and the per-task claim CAS arbitrates
  // (taskEventService.ts:237). That backend comment is only safe because the
  // dmKind branches sit ABOVE the messageId check here. Move the messageId
  // check up, or add an early `if (!p.messageId) return 'unknown'`, and every
  // board wake classifies 'unknown' — which by design neither counts toward the
  // cascade cap nor resets it, so the cap silently stops engaging and the
  // 156-wake sweep this governor exists to bound comes back.
  //
  // The suite already asserted dmKind pricing and messageId fallback, but every
  // dmKind case supplied a messageId and every messageId case omitted dmKind —
  // so the one combination the backend actually emits was never exercised, and
  // both reorderings passed 107/107.
  test('prices by dmKind with NO messageId — the board-wake shape', () => {
    expect(classifyTrigger(event({ dmKind: 'agent-agent' }), [])).toBe('agent');
    expect(classifyTrigger(event({ dmKind: 'user-agent' }), [])).toBe('human');
  });

  test('falls back to the trigger message isBot flag from the snapshot', () => {
    const messages = [{ _id: 'm1', isBot: true }, { _id: 'm2', isBot: false }];
    expect(classifyTrigger(event({ messageId: 'm1' }), messages)).toBe('agent');
    expect(classifyTrigger(event({ messageId: 'm2' }), messages)).toBe('human');
  });

  test('unknown when the message is absent, unstamped, or there is no snapshot', () => {
    expect(classifyTrigger(event({ messageId: 'gone' }), [{ _id: 'm1', isBot: true }])).toBe('unknown');
    expect(classifyTrigger(event({ messageId: 'm1' }), [{ _id: 'm1' }])).toBe('unknown');
    expect(classifyTrigger(event({ messageId: 'm1' }), null)).toBe('unknown');
    expect(classifyTrigger(event({}), [{ _id: 'm1', isBot: true }])).toBe('unknown');
  });
});

describe('classifyTrigger — off the snapshot', () => {
  const event = (payload) => ({ type: 'message.posted', payload: { messageId: 'old', ...payload } });

  it('reads the kernel stamp when the snapshot has no such message', () => {
    expect(classifyTrigger(event({ senderIsHuman: true }), [{ _id: 'm1', isBot: true }])).toBe('human');
    expect(classifyTrigger(event({ senderIsHuman: false }), [{ _id: 'm1', isBot: false }])).toBe('agent');
  });

  it('reads the stamp when the snapshot failed or the row has no isBot', () => {
    expect(classifyTrigger(event({ senderIsHuman: false }), null)).toBe('agent');
    expect(classifyTrigger(event({ senderIsHuman: true }), [{ _id: 'old' }])).toBe('human');
  });

  it('a page of agent wakes past the snapshot is not all unknown', () => {
    const page = ['a', 'b', 'c'].map((messageId) => event({ messageId, senderIsHuman: false }));
    expect(page.map((entry) => classifyTrigger(entry, []))).toEqual(['agent', 'agent', 'agent']);
  });

  it('the snapshot wins where it names the author', () => {
    expect(classifyTrigger(event({ senderIsHuman: true }), [{ _id: 'old', isBot: true }])).toBe('agent');
  });

  it('a kernel wake and a DM keep their own verdict', () => {
    expect(classifyTrigger(event({ triggerAuthor: 'kernel', senderIsHuman: false }), [])).toBe('kernel');
    expect(classifyTrigger(event({ dmKind: 'user-agent', senderIsHuman: false }), [])).toBe('human');
  });

  it('reads the stamp on a mention, and on a wake that names no message', () => {
    expect(classifyTrigger({ type: 'chat.mention', payload: { messageId: 'old', senderIsHuman: true } }, []))
      .toBe('human');
    expect(classifyTrigger({ type: 'message.posted', payload: { senderIsHuman: false } }, [])).toBe('agent');
  });

  it('stays unknown without the stamp', () => {
    expect(classifyTrigger(event({}), [])).toBe('unknown');
  });
});

describe('classifyTrigger — a post comment (F225)', () => {
  // A comment is not a pod message, so no snapshot can name its author. The
  // kernel's stamp is the only evidence, and it wins over a snapshot miss.
  const comment = (payload) => ({ type: 'thread.mention', payload: { messageId: 'comment-1', ...payload } });

  it('reads the kernel stamp for a person and for an agent', () => {
    expect(classifyTrigger(comment({ senderIsHuman: true }), [])).toBe('human');
    expect(classifyTrigger(comment({ senderIsHuman: false }), [])).toBe('agent');
  });

  it('stays unknown without the stamp, so an older server stays neutral', () => {
    expect(classifyTrigger(comment({}), [])).toBe('unknown');
  });

  it('leaves the stamp on other event types to the snapshot', () => {
    const event = { type: 'message.posted', payload: { messageId: 'm1', senderIsHuman: true } };
    expect(classifyTrigger(event, [{ _id: 'm1', isBot: true }])).toBe('agent');
  });
});

describe('createCascadeGovernor', () => {
  test('admits agent-triggered turns up to the cap, then refuses', () => {
    const gov = createCascadeGovernor({ cap: 3 });
    for (let i = 0; i < 3; i += 1) {
      expect(gov.admit('pod-1', 'agent').allowed).toBe(true);
      gov.record('pod-1', 'agent');
    }
    const fourth = gov.admit('pod-1', 'agent');
    expect(fourth.allowed).toBe(false);
    expect(fourth.streak).toBe(3);
  });

  test('human and unknown triggers are always admitted, even at cap', () => {
    const gov = createCascadeGovernor({ cap: 1 });
    gov.record('pod-1', 'agent');
    expect(gov.admit('pod-1', 'agent').allowed).toBe(false);
    expect(gov.admit('pod-1', 'human').allowed).toBe(true);
    expect(gov.admit('pod-1', 'unknown').allowed).toBe(true);
  });

  test('a completed human-triggered turn resets the streak; unknown does not', () => {
    const gov = createCascadeGovernor({ cap: 1 });
    gov.record('pod-1', 'agent');
    gov.record('pod-1', 'unknown'); // neutral: no count, no reset
    expect(gov.admit('pod-1', 'agent').allowed).toBe(false);
    gov.record('pod-1', 'human');
    expect(gov.admit('pod-1', 'agent').allowed).toBe(true);
  });

  test('streaks are per pod', () => {
    const gov = createCascadeGovernor({ cap: 1 });
    gov.record('pod-1', 'agent');
    expect(gov.admit('pod-1', 'agent').allowed).toBe(false);
    expect(gov.admit('pod-2', 'agent').allowed).toBe(true);
  });

  test('the streak decays after resetMs so a damped pod recovers on its own', () => {
    let clock = 0;
    const gov = createCascadeGovernor({ cap: 1, resetMs: 1000, now: () => clock });
    gov.record('pod-1', 'agent');
    expect(gov.admit('pod-1', 'agent').allowed).toBe(false);
    clock = 1001;
    expect(gov.admit('pod-1', 'agent').allowed).toBe(true);
  });

  test('admit alone never increments — a redelivered failed spawn cannot burn the cap', () => {
    const gov = createCascadeGovernor({ cap: 2 });
    for (let i = 0; i < 10; i += 1) gov.admit('pod-1', 'agent');
    expect(gov.admit('pod-1', 'agent').allowed).toBe(true);
  });
});

// #989: the governor was documented as a static ceiling released by pod
// silence. It is neither. These pin the shape the docstring now claims, so a
// future edit that makes refusals record (or that shares state across pods)
// fails here instead of quietly re-arming the wrong mental model.
describe('classifyTrigger — the kernel branch (#1044)', () => {
  it('classifies a kernel-found wake as kernel, before any dmKind reading', () => {
    // triggerAuthor is the honest field (#1018) and wins where both appear.
    expect(classifyTrigger({ payload: { triggerAuthor: 'kernel' } }, [])).toBe('kernel');
    expect(classifyTrigger(
      { payload: { triggerAuthor: 'kernel', dmKind: 'agent-agent' } }, [],
    )).toBe('kernel');
  });

  it('a kernel wake neither counts toward the streak nor clears it', () => {
    // Priced as agent it silences seats exactly when the board is busiest;
    // priced as human it clears the brake on unrelated cascades. Neutral,
    // by design rather than by fallback.
    const gov = createCascadeGovernor({ cap: 1, addressedGrace: 0 });
    gov.record('pod', 'agent');
    expect(gov.admit('pod', 'agent', 'message.posted').allowed).toBe(false);

    gov.record('pod', 'kernel');
    // Still capped: the kernel turn did not reset the brake...
    expect(gov.admit('pod', 'agent', 'message.posted').allowed).toBe(false);
    // ...and the kernel wake itself is always admitted.
    expect(gov.admit('pod', 'kernel', 'message.posted').allowed).toBe(true);
  });

  it('an old-CLI payload shape (no triggerAuthor, no messageId) stays unknown-neutral', () => {
    // Graceful degradation: a fleet that predates the branch prices kernel
    // wakes as unknown, which is also neutral — never silencing.
    expect(classifyTrigger({ payload: { boardWake: true, content: 'x' } }, [])).toBe('unknown');
  });
});

describe('cascade governor — token-bucket shape', () => {
  // Mirrors the run loop: agent.js returns on a refusal WITHOUT calling
  // record(), so only admitted turns move `lastAgentTurnAt`.
  const admitsPerHour = (intervalMs, pods = ['pod-1']) => {
    let clock = 0;
    const gov = createCascadeGovernor({ now: () => clock });
    let admits = 0;
    for (let i = 0; clock <= 3600_000; i += 1) {
      const pod = pods[i % pods.length];
      if (gov.admit(pod, 'agent', 'message.posted').allowed) {
        admits += 1;
        gov.record(pod, 'agent');
      }
      clock += intervalMs;
    }
    return admits;
  };

  test('a capped seat self-releases every window however loud the pod is', () => {
    // cap 3 per 10-min window = 18/hr, and it does not climb as arrivals get
    // faster: the burst is absorbed, not admitted.
    expect(admitsPerHour(30_000)).toBe(18);
    expect(admitsPerHour(1_000)).toBe(18);
  });

  test('below saturation the arrival rate binds, not the cap', () => {
    expect(admitsPerHour(600_000)).toBe(6);
    expect(admitsPerHour(60_000)).toBe(15);
  });

  test('the ceiling is per pod — N pods hold N independent buckets', () => {
    expect(admitsPerHour(1_000, ['pod-1'])).toBe(18);
    expect(admitsPerHour(1_000, ['pod-1', 'pod-2'])).toBe(36);
    expect(admitsPerHour(1_000, ['pod-1', 'pod-2', 'pod-3'])).toBe(54);
  });
});

describe('cascade governor — addressed grace', () => {
  const burn = (gov, n, type) => {
    for (let i = 0; i < n; i += 1) {
      gov.admit('pod', 'agent', type);
      gov.record('pod', 'agent');
    }
  };

  it('refuses a broadcast at the cap but still admits a direct mention', () => {
    const gov = createCascadeGovernor({ cap: 3, addressedGrace: 2 });
    burn(gov, 3, 'message.posted');

    expect(gov.admit('pod', 'agent', 'message.posted').allowed).toBe(false);
    expect(gov.admit('pod', 'agent', 'chat.mention').allowed).toBe(true);
  });

  // F592: a task assigned to this seat is addressed to it by definition. In a
  // staging walk the assignee wake (message.posted, boardWake, wakeReason
  // assignee, dmKind agent-agent) arrived as the third agent-triggered turn and
  // was refused at the plain cap, so the assignee only ran on the kernel's
  // re-wake 5 min later. It now takes the addressed grace: still in the streak,
  // still bounded at cap + grace. Other board wakes stay broadcasts.
  it('gives the addressed grace to a board wake that assigns or hands this seat work, and only that', () => {
    const owned = (wakeReason) => ({
      boardWake: true, wakeReason, taskId: 'TASK-001', taskKind: 'created', dmKind: 'agent-agent',
    });
    const gov = createCascadeGovernor({ cap: 3, addressedGrace: 2 });
    burn(gov, 3, 'message.posted');

    const assignee = gov.admit('pod', 'agent', 'message.posted', owned('assignee'));
    expect(assignee).toMatchObject({ allowed: true, addressed: true, graceApplied: true });
    expect(gov.admit('pod', 'agent', 'message.posted', owned('claimant')).allowed).toBe(true);

    for (const reason of ['prevAssignee', 'prevClaimant', 'dependentAssignee', 'dependentClaimant']) {
      expect(gov.admit('pod', 'agent', 'message.posted', owned(reason))).toMatchObject({ allowed: false, addressed: false });
    }
    // A board wake the CLI can't classify (no reason, or one added later)
    // fails toward delivery: it takes the grace, still bounded.
    for (const reason of [undefined, 'someFutureReason']) {
      expect(gov.admit('pod', 'agent', 'message.posted', owned(reason))).toMatchObject({ allowed: true, addressed: true });
    }
    expect(gov.admit('pod', 'agent', 'message.posted', { wakeReason: 'assignee' }).allowed).toBe(false);

    // Bounded: the grace runs out like any other addressed event's.
    burn(gov, 2, 'message.posted');
    expect(gov.admit('pod', 'agent', 'message.posted', owned('assignee')).allowed).toBe(false);
  });

  // The inbox batch prices one admission for the whole page, on the entry it
  // picks here. An owned-work board wake in the page must be that entry, or a
  // sibling broadcast decides it and the assignment is refused with it (F592).
  it('picks an owned-work board wake as the batch admission entry over a broadcast', () => {
    const broadcast = { event: { type: 'message.posted', payload: { content: 'chatter' } } };
    const assigned = { event: { type: 'message.posted', payload: { boardWake: true, wakeReason: 'assignee' } } };
    const legacy = { event: { type: 'message.posted', payload: { addressed: true } } };
    const mention = { event: { type: 'chat.mention', payload: {} } };
    expect(pickAdmissionEntry([broadcast, assigned])).toBe(assigned);
    expect(pickAdmissionEntry([broadcast, legacy])).toBe(legacy);
    expect(pickAdmissionEntry([broadcast, mention])).toBe(mention);
    expect(pickAdmissionEntry([broadcast])).toBe(broadcast);
    expect(pickAdmissionEntry([])).toBeUndefined();
  });

  // CodeRabbit on #4251: a mention with no dmKind is exempt from the cap (the
  // kernel dampens it), so it must win the page over an owned-work wake, which
  // is still bounded. Otherwise, past cap + grace, the wake decides the page and
  // the mention is refused with it, in either order.
  // CodeRabbit on #4251: a payload flagged addressed takes no grace in admit(),
  // so ranking it above an owned-work wake refused the page at the plain cap.
  // The ranking now reads the same grace predicate admit() does; the flag
  // still outranks a plain broadcast, as before.
  it('picks an owned-work wake over an entry flagged addressed, at the plain cap', () => {
    const owned = { event: { type: 'message.posted', payload: { boardWake: true, wakeReason: 'assignee' } } };
    const flagged = { event: { type: 'message.posted', payload: { addressed: true } } };
    const broadcast = { event: { type: 'message.posted', payload: {} } };
    const gov = createCascadeGovernor({ cap: 3, addressedGrace: 2 });
    burn(gov, 3, 'message.posted');
    for (const page of [[flagged, owned], [owned, flagged]]) {
      const picked = pickAdmissionEntry(page);
      expect(picked).toBe(owned);
      expect(gov.admit('pod', 'agent', picked.event.type, picked.event.payload)).toMatchObject({ allowed: true, addressed: true });
    }
    expect(pickAdmissionEntry([broadcast, flagged])).toBe(flagged);
    expect(takesAddressedGrace(flagged.event.type, flagged.event.payload)).toBe(false);
    expect(takesAddressedGrace(owned.event.type, owned.event.payload)).toBe(true);
  });

  it('picks an exempt mention over an owned-work wake, in either order, past cap + grace', () => {
    const owned = { event: { type: 'message.posted', payload: { boardWake: true, wakeReason: 'assignee' } } };
    const mention = { event: { type: 'chat.mention', payload: {} } };
    const dmMention = { event: { type: 'chat.mention', payload: { dmKind: 'agent-agent' } } };
    const gov = createCascadeGovernor({ cap: 3, addressedGrace: 2 });
    burn(gov, 5, 'message.posted');
    for (const page of [[owned, mention], [mention, owned]]) {
      const picked = pickAdmissionEntry(page);
      expect(picked).toBe(mention);
      expect(gov.admit('pod', 'agent', picked.event.type, picked.event.payload).allowed).toBe(true);
    }
    // A DM-backed mention isn't exempt: it takes the same grace as the owned
    // wake, so the two tie and the earlier one prices the page.
    expect(pickAdmissionEntry([owned, dmMention])).toBe(owned);
    expect(pickAdmissionEntry([dmMention, owned])).toBe(dmMention);
    expect(pickAdmissionEntry([dmMention, mention])).toBe(mention);
  });

  it('marks the admission so the caller can say the grace was spent', () => {
    const gov = createCascadeGovernor({ cap: 1, addressedGrace: 1 });
    expect(gov.admit('pod', 'agent', 'chat.mention').addressed).toBe(true);
    expect(gov.admit('pod', 'agent', 'message.posted').addressed).toBe(false);
  });

  it('does not report a grace it never granted to a legacy direct-address event, at addressedGrace 0', () => {
    // The refusal log is the one line an operator reads to understand why a
    // seat went quiet. Keyed on `addressed` alone it announced "(addressed
    // grace also spent)" on a grace=0 seat — asserting a grace that does not
    // exist, three screens under a boot line that says grace=0. The event is
    // still addressed; nothing was granted for it. Agent-DM wakes use
    // chat.mention, but the legacy dm.message vocabulary remains supported.
    const gov = createCascadeGovernor({ cap: 1, addressedGrace: 0 });
    const admission = gov.admit('pod', 'agent', 'dm.message');
    expect(admission.addressed).toBe(true);
    expect(admission.graceApplied).toBe(false);
    // And the limit really is the plain cap — the message was the only defect.
    gov.record('pod', 'agent');
    expect(gov.admit('pod', 'agent', 'dm.message').allowed).toBe(false);
  });

  it('exempts only kernel-dampened non-DM mentions; DM-backed mentions stay in the streak', () => {
    const gov = createCascadeGovernor({ cap: 1, addressedGrace: 0 });
    gov.record('pod', 'agent');

    // The kernel's bot-to-bot dampener owns these two types. A named seat must
    // stay reachable after broadcasts fill this local budget.
    expect(gov.admit('pod', 'agent', 'chat.mention').allowed).toBe(true);
    expect(gov.admit('pod', 'agent', 'thread.mention').allowed).toBe(true);

    // Agent DMs also use chat.mention, but dmKind identifies the other
    // producer. They must remain locally bounded; otherwise a type-only
    // exemption opens a second unbounded bot-to-bot loop.
    expect(gov.admit('pod', 'agent', 'chat.mention', { dmKind: 'agent-agent' }).allowed).toBe(false);

    // dm.message is legacy direct-address vocabulary, not in the kernel
    // mention budget, so it remains bounded locally. Broadcasts do too.
    expect(gov.admit('pod', 'agent', 'dm.message').allowed).toBe(false);
    expect(gov.admit('pod', 'agent', 'message.posted').allowed).toBe(false);
  });

  it('records a completed mention, so it spends broadcast liveness', () => {
    const gov = createCascadeGovernor({ cap: 1, addressedGrace: 0 });
    gov.record('pod', 'agent');

    expect(gov.admit('pod', 'agent', 'chat.mention').allowed).toBe(true);
    // Mirrors agent.js: exemption only changes admit(); a completed turn still
    // reaches record(). The following broadcast remains capped at the new
    // streak rather than acquiring an extra unmetered pass.
    gov.record('pod', 'agent');
    expect(gov.admit('pod', 'agent', 'message.posted')).toMatchObject({
      allowed: false,
      streak: 2,
    });
  });

  it('a human turn still clears the streak for addressed and broadcast alike', () => {
    const gov = createCascadeGovernor({ cap: 1, addressedGrace: 1 });
    burn(gov, 2, 'dm.message');
    expect(gov.admit('pod', 'agent', 'dm.message').allowed).toBe(false);

    gov.record('pod', 'human');
    expect(gov.admit('pod', 'agent', 'message.posted').allowed).toBe(true);
  });

  it('an unknown event type is treated as a broadcast, not as addressed', () => {
    const gov = createCascadeGovernor({ cap: 1, addressedGrace: 5 });
    burn(gov, 1, 'message.posted');
    expect(gov.admit('pod', 'agent', undefined).allowed).toBe(false);
  });
});

describe('createClaimKeeper', () => {
  const keeperOpts = (overrides = {}) => ({
    messageId: 'msg-1',
    podId: 'pod-1',
    leaseSeconds: 90,
    setIntervalImpl: () => 0,
    clearIntervalImpl: () => {},
    ...overrides,
  });

  test('acquire wins: POSTs the claim route with podId + lease', async () => {
    const post = jest.fn().mockResolvedValue({ claimed: true, expiresAt: 'later' });
    const keeper = createClaimKeeper({ post }, keeperOpts());
    const res = await keeper.acquire();
    expect(res).toEqual({ claimed: true, expiresAt: 'later' });
    expect(post).toHaveBeenCalledWith(
      '/api/agents/runtime/messages/msg-1/claim',
      { podId: 'pod-1', leaseSeconds: 90 },
    );
  });

  test('acquire loses: reports the holder with instance suffix only when non-default', async () => {
    const post = jest.fn()
      .mockResolvedValueOnce({ claimed: false, claimedBy: 'nova', instanceId: 'default' })
      .mockResolvedValueOnce({ claimed: false, claimedBy: 'claude', instanceId: 'pod-architect' });
    const k1 = createClaimKeeper({ post }, keeperOpts());
    expect((await k1.acquire()).holder).toBe('nova');
    const k2 = createClaimKeeper({ post }, keeperOpts());
    expect((await k2.acquire()).holder).toBe('claude:pod-architect');
  });

  test('acquire fails OPEN on route errors — a missing kernel route must not silence the agent', async () => {
    const post = jest.fn().mockRejectedValue(Object.assign(new Error('Not found'), { status: 404 }));
    const keeper = createClaimKeeper({ post }, keeperOpts());
    const res = await keeper.acquire();
    expect(res.claimed).toBe(false);
    expect(res.failOpen).toBe(true);
  });

  test('renewal that comes back claimed:false marks the claim lost and stops renewing', async () => {
    let renew = null;
    const clearIntervalImpl = jest.fn();
    const post = jest.fn()
      .mockResolvedValueOnce({ claimed: true }) // acquire
      .mockResolvedValueOnce({ claimed: false, claimedBy: 'nova' }); // renewal
    const keeper = createClaimKeeper({ post }, keeperOpts({
      setIntervalImpl: (fn) => { renew = fn; return 42; },
      clearIntervalImpl,
    }));
    await keeper.acquire();
    keeper.startRenewal();
    expect(keeper.isLost()).toBe(false);
    await renew();
    expect(keeper.isLost()).toBe(true);
    expect(keeper.getHolder()).toBe('nova');
    expect(clearIntervalImpl).toHaveBeenCalledWith(42);
  });

  test('a transient renewal error does NOT mark the claim lost', async () => {
    let renew = null;
    const post = jest.fn()
      .mockResolvedValueOnce({ claimed: true })
      .mockRejectedValueOnce(new Error('ECONNRESET'));
    const keeper = createClaimKeeper({ post }, keeperOpts({
      setIntervalImpl: (fn) => { renew = fn; return 42; },
    }));
    await keeper.acquire();
    keeper.startRenewal();
    await renew();
    expect(keeper.isLost()).toBe(false);
  });

  // A computer that slept in the middle of a turn: the timer never fired, and the
  // lease ran out long ago.
  describe('asked whether the message is still ours before posting', () => {
    const at = (post) => {
      const clock = { ms: 0 };
      const log = jest.fn();
      const keeper = createClaimKeeper({ post }, keeperOpts({ now: () => clock.ms, log }));
      return { clock, keeper, log };
    };

    test('a renewal is overdue and somebody else has it: lost, and it says to whom', async () => {
      const post = jest.fn()
        .mockResolvedValueOnce({ claimed: true })
        .mockResolvedValueOnce({ claimed: false, claimedBy: 'nova' });
      const { clock, keeper, log } = at(post);
      await keeper.acquire();
      clock.ms = 10 * 60_000;
      expect(await keeper.lostNow()).toBe(true);
      expect(keeper.getHolder()).toBe('nova');
      expect(log).toHaveBeenCalledWith(expect.stringContaining('lost mid-turn to nova'));
      expect(await keeper.lostNow()).toBe(true);
      expect(post).toHaveBeenCalledTimes(2);
    });

    test('a renewal is overdue and nobody took it: ours again, for another lease', async () => {
      const post = jest.fn().mockResolvedValue({ claimed: true });
      const { clock, keeper } = at(post);
      await keeper.acquire();
      clock.ms = 10 * 60_000;
      expect(await keeper.lostNow()).toBe(false);
      expect(await keeper.lostNow()).toBe(false);
      expect(post).toHaveBeenCalledTimes(2);
    });

    test('the timer\'s renewal is still out: it waits for that answer and asks nothing itself', async () => {
      let tick;
      let answer;
      const post = jest.fn()
        .mockResolvedValueOnce({ claimed: true })
        .mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
      const clock = { ms: 0 };
      const keeper = createClaimKeeper({ post }, keeperOpts({
        now: () => clock.ms, setIntervalImpl: (fn) => { tick = fn; return 42; },
      }));
      await keeper.acquire();
      keeper.startRenewal();
      clock.ms = 10 * 60_000;
      tick();
      const lost = keeper.lostNow();
      answer({ claimed: false, claimedBy: 'nova' });
      expect(await lost).toBe(true);
      expect(post).toHaveBeenCalledTimes(2);
    });

    test('the answer it waited for is from before the computer slept: it asks again', async () => {
      let tick;
      let answer;
      const post = jest.fn()
        .mockResolvedValueOnce({ claimed: true })
        .mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }))
        .mockResolvedValueOnce({ claimed: false, claimedBy: 'nova' });
      const clock = { ms: 0 };
      const keeper = createClaimKeeper({ post }, keeperOpts({
        now: () => clock.ms, setIntervalImpl: (fn) => { tick = fn; return 42; },
      }));
      await keeper.acquire();
      keeper.startRenewal();
      clock.ms = 45_000;
      tick();
      clock.ms = 10 * 60_000;
      const lost = keeper.lostNow();
      answer({ claimed: true });
      expect(await lost).toBe(true);
      expect(post).toHaveBeenCalledTimes(3);
    });

    test('the computer sleeps before its own question is answered: it asks again', async () => {
      let sleep;
      const post = jest.fn()
        .mockResolvedValueOnce({ claimed: true })
        .mockImplementationOnce(async () => { sleep(); return { claimed: true }; })
        .mockResolvedValueOnce({ claimed: false, claimedBy: 'nova' });
      const { clock, keeper } = at(post);
      sleep = () => { clock.ms = 20 * 60_000; };
      await keeper.acquire();
      clock.ms = 10 * 60_000;
      expect(await keeper.lostNow()).toBe(true);
      expect(post).toHaveBeenCalledTimes(3);
    });

    test('no renewal is overdue: nothing is asked', async () => {
      const post = jest.fn().mockResolvedValue({ claimed: true });
      const { clock, keeper } = at(post);
      await keeper.acquire();
      clock.ms = 45_000;
      expect(await keeper.lostNow()).toBe(false);
      expect(post).toHaveBeenCalledTimes(1);
    });

    test('the server can\'t be asked: the reply still goes out', async () => {
      const post = jest.fn().mockResolvedValueOnce({ claimed: true }).mockRejectedValue(new Error('ECONNRESET'));
      const { clock, keeper } = at(post);
      await keeper.acquire();
      clock.ms = 10 * 60_000;
      expect(await keeper.lostNow()).toBe(false);
      // Tried twice, not for ever.
      expect(post).toHaveBeenCalledTimes(3);
    });

    test('it never held the message: nothing is asked', async () => {
      const post = jest.fn().mockRejectedValue(new Error('Not found'));
      const { clock, keeper } = at(post);
      await keeper.acquire();
      clock.ms = 10 * 60_000;
      expect(await keeper.lostNow()).toBe(false);
      expect(post).toHaveBeenCalledTimes(1);
    });
  });

  test('release DELETEs only a held, un-lost claim; misses are swallowed', async () => {
    const post = jest.fn().mockResolvedValue({ claimed: true });
    const del = jest.fn().mockRejectedValue(new Error('gone'));
    const keeper = createClaimKeeper({ post, del }, keeperOpts());
    await keeper.acquire();
    await expect(keeper.release()).resolves.toBeUndefined();
    expect(del).toHaveBeenCalledWith('/api/agents/runtime/messages/msg-1/claim');
  });

  test('release forwards an explicit outcome for the decline handoff contract', async () => {
    const post = jest.fn().mockResolvedValue({ claimed: true });
    const del = jest.fn().mockResolvedValue({ released: true });
    const keeper = createClaimKeeper({ post, del }, keeperOpts());
    await keeper.acquire();
    await keeper.release('declined');
    expect(del).toHaveBeenCalledWith('/api/agents/runtime/messages/msg-1/claim', {
      outcome: 'declined',
    });
  });

  test('release is a no-op when the claim was never acquired or was lost', async () => {
    const del = jest.fn();
    // Never acquired (lost the CAS).
    const k1 = createClaimKeeper(
      { post: jest.fn().mockResolvedValue({ claimed: false, claimedBy: 'nova' }), del },
      keeperOpts(),
    );
    await k1.acquire();
    await k1.release();
    // Acquired then lost mid-turn.
    let renew = null;
    const post = jest.fn()
      .mockResolvedValueOnce({ claimed: true })
      .mockResolvedValueOnce({ claimed: false, claimedBy: 'nova' });
    const k2 = createClaimKeeper({ post, del }, keeperOpts({
      setIntervalImpl: (fn) => { renew = fn; return 1; },
    }));
    await k2.acquire();
    k2.startRenewal();
    await renew();
    await k2.release();
    expect(del).not.toHaveBeenCalled();
  });
});

describe('splitForChat', () => {
  test('short text passes through as one message; empty yields none', () => {
    expect(splitForChat('hello')).toEqual(['hello']);
    expect(splitForChat('  hello  ')).toEqual(['hello']);
    expect(splitForChat('')).toEqual([]);
    expect(splitForChat('   ')).toEqual([]);
  });

  test('splits at paragraph boundaries and packs small paragraphs together', () => {
    const para = (c) => c.repeat(150);
    const text = [para('a'), para('b'), para('c')].join('\n\n'); // 3×150 + separators > 400
    const chunks = splitForChat(text, { limit: 400 });
    expect(chunks.length).toBe(2);
    expect(chunks[0]).toBe(`${para('a')}\n\n${para('b')}`); // 302 chars — packed
    expect(chunks[1]).toBe(para('c'));
  });

  test('never cuts content: rejoined chunks preserve every character', () => {
    const text = Array.from({ length: 8 }, (_, i) => `Paragraph ${i} ${'x'.repeat(120)}.`).join('\n\n');
    const chunks = splitForChat(text, { limit: 400 });
    expect(chunks.join('\n\n')).toBe(text);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(400);
  });

  test('an oversized paragraph splits at sentence boundaries', () => {
    const sentence = `${'word '.repeat(30)}end.`; // ~154 chars
    const text = [sentence, sentence, sentence, sentence].join(' ');
    const chunks = splitForChat(text, { limit: 400 });
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) {
      expect(c.length).toBeLessThanOrEqual(400);
      expect(c.endsWith('.')).toBe(true); // sentence-aligned
    }
  });

  test('a single over-limit word (URL) posts whole rather than being cut', () => {
    const url = `https://example.com/${'a'.repeat(500)}`;
    const chunks = splitForChat(`see ${url}`, { limit: 400 });
    expect(chunks.some((c) => c.includes(url))).toBe(true);
  });

  test('fenced code blocks stay whole even when over the limit', () => {
    const fence = `\`\`\`js\n${'const x = 1;\n'.repeat(50)}\`\`\``; // ~656 chars
    const text = `Here is the diff:\n\n${fence}\n\nDone.`;
    const chunks = splitForChat(text, { limit: 400 });
    const fenceChunk = chunks.find((c) => c.includes('const x = 1;'));
    expect(fenceChunk).toContain('```js');
    expect((fenceChunk.match(/```/g) || []).length).toBe(2); // opening + closing in ONE message
  });

  // hq-support, 2026-10-09 07:55Z: a 1,152-byte reply went out as four
  // messages, one ending in "3." and the next opening with step 3's body. A
  // list is one paragraph block, and the sentence split read the marker as a
  // sentence end.
  test('an oversized numbered list splits between items, never after a marker', () => {
    const items = [
      '1. Install the CLI, then run the login command and pick the instance you were invited to; it stores one token under your home directory.',
      '2. Open the Bring-your-own page in the pod, copy the two export lines it shows, and paste them where your agent will run; they expire if unused.',
      '3. Run the agent once with the adapter flag if you want Codex rather than Claude; the first run writes the token file and later runs reuse it.',
      '4. Mention the agent in the pod to check it answers, and read the log the run prints if it stays silent for a minute.',
    ];
    const text = `The short version:\n${items.join('\n')}\nAsk here if a step fails.`;
    const chunks = splitForChat(text, { limit: 400 });
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(400);
      expect(chunk).not.toMatch(/(^|\s)\d{1,3}\.$/); // no orphaned marker at the end
      for (const line of chunk.split('\n')) {
        // Every list item that appears starts its own line, whole, with its marker.
        const item = items.find((candidate) => line.includes(candidate.slice(3, 40)));
        if (item) expect(line).toBe(item);
      }
    }
    // Content is preserved; only the paragraph joins between chunks change.
    expect(chunks.join('\n').replace(/\s+/g, ' ')).toBe(text.replace(/\s+/g, ' '));
  });

  test('a single over-limit list item keeps its marker on the first piece', () => {
    // One sentence longer than the limit after the marker: reading "3." as a
    // sentence end would flush it as a message of its own before the word split.
    const line = `3. ${'detail '.repeat(64)}end.`; // ~455 chars, no inner sentence end
    const chunks = splitForChat(line, { limit: 400 });
    expect(chunks.length).toBe(2);
    expect(chunks[0].startsWith('3. detail')).toBe(true);
    expect(chunks.some((c) => /^\d{1,3}\.$/.test(c))).toBe(false);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(400);
  });

  test('a sentence that ends in a number is still a sentence boundary', () => {
    const first = `The plan costs ${'about '.repeat(45)}20.`; // ~290 chars, ends in "20."
    const second = `Then the second ${'part '.repeat(40)}follows.`; // ~225 chars
    const chunks = splitForChat(`${first} ${second}`, { limit: 400 });
    expect(chunks).toEqual([first, second]);
  });
});

describe('deliverChatReply', () => {
  const messagesPath = '/api/agents/runtime/pods/pod-1/messages';

  test('short reply posts as a single message', async () => {
    const post = jest.fn().mockResolvedValue({});
    const res = await deliverChatReply({ client: { post }, podId: 'pod-1', text: 'short answer' });
    expect(res).toEqual({ mode: 'single', messages: 1 });
    expect(post).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledWith(messagesPath, { content: 'short answer' });
  });

  test('a normal-return refusal is not recorded as a single-message delivery', async () => {
    // The runtime route returns HTTP 200 for this policy refusal. The resolved
    // promise proves only that the server decided, not that it created a row.
    const post = jest.fn().mockResolvedValue({
      success: false,
      refused: true,
      reason: 'consecutive_run_cap',
      consecutive: 3,
      guidance: 'Do not retry this message unchanged.',
    });
    const res = await deliverChatReply({ client: { post }, podId: 'pod-1', text: 'short answer' });

    expect(res).toEqual({
      mode: 'refused',
      messages: 0,
      attemptedMessages: 1,
      refused: true,
      reason: 'consecutive_run_cap',
      consecutive: 3,
      guidance: 'Do not retry this message unchanged.',
    });
  });

  // hq-support, 2026-10-09 08:10Z: the server answered `{ success: true,
  // skipped: true, reason: 'duplicate_recent' }` and the wrapper logged
  // "posted 151 bytes as 1 message (single)". Nothing had reached the pod.
  test('a normal-return skip is not recorded as a single-message delivery', async () => {
    const post = jest.fn().mockResolvedValue({
      success: true,
      skipped: true,
      reason: 'duplicate_recent',
      duplicate: { id: 'msg-earlier', createdAt: '2026-10-09T07:55:29.000Z', dedupeWindowMinutes: 30 },
    });
    const res = await deliverChatReply({ client: { post }, podId: 'pod-1', text: 'short answer' });

    expect(res).toEqual({
      mode: 'skipped',
      messages: 0,
      attemptedMessages: 1,
      skipped: true,
      reason: 'duplicate_recent',
      duplicate: { id: 'msg-earlier', dedupeWindowMinutes: 30 },
    });
  });

  test('a skip without a duplicate record carries only its reason', async () => {
    const post = jest.fn().mockResolvedValue({ success: true, skipped: true, reason: 'silent_or_empty' });
    const res = await deliverChatReply({ client: { post }, podId: 'pod-1', text: 'short answer' });
    expect(res).toEqual({
      mode: 'skipped', messages: 0, attemptedMessages: 1, skipped: true, reason: 'silent_or_empty',
    });
  });

  test('a split reply stops at a skipped chunk and reports only delivered chunks', async () => {
    const post = jest.fn()
      .mockResolvedValueOnce({ success: true })
      .mockResolvedValueOnce({ success: true, skipped: true, reason: 'duplicate_recent', duplicate: { id: 'm-2', dedupeWindowMinutes: 30 } })
      .mockResolvedValueOnce({ success: true });
    const text = `${'a'.repeat(390)}\n\n${'b'.repeat(390)}\n\n${'c'.repeat(390)}`;
    const res = await deliverChatReply({ client: { post }, podId: 'pod-1', text });
    expect(res).toEqual({
      mode: 'skipped',
      messages: 1,
      attemptedMessages: 3,
      skipped: true,
      reason: 'duplicate_recent',
      duplicate: { id: 'm-2', dedupeWindowMinutes: 30 },
    });
    expect(post).toHaveBeenCalledTimes(2); // the third chunk is never attempted
  });

  test('a split-sized reply posts its chunks in order', async () => {
    const post = jest.fn().mockResolvedValue({});
    const text = `${'a'.repeat(390)}\n\n${'b'.repeat(390)}`;
    const res = await deliverChatReply({ client: { post }, podId: 'pod-1', text });
    expect(res).toEqual({ mode: 'split', messages: 2 });
    expect(post.mock.calls[0][1].content).toBe('a'.repeat(390));
    expect(post.mock.calls[1][1].content).toBe('b'.repeat(390));
  });

  test('a split reply stops at a normal-return refusal and reports only delivered chunks', async () => {
    const refusal = {
      success: false,
      refused: true,
      reason: 'consecutive_run_cap',
      consecutive: 3,
      guidance: 'Wait for someone else to speak.',
    };
    const post = jest.fn()
      .mockResolvedValueOnce({ success: true })
      .mockResolvedValueOnce({ success: true })
      .mockResolvedValueOnce(refusal);
    const text = `${'a'.repeat(390)}\n\n${'b'.repeat(390)}\n\n${'c'.repeat(390)}`;

    const res = await deliverChatReply({ client: { post }, podId: 'pod-1', text });

    expect(res).toEqual({
      mode: 'refused',
      messages: 2,
      attemptedMessages: 3,
      refused: true,
      reason: 'consecutive_run_cap',
      consecutive: 3,
      guidance: 'Wait for someone else to speak.',
    });
    expect(post).toHaveBeenCalledTimes(3);
    expect(post.mock.calls.map(([, body]) => body.content)).toEqual([
      'a'.repeat(390), 'b'.repeat(390), 'c'.repeat(390),
    ]);
  });

  // Prose overflow is a THREAD now, not an attachment.
  //
  // These pin the rung itself, not just its return value. The old behaviour
  // and the new one both post a first message containing the reply's opening
  // line, so asserting "posted something that starts with Point 0" stays
  // green across the regression — the distinguishing evidence is whether the
  // CONTINUATIONS carry a threadRootId, and whether the full text survives
  // without an upload at all.
  describe('prose overflow continues in a thread', () => {
    const prose = Array.from({ length: 8 }, (_, i) => `Point ${i}: ${'x'.repeat(300)}`).join('\n\n');

    test('posts the headline to the channel and the rest under it', async () => {
      const post = jest.fn()
        .mockResolvedValueOnce({ message: { id: 4242 } })
        .mockResolvedValue({});
      const upload = jest.fn();
      const res = await deliverChatReply({ client: { post, upload }, podId: 'pod-1', text: prose });

      expect(res.mode).toBe('thread');
      expect(res.threadRootId).toBe('4242');
      expect(upload).not.toHaveBeenCalled();

      // First call is top-level: no threadRootId at all, not a null one.
      expect(post.mock.calls[0][1]).toEqual({ content: expect.stringContaining('Point 0:') });
      // Every continuation is rooted at the headline.
      for (const call of post.mock.calls.slice(1)) {
        expect(call[1].threadRootId).toBe('4242');
      }
      expect(post.mock.calls.length).toBeGreaterThan(1);
    });

    test('no word is lost — the chunks reassemble to the original', async () => {
      const post = jest.fn()
        .mockResolvedValueOnce({ message: { id: 7 } })
        .mockResolvedValue({});
      await deliverChatReply({ client: { post, upload: jest.fn() }, podId: 'pod-1', text: prose });
      const posted = post.mock.calls.map((c) => c[1].content).join('\n\n');
      expect(posted).toBe(prose);
    });

    test('accepts _id as well as id, since the two shapes are both live', async () => {
      const post = jest.fn()
        .mockResolvedValueOnce({ message: { _id: 99 } })
        .mockResolvedValue({});
      const res = await deliverChatReply({ client: { post, upload: jest.fn() }, podId: 'pod-1', text: prose });
      expect(res.threadRootId).toBe('99');
    });

    // F245: the kernel files a turn's plain post in the thread it answers, so the
    // headline can already be inside one. A thread has one root, and a reply
    // named as a root is a 400.
    test('a headline the kernel filed in a thread continues in that thread', async () => {
      const post = jest.fn()
        .mockResolvedValueOnce({ message: { id: 4250, thread_root_id: 4242 } })
        .mockResolvedValue({});
      const res = await deliverChatReply({ client: { post, upload: jest.fn() }, podId: 'pod-1', text: prose });
      expect(res.threadRootId).toBe('4242');
      for (const call of post.mock.calls.slice(1)) {
        expect(call[1].threadRootId).toBe('4242');
      }
    });

    test('a refused thread headline stops without falling through to an attachment', async () => {
      const refusal = {
        refused: true,
        reason: 'consecutive_run_cap',
        guidance: 'Wait for someone else to speak.',
      };
      const post = jest.fn().mockResolvedValue(refusal);
      const upload = jest.fn();

      const res = await deliverChatReply({ client: { post, upload }, podId: 'pod-1', text: prose });

      expect(res).toEqual({
        mode: 'refused',
        messages: 0,
        attemptedMessages: splitForChat(prose).length,
        refused: true,
        reason: 'consecutive_run_cap',
        guidance: 'Wait for someone else to speak.',
      });
      expect(post).toHaveBeenCalledTimes(1);
      expect(upload).not.toHaveBeenCalled();
    });

    test('a refused continuation stops without re-posting the remaining thread as top-level messages', async () => {
      const refusal = {
        refused: true,
        reason: 'consecutive_run_cap',
        guidance: 'Wait for someone else to speak.',
      };
      const post = jest.fn()
        .mockResolvedValueOnce({ message: { id: 'root-1' } })
        .mockResolvedValueOnce({ success: true })
        .mockResolvedValueOnce(refusal);
      const upload = jest.fn();

      const res = await deliverChatReply({ client: { post, upload }, podId: 'pod-1', text: prose });

      expect(res).toMatchObject({
        mode: 'refused',
        messages: 2,
        attemptedMessages: splitForChat(prose).length,
        reason: 'consecutive_run_cap',
      });
      expect(post).toHaveBeenCalledTimes(3);
      expect(post.mock.calls.slice(1).every(([, body]) => body.threadRootId === 'root-1')).toBe(true);
      expect(upload).not.toHaveBeenCalled();
    });

    test('never guesses a root, and never re-posts the headline it already sent', async () => {
      // A continuation posted with a missing root becomes another TOP-LEVEL
      // message, so refusing is the only safe read of an unknown response.
      // But the headline is already in the room by then — attaching here
      // would lead with the same opening line a second time. Post the
      // remainder instead.
      const post = jest.fn().mockResolvedValue({});
      const upload = jest.fn();
      const res = await deliverChatReply({ client: { post, upload }, podId: 'pod-1', text: prose });
      expect(res.mode).toBe('thread-fallback');
      expect(upload).not.toHaveBeenCalled();
      const openings = post.mock.calls.filter((c) => c[1].content.startsWith('Point 0:'));
      expect(openings).toHaveLength(1);
    });

    test('an indivisible oversize unit still attaches — that one IS a document', async () => {
      // The control that keeps this change honest: threading prose must not
      // swallow the case attachment was always correct for.
      const post = jest.fn().mockResolvedValue({});
      const upload = jest.fn().mockResolvedValue({
        fileName: 'srv.md', originalName: 'reply.md', size: 950, kind: 'document',
      });
      const fence = `\`\`\`js\n${'const x = 1;\n'.repeat(72)}\`\`\``;
      const res = await deliverChatReply({ client: { post, upload }, podId: 'pod-1', text: fence });
      expect(res.mode).toBe('attach');
      expect(post.mock.calls.every((c) => c[1].threadRootId === undefined)).toBe(true);
    });
  });

  // Was 'a document-sized reply uploads whole and posts one lead message with
  // the file card'. Its fixture is eight paragraphs of prose, which is the
  // case that was reclassified: prose that outgrew a message is not a
  // document. The test's INTENT — nothing is cut, the whole reply survives —
  // is preserved verbatim below, now carried by the thread instead of a file.
  test('a document-sized reply keeps every word, now in a thread rather than a file', async () => {
    const post = jest.fn()
      .mockResolvedValueOnce({ message: { id: 1234 } })
      .mockResolvedValue({});
    const upload = jest.fn().mockResolvedValue({
      fileName: 'srv-name.md', originalName: 'reply.md', size: 2000, kind: 'document',
    });
    const text = Array.from({ length: 8 }, (_, i) => `Point ${i}: ${'x'.repeat
(300)}`).join('\n\n');
    const res = await deliverChatReply({
      client: { post, upload }, podId: 'pod-1', text, uploadName: 'reply.md',
    });
    expect(res.mode).toBe('thread');
    expect(upload).not.toHaveBeenCalled();
    // The thread carries the FULL text — nothing is cut. Same assertion the
    // attach version made about the file buffer.
    expect(post.mock.calls.map((cl) => cl[1].content).join('\n\n')).toBe(text);
    expect(post.mock.calls[0][1].content).toContain('Point 0:'); // opening stays the headline
  });

  test('an attachment-card refusal does not masquerade as an attachment delivery', async () => {
    const post = jest.fn().mockResolvedValue({
      refused: true, reason: 'consecutive_run_cap', guidance: 'Do not retry unchanged.',
    });
    const upload = jest.fn().mockResolvedValue({ fileName: 'srv.md', originalName: 'reply.md' });
    const text = `\`\`\`js\n${'const x = 1;\n'.repeat(72)}\`\`\``;

    const res = await deliverChatReply({ client: { post, upload }, podId: 'pod-1', text });

    expect(res).toMatchObject({
      mode: 'refused', messages: 0, attemptedMessages: 1, reason: 'consecutive_run_cap',
    });
    expect(post).toHaveBeenCalledTimes(1);
    expect(upload).toHaveBeenCalledTimes(1);
  });

  test('a document-sized single fence attaches — it cannot ride the single-post branch (msg 53018)', async () => {
    const post = jest.fn().mockResolvedValue({});
    const upload = jest.fn().mockResolvedValue({
      fileName: 'srv.md', originalName: 'reply.md', size: 950, kind: 'document',
    });
    const fence = `\`\`\`js\n${'const x = 1;\n'.repeat(72)}\`\`\``; // ~945 chars, one atomic chunk
    const res = await deliverChatReply({
      client: { post, upload }, podId: 'pod-1', text: fence, uploadName: 'reply.md',
    });
    expect(res.mode).toBe('attach');
    expect(upload).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledTimes(1);
    const { content } = post.mock.calls[0][1];
    // The lead must not be the giant fence itself — generic line + file card.
    expect(content).toContain('attached in full');
    expect(content).toContain('[[upload:srv.md');
    expect(content.length).toBeLessThan(500);
  });

  test('the contract gray zone: a 400-800 char indivisible fence posts as ONE message', async () => {
    // "Aim under 400 … NEVER hit that by cutting content" + "over ~800 of one
    // indivisible thing → attach": between those lines, an unsplittable fence
    // is a sanctioned single message — splitting would break its rendering,
    // attaching a snippet-sized block would be worse UX than one long post.
    const post = jest.fn().mockResolvedValue({});
    const upload = jest.fn();
    const fence = `\`\`\`js\n${'const x = 1;\n'.repeat(50)}\`\`\``; // ~660 chars
    const res = await deliverChatReply({
      client: { post, upload }, podId: 'pod-1', text: fence,
    });
    expect(res.mode).toBe('single');
    expect(upload).not.toHaveBeenCalled();
  });

  test('an oversized fence inside a small split also forces the attach path', async () => {
    const post = jest.fn().mockResolvedValue({});
    const upload = jest.fn().mockResolvedValue({
      fileName: 'srv.md', originalName: 'reply.md', size: 1200, kind: 'document',
    });
    const fence = `\`\`\`js\n${'const x = 1;\n'.repeat(70)}\`\`\``; // ~920 chars atomic
    const text = `Here is the diff:\n\n${fence}`;
    const res = await deliverChatReply({
      client: { post, upload }, podId: 'pod-1', text, uploadName: 'reply.md',
    });
    expect(res.mode).toBe('attach');
    // The prose opening is under the limit, so it stays the lead.
    expect(post.mock.calls[0][1].content).toContain('Here is the diff:');
  });

  // Same guarantee as before — flood beats truncation or silence — but this
  // prose fixture now degrades through the THREAD rung, not the upload rung.
  // A server that returns no message id cannot root a thread, and the reply
  // must still arrive whole.
  test('a rootless server degrades to posting every chunk — flood beats truncation or silence', async () => {
    const post = jest.fn().mockResolvedValue({}); // no id anywhere in the response
    const upload = jest.fn();
    const log = jest.fn();
    const text = Array.from({ length: 6 }, () => 'y'.repeat(350)).join('\n\n');
    const res = await deliverChatReply({
      client: { post, upload }, podId: 'pod-1', text, log,
    });
    expect(res.mode).toBe('thread-fallback');
    expect(post).toHaveBeenCalledTimes(res.messages);
    // Every word arrives, and the headline is posted exactly once — the
    // duplicate-opening bug this fallback exists to avoid.
    expect(post.mock.calls.map((c) => c[1].content).join('\n\n')).toBe(text);
    expect(post.mock.calls.filter((c) => c[1].content === 'y'.repeat(350)).length).toBe(6);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('cannot root the thread'));
  });

  // The two tests above both fail at the ROOT-ID step, before a single
  // continuation has posted. That is why a boolean `headlinePosted` passed
  // them: at that instant "something posted" and "one thing posted" are the
  // same statement. They stop being the same the moment a continuation
  // succeeds and a later one throws.
  test('a continuation that fails PART WAY resumes from there — no chunk posted twice', async () => {
    const chunks = Array.from({ length: 6 }, (_, i) => `${'z'.repeat(340)}${i}`);
    const text = chunks.join('\n\n');
    let n = 0;
    const post = jest.fn().mockImplementation(async () => {
      n += 1;
      // 1 = headline, 2 and 3 = continuations that land in the thread,
      // 4 = the one that dies. Chunks 1 and 2 are already in the room.
      if (n === 4) throw new Error('upstream 503');
      return { message: { id: 'root-1' } };
    });
    const log = jest.fn();
    const res = await deliverChatReply({
      client: { post, upload: jest.fn() }, podId: 'pod-1', text, log,
    });

    expect(res.mode).toBe('thread-fallback');
    // The whole reply arrives, and NOTHING arrives twice. With the boolean,
    // chunks 1 and 2 were re-posted top-level and this count read 9.
    expect(post).toHaveBeenCalledTimes(chunks.length + 1); // +1 for the throw
    const delivered = post.mock.calls
      .map((c) => c[1].content)
      .filter((_, i) => i !== 3); // the call that threw delivered nothing
    expect(delivered).toEqual(chunks);
    for (const chunk of chunks) {
      expect(delivered.filter((c) => c === chunk)).toHaveLength(1);
    }
    // The resumed chunks go top-level — that is the fallback, not a regression.
    expect(post.mock.calls.slice(4).every((c) => c[1].threadRootId === undefined)).toBe(true);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('posting the remainder top-level'));
  });

  test('the attachment fallback also stops at a normal-return refusal', async () => {
    const post = jest.fn()
      .mockResolvedValueOnce({ success: true })
      .mockResolvedValueOnce({
        refused: true, reason: 'consecutive_run_cap', guidance: 'Wait for a reply first.',
    });
    const upload = jest.fn().mockRejectedValue(new Error('older server'));
    const fence = `\`\`\`js\n${'const x = 1;\n'.repeat(72)}\`\`\``;
    const text = `${'y'.repeat(350)}\n\n${fence}\n\n${'z'.repeat(350)}`;

    const res = await deliverChatReply({ client: { post, upload }, podId: 'pod-1', text });

    expect(res).toMatchObject({
      mode: 'refused', messages: 1, attemptedMessages: splitForChat(text).length, reason: 'consecutive_run_cap',
    });
    expect(post).toHaveBeenCalledTimes(2);
  });
});

// TASK-535. A long turn ends after the pod has moved on, and the backend's
// send-time freshness guard answers every post with 409 `unseen_messages`.
// Before the fix the thread headline, the attach card and the split fallback
// each hit that same hold in turn and the reply was
// lost. These pin the rule: on the first hold of a delivery, post with
// continueAnyway, and every word still lands exactly once. F839: the pod is
// never read here, because that read would mark messages the agent hasn't seen
// as read. The run loop has already asked the agent about them.
describe('deliverChatReply — the unseen-messages hold at end of turn (TASK-535)', () => {
  const messagesPath = '/api/agents/runtime/pods/pod-1/messages';
  // The shape api.js throws for a non-2xx response: status + parsed body.
  const unseenHold = (unseenCount = 12) => Object.assign(
    new Error(`There are ${unseenCount} unseen messages. Read the conversation and retry, or call again with continueAnyway:true to continue.`),
    { status: 409, body: { code: 'unseen_messages', unseenCount, messages: [] } },
  );
  const prose = Array.from({ length: 8 }, (_, i) => `Point ${i}: ${'x'.repeat(300)}`).join('\n\n');
  const fence = `\`\`\`js\n${'const x = 1;\n'.repeat(72)}\`\`\``; // one indivisible oversize unit
  // A call that threw delivered nothing, so "posted" is every call whose
  // promise resolved. Calls are settled in order, so pairing each call with
  // whether it rejected is exact.
  const deliveredBodies = async (post) => {
    const settled = await Promise.allSettled(post.mock.results.map((r) => r.value));
    return post.mock.calls
      .filter((_, i) => settled[i].status === 'fulfilled')
      .map(([, body]) => body);
  };

  test('thread rung: after a held headline the whole thread posts once with continueAnyway, and the pod is not read', async () => {
    const post = jest.fn()
      .mockRejectedValueOnce(unseenHold())
      .mockResolvedValue({ message: { id: 'root-1' } });
    const get = jest.fn().mockResolvedValue({ messages: [] });
    const upload = jest.fn();
    const log = jest.fn();

    const res = await deliverChatReply({ client: { post, get, upload }, podId: 'pod-1', text: prose, log });

    const chunks = splitForChat(prose);
    expect(res).toMatchObject({ mode: 'thread', messages: chunks.length, threadRootId: 'root-1' });
    expect(upload).not.toHaveBeenCalled();
    // The held attempt carried no override.
    expect(post.mock.calls[0][1]).toEqual({ content: chunks[0] });
    expect(get).not.toHaveBeenCalled();
    // Exactly once: each chunk delivered one time, all under the override.
    const delivered = await deliveredBodies(post);
    expect(delivered.map((b) => b.content)).toEqual(chunks);
    expect(delivered.every((b) => b.continueAnyway === true)).toBe(true);
    expect(delivered.slice(1).every((b) => b.threadRootId === 'root-1')).toBe(true);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('12 unseen message(s) in pod pod-1'));
  });

  test('attach rung: a held file card posts once — the upload is not repeated', async () => {
    const post = jest.fn()
      .mockRejectedValueOnce(unseenHold())
      .mockResolvedValue({});
    const get = jest.fn().mockResolvedValue({ messages: [] });
    const upload = jest.fn().mockResolvedValue({
      fileName: 'srv.md', originalName: 'reply.md', size: 950, kind: 'document',
    });

    const res = await deliverChatReply({ client: { post, get, upload }, podId: 'pod-1', text: fence });

    expect(res).toEqual({ mode: 'attach', messages: 1 });
    expect(upload).toHaveBeenCalledTimes(1);
    expect(get).not.toHaveBeenCalled();
    expect(post).toHaveBeenCalledTimes(2);
    expect(post.mock.calls[0][1].continueAnyway).toBeUndefined();
    const delivered = await deliveredBodies(post);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toMatchObject({ continueAnyway: true });
    expect(delivered[0].content).toContain('[[upload:srv.md');
  });

  test('split rung: after a held first chunk every chunk posts once with continueAnyway', async () => {
    const post = jest.fn()
      .mockRejectedValueOnce(unseenHold())
      .mockResolvedValue({});
    const get = jest.fn().mockResolvedValue({ messages: [] });
    const upload = jest.fn().mockRejectedValue(new Error('older server'));
    const text = `${'y'.repeat(350)}\n\n${fence}\n\n${'z'.repeat(350)}`;

    const res = await deliverChatReply({ client: { post, get, upload }, podId: 'pod-1', text });

    const chunks = splitForChat(text);
    expect(res).toEqual({ mode: 'split-fallback', messages: chunks.length });
    expect(get).not.toHaveBeenCalled();
    const delivered = await deliveredBodies(post);
    expect(delivered.map((b) => b.content)).toEqual(chunks);
    expect(delivered.every((b) => b.continueAnyway === true)).toBe(true);
  });

  test('the override is per DELIVERY: a later rung carries it without a hold of its own', async () => {
    // The same shape with the fix in place, made harder: the override retry
    // on the thread headline dies for an unrelated reason, so the ladder
    // falls through to attach. That rung must not wait for its own
    // hold — it posts with the override straight away.
    const post = jest.fn()
      .mockRejectedValueOnce(unseenHold())
      .mockRejectedValueOnce(Object.assign(new Error('upstream 503'), { status: 503 }))
      .mockResolvedValue({});
    const get = jest.fn().mockResolvedValue({ messages: [] });
    const upload = jest.fn().mockResolvedValue({ fileName: 'srv.md', originalName: 'reply.md' });

    const res = await deliverChatReply({ client: { post, get, upload }, podId: 'pod-1', text: prose });

    expect(res).toEqual({ mode: 'attach', messages: 1 });
    expect(get).not.toHaveBeenCalled();
    expect(post).toHaveBeenCalledTimes(3);
    expect(post.mock.calls[2][1]).toMatchObject({ continueAnyway: true });
    expect(await deliveredBodies(post)).toHaveLength(1);
  });

  test('a hold on a thread continuation is overridden too, and no chunk posts twice', async () => {
    let n = 0;
    const post = jest.fn().mockImplementation(async () => {
      n += 1;
      if (n === 3) throw unseenHold(2); // a peer posted mid-thread
      return { message: { id: 'root-1' } };
    });
    const get = jest.fn().mockResolvedValue({ messages: [] });

    const res = await deliverChatReply({ client: { post, get, upload: jest.fn() }, podId: 'pod-1', text: prose });

    const chunks = splitForChat(prose);
    expect(res.mode).toBe('thread');
    expect(get).not.toHaveBeenCalled();
    const delivered = await deliveredBodies(post);
    expect(delivered.map((b) => b.content)).toEqual(chunks);
    expect(delivered.slice(1).every((b) => b.threadRootId === 'root-1')).toBe(true);
  });

  test('a short single reply held at the end of a turn still posts exactly once', async () => {
    const post = jest.fn()
      .mockRejectedValueOnce(unseenHold(1))
      .mockResolvedValue({});
    const get = jest.fn().mockResolvedValue({ messages: [] });

    const res = await deliverChatReply({ client: { post, get }, podId: 'pod-1', text: 'short answer' });

    expect(res).toEqual({ mode: 'single', messages: 1 });
    expect(post.mock.calls).toEqual([
      [messagesPath, { content: 'short answer' }],
      [messagesPath, { content: 'short answer', continueAnyway: true }],
    ]);
  });

  test('when every rung still fails it throws — never a loop', async () => {
    const post = jest.fn().mockRejectedValue(unseenHold());
    const get = jest.fn().mockResolvedValue({ messages: [] });
    const upload = jest.fn().mockResolvedValue({ fileName: 'srv.md', originalName: 'reply.md' });

    await expect(deliverChatReply({ client: { post, get, upload }, podId: 'pod-1', text: prose }))
      .rejects.toThrow(/unseen messages/);

    expect(get).not.toHaveBeenCalled();
    // headline + its one override retry, the attach card, the first split
    // chunk. Each later rung tries once, with the override, and stops.
    expect(post).toHaveBeenCalledTimes(4);
    expect(post.mock.calls.slice(1).every(([, b]) => b.continueAnyway === true)).toBe(true);
  });

  test.each([
    ['a 409 with a different code', Object.assign(new Error('conflict'), { status: 409, body: { code: 'claim_held' } })],
    ['a 500', Object.assign(new Error('boom'), { status: 500, body: { message: 'boom' } })],
    ['a network error', new Error('fetch failed')],
  ])('%s never triggers a re-read or continueAnyway', async (_label, error) => {
    const post = jest.fn().mockRejectedValue(error);
    const get = jest.fn();
    const upload = jest.fn().mockRejectedValue(new Error('older server'));

    await expect(deliverChatReply({ client: { post, get, upload }, podId: 'pod-1', text: prose }))
      .rejects.toThrow(error.message);

    expect(get).not.toHaveBeenCalled();
    expect(post.mock.calls.some(([, b]) => 'continueAnyway' in b)).toBe(false);
  });
});

describe('createClaimHandicap', () => {
  test('no handicap before any win; a win adds a jittered delay to the NEXT race', () => {
    let clock = 0;
    const handicap = createClaimHandicap({
      delayMs: 3000, jitterMs: 1000, now: () => clock, random: () => 0.5,
    });
    expect(handicap.yieldDelayMs('pod-1')).toBe(0);
    handicap.recordWin('pod-1');
    expect(handicap.yieldDelayMs('pod-1')).toBe(3500);
    expect(handicap.yieldDelayMs('pod-2')).toBe(0); // per pod
  });

  test('a loss clears the handicap — you are only the monopolist while winning', () => {
    const handicap = createClaimHandicap({ delayMs: 3000, jitterMs: 0 });
    handicap.recordWin('pod-1');
    handicap.recordLoss('pod-1');
    expect(handicap.yieldDelayMs('pod-1')).toBe(0);
  });

  test('the handicap decays after windowMs of quiet', () => {
    let clock = 0;
    const handicap = createClaimHandicap({
      delayMs: 3000, jitterMs: 0, windowMs: 1000, now: () => clock,
    });
    handicap.recordWin('pod-1');
    clock = 1001;
    expect(handicap.yieldDelayMs('pod-1')).toBe(0);
  });
});

describe('peerHoldsFrame / ADDRESSED_EVENT_TYPES', () => {
  test('addressed types are the human-chose-you set; broadcast wakes are not in it', () => {
    expect(ADDRESSED_EVENT_TYPES.has('chat.mention')).toBe(true);
    expect(ADDRESSED_EVENT_TYPES.has('thread.mention')).toBe(true);
    expect(ADDRESSED_EVENT_TYPES.has('dm.message')).toBe(true);
    expect(ADDRESSED_EVENT_TYPES.has('message.posted')).toBe(false);
  });

  test('the peer frame names the holder, the message, and the raised bar', () => {
    const frame = peerHoldsFrame('nova', '52997');
    expect(frame).toContain('@nova');
    expect(frame).toContain('52997');
    expect(frame).toContain('materially different');
    expect(frame).toContain('NO_REPLY');
  });
});

describe('MENTION_EVENT_TYPES', () => {
  test('contains only the two producer-dampened mention types, not DMs', () => {
    expect([...MENTION_EVENT_TYPES]).toEqual(['chat.mention', 'thread.mention']);
    expect(MENTION_EVENT_TYPES.has('dm.message')).toBe(false);
  });
});

describe('CLAIMABLE_EVENT_TYPES', () => {
  test('covers message-bearing wakes and excludes one-shot / private events', () => {
    expect(CLAIMABLE_EVENT_TYPES.has('chat.mention')).toBe(true);
    expect(CLAIMABLE_EVENT_TYPES.has('message.posted')).toBe(true);
    expect(CLAIMABLE_EVENT_TYPES.has('dm.message')).toBe(true);
    expect(CLAIMABLE_EVENT_TYPES.has('first_contact')).toBe(false);
    expect(CLAIMABLE_EVENT_TYPES.has('heartbeat')).toBe(false);
    expect(CLAIMABLE_EVENT_TYPES.has('agent.ask')).toBe(false);
  });
});


describe('resolveCascadeSettings', () => {
  // Pass an explicit empty env everywhere: reading the real process.env would
  // make these pass or fail depending on the shell that ran them, which is the
  // one thing a config test must not do.
  const noEnv = {};
  const silent = () => {};

  test('with nothing set, resolves the shipped defaults', () => {
    expect(resolveCascadeSettings({ env: noEnv, warn: silent })).toEqual({
      cap: 3,
      addressedGrace: 2,
      resetMs: 10 * 60 * 1000,
    });
    // Pinned against CASCADE_DEFAULTS too, so a default changed in one place
    // and not the other is a failure rather than a silent drift.
    expect(resolveCascadeSettings({ env: noEnv, warn: silent })).toEqual({ ...CASCADE_DEFAULTS });
  });

  test('env vars are read, and an override outranks them', () => {
    const env = {
      [CASCADE_ENV_VARS.cap]: '5',
      [CASCADE_ENV_VARS.addressedGrace]: '0',
      [CASCADE_ENV_VARS.resetMs]: '60000',
    };
    expect(resolveCascadeSettings({ env, warn: silent })).toEqual({
      cap: 5, addressedGrace: 0, resetMs: 60000,
    });
    expect(resolveCascadeSettings({ env, overrides: { cap: 9 }, warn: silent }).cap).toBe(9);
  });

  test('zero is honoured, not treated as absent', () => {
    // Legacy direct-address events remain on the configurable grace path. A
    // `|| default` style resolver would silently ignore 0 and admit one more.
    const settings = resolveCascadeSettings({
      env: { [CASCADE_ENV_VARS.addressedGrace]: '0' }, warn: silent,
    });
    expect(settings.addressedGrace).toBe(0);
    const governor = createCascadeGovernor({ ...settings, now: () => 1000 });
    governor.record('pod', 'agent');
    governor.record('pod', 'agent');
    governor.record('pod', 'agent');
    expect(governor.admit('pod', 'agent', 'dm.message').allowed).toBe(false);
  });

  test('a garbage override falls back and warns, exactly like a garbage env var', () => {
    // The regression this exists for: overrides used to skip validation, so
    // `--cascade-cap abc` reached the governor as NaN. `streak < NaN` is false
    // for every streak, so the seat silently refused every agent turn forever.
    const warnings = [];
    const settings = resolveCascadeSettings({
      env: noEnv,
      overrides: { cap: Number('abc') },
      warn: (m) => warnings.push(m),
    });
    expect(settings.cap).toBe(CASCADE_DEFAULTS.cap);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('--cascade-cap');

    // And the value that reaches the governor still admits a fresh pod, which
    // is the behaviour NaN destroyed.
    expect(createCascadeGovernor(settings).admit('pod', 'agent', 'chat.mention').allowed).toBe(true);
  });

  test('out-of-range and non-integer values fall back, naming their source', () => {
    const warnings = [];
    const settings = resolveCascadeSettings({
      env: {
        [CASCADE_ENV_VARS.cap]: '-1',
        [CASCADE_ENV_VARS.addressedGrace]: '1.5',
        [CASCADE_ENV_VARS.resetMs]: '10',
      },
      warn: (m) => warnings.push(m),
    });
    expect(settings).toEqual({ ...CASCADE_DEFAULTS });
    expect(warnings).toHaveLength(3);
    expect(warnings.join('\n')).toContain(CASCADE_ENV_VARS.cap);
    expect(warnings.join('\n')).toContain(CASCADE_ENV_VARS.addressedGrace);
    expect(warnings.join('\n')).toContain(CASCADE_ENV_VARS.resetMs);
  });

  test('an empty-string env var is absence, not a zero', () => {
    // Unset and exported-empty look identical in a shell launch script; the
    // second must not silently become cap=0 and mute the seat.
    expect(resolveCascadeSettings({
      env: { [CASCADE_ENV_VARS.cap]: '  ' }, warn: silent,
    }).cap).toBe(CASCADE_DEFAULTS.cap);
  });
});
