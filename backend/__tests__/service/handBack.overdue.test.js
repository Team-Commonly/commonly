/**
 * ADR-037 §3, overdue cards: a plan or result card nobody rules stays open,
 * and once it has waited past HAND_BACK_OVERDUE_HOURS (default 48) the
 * requester and the reviewer are each told once, with a Needs-you row and its
 * email. The record stamps when, and who was told, so the history view can say.
 *
 * Real hand-back service, real decision cards and attention rows on real
 * Mongo, the shipped hand_backs migrations on pg-mem. The chat message store
 * and the Needs-you email sender are stubbed.
 */
jest.mock('../../config/db-pg', () => {
  // eslint-disable-next-line global-require
  const { newDb } = require('pg-mem');
  const { Pool } = newDb().adapters.createPg();
  return { pool: new Pool() };
});
jest.mock('../../services/needsYouEmailService', () => ({ sendNeedsYouEmail: jest.fn(async () => {}) }));

const fs = require('fs');
const path = require('path');
const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const { pool } = require('../../config/db-pg');
const User = require('../../models/User');
const Pod = require('../../models/Pod');
const DecisionRequest = require('../../models/DecisionRequest');
const AttentionItem = require('../../models/AttentionItem');
const { AgentInstallation } = require('../../models/AgentRegistry');
const PGPod = require('../../models/pg/Pod');
const PGMessage = require('../../models/pg/Message');
const AgentMessageService = require('../../services/agentMessageService');
const threadRootResolver = require('../../services/threadRootResolver');
const decisions = require('../../services/decisionRequestService');
const handBacks = require('../../services/handBackService');
const { sendNeedsYouEmail } = require('../../services/needsYouEmailService');
const { hash } = require('../../utils/secret');
const repo = require('../../repositories/handBackRepository');
const { setupMongoDb, closeMongoDb, clearMongoDb } = require('../utils/testUtils');
const { renderRowEn, storedKeyedFields } = require('../utils/attentionTextEn');

const migration = (file) => fs.readFileSync(path.join(__dirname, '../../config/migrations', file), 'utf8');
const HOUR = 60 * 60 * 1000;

describe('overdue hand-back cards (ADR-037 §3)', () => {
  let app;
  let seq = 0;
  let messageSeq = 5000;

  beforeAll(async () => {
    await setupMongoDb();
    await pool.query(migration('0029_hand_backs.sql'));
    await pool.query(migration('0032_hand_back_overdue.sql'));
    await pool.query(migration('0041_hand_back_work_snapshot.sql'));
    app = express();
    app.use(express.json());
    app.use('/api/agents/runtime', require('../../routes/agentsRuntime'));
    app.use('/api/pods', require('../../routes/handBacks').podHandBacksRouter);
    handBacks.registerHandBackSubject();
  });
  afterAll(async () => { await closeMongoDb(); });

  beforeEach(() => {
    jest.spyOn(AgentMessageService, 'postMessage').mockImplementation(async () => {
      messageSeq += 1;
      return { success: true, message: { id: String(messageSeq) } };
    });
    jest.spyOn(PGPod, 'findById').mockResolvedValue({ id: 'pg-pod' });
    jest.spyOn(PGMessage, 'create').mockImplementation(async () => { messageSeq += 1; return { id: messageSeq }; });
    jest.spyOn(PGMessage, 'findById').mockImplementation(async (id) => ({ id, content: 'ruling' }));
    jest.spyOn(threadRootResolver, 'resolveThreadRoot').mockResolvedValue(1);
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    sendNeedsYouEmail.mockClear();
    delete process.env.HAND_BACK_OVERDUE_HOURS;
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await clearMongoDb();
    await pool.query('DELETE FROM hand_backs');
    delete process.env.HAND_BACK_OVERDUE_HOURS;
  });

  const person = async (name) => {
    seq += 1;
    return User.create({ username: `${name}-${seq}`, email: `${name}-${seq}@example.com`, password: 'unused' });
  };
  const agent = async (name) => {
    seq += 1;
    const raw = `cm_agent_${String(seq).padStart(4, '0')}${'f'.repeat(60)}`;
    const bot = await User.create({
      username: `bot${seq}${name}`, email: `bot${seq}${name}@agents.example.com`, password: 'unused', isBot: true,
      botMetadata: { agentName: name, instanceId: 'default', displayName: 'Scribe' },
      agentRuntimeTokens: [{ tokenHash: hash(raw), label: 'test', createdAt: new Date() }],
    });
    return { bot, raw };
  };
  /** alice owns claude and is the requester; bob reviews. */
  const teamPod = async () => {
    const alice = await person('alice');
    const bob = await person('bob');
    const claude = await agent('claude');
    const pod = await Pod.create({
      name: `Team ${seq}`, type: 'team', createdBy: alice._id, members: [alice._id, bob._id, claude.bot._id],
    });
    await AgentInstallation.create({
      agentName: 'claude', instanceId: 'default', podId: pod._id, installedBy: alice._id,
      version: '1.0.0', status: 'active',
    });
    return {
      alice, bob, claude, pod,
    };
  };
  const sendPlan = async (team) => {
    const res = await request(app)
      .post(`/api/agents/runtime/pods/${team.pod._id}/hand-backs`)
      .set('Authorization', `Bearer ${team.claude.raw}`)
      .send({
        reviewerUserId: String(team.bob._id), asked: { text: 'Fix the flaky login test' }, plan: 'Pin the clock.',
      });
    if (res.status !== 201) throw new Error(`plan-send: ${res.status} ${JSON.stringify(res.body)}`);
    return res.body.handBack;
  };
  const handBack = async (team, id) => {
    const res = await request(app)
      .post(`/api/agents/runtime/hand-backs/${id}/hand-back`)
      .set('Authorization', `Bearer ${team.claude.raw}`)
      .send({ changed: [{ kind: 'pr', ref: 'https://example.com/pull/7' }], checked: [], unverified: [] });
    if (res.status !== 200) throw new Error(`hand-back: ${res.status} ${JSON.stringify(res.body)}`);
    return res.body.handBack;
  };
  const choose = (team, decisionId, value = 'Accept') => decisions.chooseDecision({
    decisionId: String(decisionId), callerUserId: String(team.bob._id), value, reason: 'Reviewed it',
  });
  const hoursFromNow = (hours) => new Date(Date.now() + hours * HOUR);
  const overdueRows = (filter = {}) => AttentionItem.find({ 'source.type': 'hand_back', ...filter }).lean();
  const ids = (users) => users.map((user) => String(user._id)).sort();
  // The plan card emails its reviewer on its own; count only the overdue notices.
  const overdueEmails = () => sendNeedsYouEmail.mock.calls
    .map(([email]) => email).filter((email) => /^(Still waiting on your review|Waiting on [^:]+): /.test(email.title));

  test('a plan left unruled past 48 hours tells the requester and the reviewer once, and stays open', async () => {
    const team = await teamPod();
    const { id, decisionId } = await sendPlan(team);

    expect((await handBacks.sweepHandBacks(hoursFromNow(47))).overdue).toBe(0);
    expect(await overdueRows()).toHaveLength(0);

    const result = await handBacks.sweepHandBacks(hoursFromNow(49));
    expect(result.overdue).toBe(1);
    const rows = await overdueRows();
    expect(rows.map((row) => String(row.recipientUserId)).sort()).toEqual(ids([team.alice, team.bob]));
    const card = await DecisionRequest.findById(decisionId).lean();
    rows.forEach((row) => {
      expect(row).toMatchObject({ kind: 'blocked', status: 'open', source: { type: 'hand_back', id: `${id}:plan` } });
      expect(row.messageId).toBe(String(card.messageId));
      expect(row.actorName).toBe('Scribe');
    });
    const toBob = rows.find((row) => String(row.recipientUserId) === String(team.bob._id));
    const toAlice = rows.find((row) => String(row.recipientUserId) === String(team.alice._id));
    expect(toBob.title).toBe('Still waiting on your review: Fix the flaky login test');
    expect(toBob.detail).toContain('Scribe sent this plan 2 days ago');
    expect(toAlice.title).toBe(`Waiting on ${team.bob.username}: Fix the flaky login test`);
    expect(toAlice.detail).toContain('withdraw it and send it to another reviewer');
    // F704: the same words as keys, for the viewer's language. The ask is the
    // requester's own words and goes in as a param, never translated.
    const waited = { key: 'durationDays', params: { count: 2 } };
    expect(toBob.i18n).toEqual({
      title: { key: 'handBackReviewWaiting', params: { title: 'Fix the flaky login test' } },
      detail: { key: 'handBackOverdueReviewerPlan', params: { agent: 'Scribe', age: waited } },
    });
    expect(toAlice.i18n).toEqual({
      title: { key: 'handBackWaitingOn', params: { reviewer: team.bob.username, title: 'Fix the flaky login test' } },
      detail: { key: 'handBackOverdueRequesterPlan', params: { agent: 'Scribe', age: waited, reviewer: team.bob.username } },
    });
    // The keys read as the stored English, word for word.
    [toBob, toAlice].forEach((row) => expect(renderRowEn(row)).toEqual(storedKeyedFields(row)));
    expect(overdueEmails().map((email) => String(email.recipientUserId)).sort()).toEqual(ids([team.alice, team.bob]));

    const record = await repo.findById(id);
    expect(record.status).toBe('plan_sent');
    expect(record.planOverdueAt).toBeInstanceOf(Date);
    expect([...record.planOverdueTold].sort()).toEqual(ids([team.alice, team.bob]));
    expect(card.status).toBe('pending');

    // A later sweep tells nobody again.
    expect((await handBacks.sweepHandBacks(hoursFromNow(60))).overdue).toBe(0);
    expect(await overdueRows()).toHaveLength(2);
    expect(overdueEmails()).toHaveLength(2);
  });

  test('a ruling resolves the rows; the result stage is timed from the hand-back and told on its own', async () => {
    const team = await teamPod();
    const { id, decisionId } = await sendPlan(team);
    await handBacks.sweepHandBacks(hoursFromNow(49));
    expect((await choose(team, decisionId)).status).toBe(200);
    expect(await overdueRows({ status: 'open' })).toHaveLength(0);

    const handed = await handBack(team, id);
    // The plan is far older than the hand-back, so a result timed from the
    // plan's start would read as overdue at 47 hours. Timed from its own
    // hand-back, it isn't overdue until 48.
    await pool.query('UPDATE hand_backs SET created_at = $2 WHERE id = $1', [id, hoursFromNow(-100)]);
    expect((await handBacks.sweepHandBacks(hoursFromNow(47))).overdue).toBe(0);
    expect(await overdueRows({ status: 'open' })).toHaveLength(0);
    expect((await handBacks.sweepHandBacks(hoursFromNow(49))).overdue).toBe(1);
    const open = await overdueRows({ status: 'open' });
    expect(open).toHaveLength(2);
    open.forEach((row) => expect(row.source.id).toBe(`${id}:result`));
    expect(open.find((row) => String(row.recipientUserId) === String(team.bob._id)).detail)
      .toContain('Scribe handed this back 2 days ago');
    expect(open.find((row) => String(row.recipientUserId) === String(team.bob._id)).i18n.detail)
      .toEqual({ key: 'handBackOverdueReviewerResult', params: { agent: 'Scribe', age: { key: 'durationDays', params: { count: 2 } } } });
    expect(open.find((row) => String(row.recipientUserId) === String(team.alice._id)).i18n.detail.key)
      .toBe('handBackOverdueRequesterResult');
    open.forEach((row) => expect(renderRowEn(row)).toEqual(storedKeyedFields(row)));
    const record = await repo.findById(id);
    expect(record.status).toBe('handed_back');
    expect(record.handbackOverdueAt).toBeInstanceOf(Date);
    expect(handed.decisionId).toBeTruthy();
  });

  test('a withdraw resolves the rows', async () => {
    const team = await teamPod();
    const { id } = await sendPlan(team);
    await handBacks.sweepHandBacks(hoursFromNow(49));
    expect(await overdueRows({ status: 'open' })).toHaveLength(2);
    await handBacks.withdraw({
      id, caller: { kind: 'agent', agentUserId: String(team.claude.bot._id), authorizedPod: () => true },
    });
    expect(await overdueRows({ status: 'open' })).toHaveLength(0);
  });

  test('the sweep resolves rows left open for a record that moved on', async () => {
    const team = await teamPod();
    const { id, decisionId } = await sendPlan(team);
    await handBacks.sweepHandBacks(hoursFromNow(49));
    // The ruling landed but its resolve never ran (a crash between the two).
    await DecisionRequest.updateOne({ _id: decisionId }, {
      $set: { status: 'ruled', ruling: { value: 'Accept', reason: 'ok', byUserId: team.bob._id, at: new Date() } },
    });
    await pool.query("UPDATE hand_backs SET status = 'plan_accepted' WHERE id = $1", [id]);
    expect(await overdueRows({ status: 'open' })).toHaveLength(2);
    await handBacks.sweepHandBacks(hoursFromNow(50));
    expect(await overdueRows({ status: 'open' })).toHaveLength(0);
  });

  test('the stale-row lookup reads every id it is given, past the per-query cap', async () => {
    const team = await teamPod();
    const { id } = await sendPlan(team);
    const ids = [...Array.from({ length: 250 }, (_, index) => `missing-${index}`), id];
    expect((await repo.findAnyByIds(ids)).map((record) => record.id)).toEqual([id]);
  });

  test('only people still in the pod are told, and the record says who was', async () => {
    const team = await teamPod();
    const { id } = await sendPlan(team);
    await Pod.updateOne({ _id: team.pod._id }, { $pull: { members: team.bob._id } });
    expect((await handBacks.sweepHandBacks(hoursFromNow(49))).overdue).toBe(1);
    const rows = await overdueRows();
    expect(rows.map((row) => String(row.recipientUserId))).toEqual([String(team.alice._id)]);
    expect((await repo.findById(id)).planOverdueTold).toEqual([String(team.alice._id)]);
  });

  test('a crash between the rows and the stamp: the next sweep stamps, and nobody gets a second email', async () => {
    const team = await teamPod();
    const { id } = await sendPlan(team);
    jest.spyOn(repo, 'stampOverdue').mockRejectedValueOnce(new Error('pg blip'));
    expect((await handBacks.sweepHandBacks(hoursFromNow(49))).overdue).toBe(0);
    expect(await overdueRows()).toHaveLength(2);
    expect((await repo.findById(id)).planOverdueAt).toBeNull();
    expect((await handBacks.sweepHandBacks(hoursFromNow(50))).overdue).toBe(1);
    expect(await overdueRows()).toHaveLength(2);
    expect(overdueEmails()).toHaveLength(2);
    expect((await repo.findById(id)).planOverdueAt).toBeInstanceOf(Date);
  });

  test('a reply in the card\'s thread leaves the row open: only a ruling or withdraw closes it', async () => {
    const team = await teamPod();
    await sendPlan(team);
    await handBacks.sweepHandBacks(hoursFromNow(49));
    const toBob = (await overdueRows()).find((row) => String(row.recipientUserId) === String(team.bob._id));
    const { resolveMentionAttentionForReply } = require('../../services/attentionItemService');
    const closed = await resolveMentionAttentionForReply({
      recipientUserId: team.bob._id, podId: team.pod._id, repliedAt: hoursFromNow(50),
      threadRootId: toBob.threadRootId, replyToMessageId: toBob.messageId,
    });
    expect(closed).toBe(0);
    expect((await AttentionItem.findById(toBob._id).lean()).status).toBe('open');
  });

  test('a ruling that lands after the sweep lists the record tells nobody', async () => {
    const team = await teamPod();
    const { id, decisionId } = await sendPlan(team);
    const listed = await repo.findById(id);
    expect((await choose(team, decisionId)).status).toBe(200);
    jest.spyOn(repo, 'listOverdue').mockImplementation(async (stage) => (stage === 'plan' ? [listed] : []));
    expect((await handBacks.sweepHandBacks(hoursFromNow(49))).overdue).toBe(0);
    expect(await overdueRows()).toHaveLength(0);
    expect(overdueEmails()).toHaveLength(0);
  });

  test('the record names everyone who holds a row, even someone who left before the retry stamped', async () => {
    const team = await teamPod();
    const { id } = await sendPlan(team);
    jest.spyOn(repo, 'stampOverdue').mockRejectedValueOnce(new Error('pg blip'));
    await handBacks.sweepHandBacks(hoursFromNow(49));
    expect(await overdueRows()).toHaveLength(2);
    await Pod.updateOne({ _id: team.pod._id }, { $pull: { members: team.bob._id } });
    expect((await handBacks.sweepHandBacks(hoursFromNow(50))).overdue).toBe(1);
    expect([...(await repo.findById(id)).planOverdueTold].sort()).toEqual(ids([team.alice, team.bob]));
  });

  test('a result handed back again after the sweep listed it is a new attempt, and is not told', async () => {
    const team = await teamPod();
    const { id, decisionId } = await sendPlan(team);
    expect((await choose(team, decisionId)).status).toBe(200);
    await handBack(team, id);
    const listed = await repo.findById(id);
    // Undone and handed back again: same status, a new hand-back time.
    await pool.query('UPDATE hand_backs SET handed_back_at = $2 WHERE id = $1', [id, hoursFromNow(1)]);
    jest.spyOn(repo, 'listOverdue').mockImplementation(async (stage) => (stage === 'result' ? [listed] : []));
    expect((await handBacks.sweepHandBacks(hoursFromNow(49))).overdue).toBe(0);
    expect(await overdueRows({ 'source.id': `${id}:result` })).toHaveLength(0);
    expect((await repo.findById(id)).handbackOverdueAt).toBeNull();
  });

  test('a sweep whose stamp loses to another adds its people to the record, keeping the first time', async () => {
    const team = await teamPod();
    const { id } = await sendPlan(team);
    // Another sweep, which saw only Alice, stamps between this sweep's rows and
    // its own stamp.
    const realStamp = repo.stampOverdue;
    const first = hoursFromNow(48.5);
    jest.spyOn(repo, 'stampOverdue').mockImplementationOnce(async (recordId, stage, told, now, attempt) => {
      await realStamp(recordId, stage, [String(team.alice._id)], first, attempt);
      return realStamp(recordId, stage, told, now, attempt);
    });
    expect((await handBacks.sweepHandBacks(hoursFromNow(49))).overdue).toBe(0);
    const record = await repo.findById(id);
    expect([...record.planOverdueTold].sort()).toEqual(ids([team.alice, team.bob]));
    expect(record.planOverdueAt.getTime()).toBe(first.getTime());
    expect(await overdueRows()).toHaveLength(2);
  });

  test('a result stamps only the attempt the sweep read', async () => {
    const team = await teamPod();
    const { id, decisionId } = await sendPlan(team);
    expect((await choose(team, decisionId)).status).toBe(200);
    await handBack(team, id);
    const { handedBackAt } = await repo.findById(id);
    expect(await repo.stampOverdue(id, 'result', [String(team.bob._id)], hoursFromNow(49), hoursFromNow(1))).toBe(false);
    expect(await repo.stampOverdue(id, 'result', [String(team.bob._id)], hoursFromNow(49), null)).toBe(false);
    expect((await repo.findById(id)).handbackOverdueAt).toBeNull();
    expect(await repo.stampOverdue(id, 'result', [String(team.bob._id)], hoursFromNow(49), handedBackAt)).toBe(true);
  });

  test('a plan stamp on a plan already ruled is refused, and the stage stays unstamped', async () => {
    const team = await teamPod();
    const { id, decisionId } = await sendPlan(team);
    expect((await choose(team, decisionId)).status).toBe(200);
    expect(await repo.stampOverdue(id, 'plan', [String(team.alice._id)], hoursFromNow(49))).toBe(false);
    expect(await repo.findById(id)).toMatchObject({ planOverdueAt: null, planOverdueTold: null });
  });

  test('a result whose card is not attached yet is neither told nor stamped; once attached, it is', async () => {
    const team = await teamPod();
    const { id, decisionId } = await sendPlan(team);
    expect((await choose(team, decisionId)).status).toBe(200);
    await handBack(team, id);
    // The card post or its attach failed and recovery hasn't run: the record
    // carries no card id. Stamped now, an undo and a new attempt would never be
    // listed again.
    const realFind = repo.findById;
    const spy = jest.spyOn(repo, 'findById').mockImplementation(async (recordId) => {
      const found = await realFind(recordId);
      return found && { ...found, handbackDecisionId: null };
    });
    expect((await handBacks.sweepHandBacks(hoursFromNow(49))).overdue).toBe(0);
    expect(await overdueRows({ 'source.id': `${id}:result` })).toHaveLength(0);
    spy.mockRestore();
    expect((await repo.findById(id)).handbackOverdueAt).toBeNull();
    expect((await handBacks.sweepHandBacks(hoursFromNow(49))).overdue).toBe(1);
    expect(await overdueRows({ 'source.id': `${id}:result` })).toHaveLength(2);
  });

  test('a stage whose card is not attached does not keep an attached one off a full list', async () => {
    const waiting = await sendPlan(await teamPod());
    const attached = await sendPlan(await teamPod());
    await pool.query('UPDATE hand_backs SET plan_decision_id = NULL, created_at = $2 WHERE id = $1', [waiting.id, hoursFromNow(-60)]);
    await pool.query('UPDATE hand_backs SET created_at = $2 WHERE id = $1', [attached.id, hoursFromNow(-50)]);
    // One record per list: the older, unattached stage would take the slot.
    const listed = await repo.listOverdue('plan', hoursFromNow(-48), hoursFromNow(-14 * 24), 1);
    expect(listed.map((row) => row.id)).toEqual([attached.id]);
  });

  test('two sweeps that lost the stamp and merge at once keep both their people and the first time', async () => {
    const team = await teamPod();
    const { id } = await sendPlan(team);
    const first = hoursFromNow(49);
    expect(await repo.stampOverdue(id, 'plan', [String(team.alice._id)], first)).toBe(true);
    // Both read the list before either writes.
    const real = pool.query.bind(pool);
    let reads = 0;
    let bothRead;
    const gate = new Promise((resolve) => { bothRead = resolve; });
    jest.spyOn(pool, 'query').mockImplementation(async (text, params) => {
      const sql = String(text).trim();
      if (sql.startsWith('UPDATE hand_backs SET plan_overdue_told')) await gate;
      const result = await real(text, params);
      if (sql.startsWith('SELECT plan_overdue_told')) {
        reads += 1;
        if (reads === 2) bothRead();
      }
      return result;
    });
    await Promise.all([
      repo.addOverdueTold(id, 'plan', [String(team.bob._id)]),
      repo.addOverdueTold(id, 'plan', ['someone-else']),
    ]);
    pool.query.mockRestore();
    const record = await repo.findById(id);
    expect([...record.planOverdueTold].sort()).toEqual([String(team.alice._id), String(team.bob._id), 'someone-else'].sort());
    expect(record.planOverdueAt.getTime()).toBe(first.getTime());
  });

  test('a row marked handled before the retry stamps stays handled, and sends nothing', async () => {
    const team = await teamPod();
    await sendPlan(team);
    jest.spyOn(repo, 'stampOverdue').mockRejectedValueOnce(new Error('pg blip'));
    await handBacks.sweepHandBacks(hoursFromNow(49));
    const toBob = (await overdueRows()).find((row) => String(row.recipientUserId) === String(team.bob._id));
    const { acknowledgeAttention } = require('../../services/attentionItemService');
    expect(await acknowledgeAttention(String(team.bob._id), String(toBob._id))).toEqual({ success: true });
    expect((await handBacks.sweepHandBacks(hoursFromNow(50))).overdue).toBe(1);
    expect((await AttentionItem.findById(toBob._id).lean()).status).toBe('resolved');
    expect(overdueEmails()).toHaveLength(2);
  });

  test('a card that had waited more than 14 days past the overdue time is left alone', async () => {
    const team = await teamPod();
    const { id } = await sendPlan(team);
    expect((await handBacks.sweepHandBacks(hoursFromNow(48 + 14 * 24 + 1))).overdue).toBe(0);
    expect(await overdueRows()).toHaveLength(0);
    expect((await repo.findById(id)).planOverdueAt).toBeNull();
  });

  test('HAND_BACK_OVERDUE_HOURS sets the time, clamped to 1-720, and anything else means 48', async () => {
    expect(handBacks.overdueHours()).toBe(48);
    process.env.HAND_BACK_OVERDUE_HOURS = '6';
    expect(handBacks.overdueHours()).toBe(6);
    process.env.HAND_BACK_OVERDUE_HOURS = '0';
    expect(handBacks.overdueHours()).toBe(1);
    process.env.HAND_BACK_OVERDUE_HOURS = '100000';
    expect(handBacks.overdueHours()).toBe(720);
    process.env.HAND_BACK_OVERDUE_HOURS = 'soon';
    expect(handBacks.overdueHours()).toBe(48);

    process.env.HAND_BACK_OVERDUE_HOURS = '1';
    const team = await teamPod();
    await sendPlan(team);
    expect((await handBacks.sweepHandBacks(hoursFromNow(2))).overdue).toBe(1);
    expect((await overdueRows())[0].detail).toContain('2 hours ago');
    expect((await overdueRows())[0].i18n.detail.params.age).toEqual({ key: 'durationHours', params: { count: 2 } });
  });

  test('the pod read returns when a stage went overdue and who was told', async () => {
    const team = await teamPod();
    const { id } = await sendPlan(team);
    await handBacks.sweepHandBacks(hoursFromNow(49));
    const res = await request(app).get(`/api/pods/${team.pod._id}/hand-backs`).query({ ids: id })
      .set('Authorization', `Bearer ${jwt.sign({ id: String(team.alice._id) }, process.env.JWT_SECRET)}`)
      .expect(200);
    const [record] = res.body.handBacks;
    expect(record.planOverdueAt).toBeTruthy();
    expect([...record.planOverdueTold].sort()).toEqual(ids([team.alice, team.bob]));
    expect(record.handbackOverdueAt).toBeNull();
    expect(res.body.people[String(team.bob._id)]).toBe(team.bob.username);
  });
});
