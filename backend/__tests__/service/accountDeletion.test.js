const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const { createHash } = require('crypto');
const { setupMongoDb, closeMongoDb, clearMongoDb, setupPgDb, closePgDb, clearPgDb } = require('../utils/testUtils');
const { createPersonRecordTables } = require('../utils/personRecordTombstones');
let mockPg;
jest.mock('../../config/db-pg', () => ({ pool: { query: (...args) => mockPg.query(...args) } }));
const mockStripe = { subscriptions: { cancel: jest.fn().mockResolvedValue({ status: 'canceled' }) } };
jest.mock('../../services/billingService', () => {
  const { cancelSubscriptionForDeletion } = jest.requireActual('../../services/billingService');
  return {
    stripe: () => mockStripe,
    cancelSubscriptionForDeletion: (userId, billing) => cancelSubscriptionForDeletion(userId, billing, () => mockStripe),
  };
});
const User = require('../../models/User');
const File = require('../../models/File');
const Pod = require('../../models/Pod');
const authController = require('../../controllers/authController');
const MediaObject = require('../../models/MediaObject');
const DeviceAuthorization = require('../../models/DeviceAuthorization');
const OAuthLoginState = require('../../models/OAuthLoginState');
const AgentCredential = require('../../models/AgentCredential');
const AgentMemory = require('../../models/AgentMemory');
const { AgentInstallation } = require('../../models/AgentRegistry');
const SchedulerLease = require('../../models/SchedulerHeartbeatLease');
const { issueRuntimeTokenForAgent } = require('../../routes/registry/tokens');
const agentRuntimeAuth = require('../../middleware/agentRuntimeAuth');
const { sweepAccountDeletions } = require('../../services/accountDeletionService');
const { soloPodSettle } = require('../../services/soloPodService');
const AccountDeletion = require('../../models/AccountDeletion');
const { issueSessionToken } = require('../../services/sessionTokenService');
const { getObjectStore } = require('../../services/objectStore');
const oauthController = require('../../controllers/oauthController');
const auth = require('../../middleware/auth');
const { socketAuthMiddleware } = require('../../middleware/socketAuth');
const routes = require('../../routes/users');
const uploads = require('../../routes/uploads');
const adminRoutes = require('../../routes/admin/users');
const password = 'Delete-this-account-123!';
const makeUser = (fields = {}) => User.create({ username: `person-${Math.random().toString(16).slice(2)}`,
  email: `${Math.random()}@example.test`, password, ...fields });
let ip = 0;
const deletion = (app, token, body = { confirmation: 'DELETE', password }) => request(app)
  .delete('/api/users/me').set('cf-connecting-ip', `192.0.2.${++ip}`)
  .set('Authorization', `Bearer ${token}`).send(body);
const addFile = async (owner, name, legacy = false) => {
  if (!legacy) await getObjectStore().put(name, Buffer.from('private'), 'image/png');
  return File.create({ fileName: name, originalName: name, contentType: 'image/png', size: 7,
    uploadedBy: owner._id, ...(legacy ? { data: Buffer.from('legacy') } : {}) });
};

describe('Self-serve account deletion', () => {
  let app;
  const chain = () => mockPg.query(
    "INSERT INTO record_chains (id, pod_id, run_id) VALUES (1, 'pod', 'run') ON CONFLICT (id) DO NOTHING",
  );
  const opening = async (subject) => {
    await chain();
    return mockPg.query(
      "INSERT INTO record_openings (chain_id, seq, commitment, field, subject, value, salt) VALUES (1, 1, $1, 'data.decidedBy', $2, $3, $4)",
      [`c1:${'a'.repeat(64)}`, subject, subject, 'b'.repeat(32)],
    );
  };
  const openingsOf = async (subject) => (await mockPg.query('SELECT 1 FROM record_openings WHERE subject = $1', [subject])).rows.length;
  beforeAll(async () => {
    // One pass checks and deletes a solo pod here; the wait between its two
    // checks is covered in accountDeletionSoloPods.test.js.
    soloPodSettle.ms = 0;
    process.env.JWT_SECRET = 'account-deletion-service-test';
    await setupMongoDb();
    mockPg = await setupPgDb();
    await createPersonRecordTables(mockPg);
    await mockPg.query(`CREATE TABLE IF NOT EXISTS users (_id VARCHAR(24) PRIMARY KEY,
      username VARCHAR(100), profile_picture TEXT, is_bot BOOLEAN DEFAULT false,
      created_at TIMESTAMPTZ DEFAULT NOW(), updated_at TIMESTAMPTZ DEFAULT NOW())`);
    // A deleted pod's claims go with it (F718).
    await mockPg.query(`CREATE TABLE IF NOT EXISTS message_claims (message_id TEXT PRIMARY KEY,
      pod_id TEXT NOT NULL, claimed_by TEXT NOT NULL, expires_at TIMESTAMPTZ NOT NULL)`);
    // The solo-pod check reads reactions (F718).
    await mockPg.query(`CREATE TABLE IF NOT EXISTS message_reactions (id SERIAL PRIMARY KEY,
      message_id TEXT NOT NULL, user_id VARCHAR(24) NOT NULL, emoji VARCHAR(32) NOT NULL)`);
    // A solo pod's cascade must finish every part (requireAll), and since F714
    // one part deletes its hand-back records, so pg-mem needs that table too.
    if (process.env.INTEGRATION_TEST !== 'true') {
      // eslint-disable-next-line global-require
      const { readFileSync } = require('fs');
      // eslint-disable-next-line global-require
      const { join } = require('path');
      await mockPg.query(readFileSync(join(__dirname, '../../config/migrations/0029_hand_backs.sql'), 'utf8'));
      // F765: account deletion clears the work snapshots on hand-backs.
      await mockPg.query(readFileSync(join(__dirname, '../../config/migrations/0041_hand_back_work_snapshot.sql'), 'utf8'));
      // F788: account deletion clears the setter on agent review dates.
      await mockPg.query(readFileSync(join(__dirname, '../../config/migrations/0048_agent_reviews.sql'), 'utf8'));
      // A person's turn usage rows go with their account.
      await mockPg.query(readFileSync(join(__dirname, '../../config/migrations/0049_agent_turn_usage.sql'), 'utf8'));
      await mockPg.query(readFileSync(join(__dirname, '../../config/migrations/0050_agent_run_reports.sql'), 'utf8'));
    }
    app = express(); app.use(express.json());
    app.use('/api/users', routes); app.use('/api/uploads', uploads);
    app.use('/api/admin/users', adminRoutes);
    const probeLimit = require('express-rate-limit')({ windowMs: 60000, max: 1000 });
    app.get('/session-probe', probeLimit, auth, (_req, res) => res.sendStatus(204));
    app.post('/session-probe', probeLimit, auth, (_req, res) => res.sendStatus(204));
    const recovery = express.Router();
    recovery.get('/user', probeLimit, auth, authController.getCurrentUser);
    recovery.get('/profile', probeLimit, auth, (_req, res) => res.sendStatus(204));
    app.use('/api/auth', recovery);
    app.get('/runtime-probe', probeLimit, agentRuntimeAuth, (_req, res) => res.sendStatus(204));
    // Reuse one listener across the counted loops and nested requests instead
    // of allocating a fresh ephemeral port for every supertest request.
    app = app.listen(0);
  });
  afterEach(async () => {
    await clearMongoDb(); await mockPg.query('DELETE FROM message_reactions'); await clearPgDb();
    await mockPg.query('DELETE FROM record_openings');
    await mockPg.query("DELETE FROM record_chains WHERE run_id = 'run'");
    await mockPg.query('DELETE FROM users');
  });
  afterAll(async () => { await new Promise((resolve) => app.close(resolve)); await closeMongoDb(); await closePgDb(); });

  // F398: the privacy policy says deleting the account deletes the setup-step records.
  it('deletes the person\'s setup-step and usage records on both delete paths, and nobody else\'s (F398)', async () => {
    const mongoose = require('mongoose');
    const rows = () => mongoose.connection.db.collection('byo_telemetry');
    const count = (person) => rows().countDocuments({ userId: { $in: [String(person._id), person._id] } });
    const user = await makeUser();
    const other = await makeUser();
    await rows().insertMany([
      { userId: String(user._id), step: 'byo-opened', at: new Date() },
      { userId: user._id, step: 'seat-registered', at: new Date() },
      { userId: String(other._id), step: 'byo-opened', at: new Date() },
    ]);
    // F399: usage events go the same way.
    const events = () => mongoose.connection.db.collection('ui_events');
    await events().insertMany([{ userId: user._id, name: 'app-open', at: new Date() }, { userId: other._id, name: 'app-open', at: new Date() }]);
    await deletion(app, issueSessionToken(user)).expect(204);
    expect(await count(user)).toBe(0);
    expect(await count(other)).toBe(1);
    expect(await events().countDocuments({ userId: user._id })).toBe(0);
    expect(await events().countDocuments({ userId: other._id })).toBe(1);

    const admin = await makeUser({ role: 'admin' });
    await request(app).delete(`/api/admin/users/${other._id}`).set('Authorization', `Bearer ${issueSessionToken(admin)}`).expect(200);
    await sweepAccountDeletions();
    expect(await count(other)).toBe(0);
    expect(await events().countDocuments({ userId: other._id })).toBe(0);
  });

  // F850: records about a person go with the account, on both delete paths.
  it('deletes the records about the person on both delete paths, and nobody else\'s (F850)', async () => {
    const AuditLog = require('../../models/AuditLog');
    const StalledConnectEpisode = require('../../models/StalledConnectEpisode');
    const WaitlistRequest = require('../../models/WaitlistRequest');
    const user = await makeUser();
    const other = await makeUser();
    for (const person of [user, other]) {
      const who = String(person._id);
      /* eslint-disable no-await-in-loop */
      await AuditLog.collection.insertOne({ action: 'pod.renamed', userId: person._id, createdAt: new Date() });
      await StalledConnectEpisode.collection.insertOne({
        installationId: person._id, installedBy: person._id, tokenIssuedAt: new Date(), status: 'open',
      });
      await WaitlistRequest.collection.insertOne({ email: person.email, status: 'pending', createdAt: new Date() });
      await mockPg.query("INSERT INTO pod_visits (user_id, pod_id, opened_at) VALUES ($1, 'p', now())", [who]);
      await mockPg.query(
        `INSERT INTO tool_calls (call_id, grant_id, agent_user_id, tool, args_digest, outcome, credential_owner_id, provider_repo)
         VALUES ($1, 'g', 'agent', 't', $2, 'ok', $3, 'r')`,
        [`call-${who}`, 'a'.repeat(64), who],
      );
      /* eslint-enable no-await-in-loop */
    }
    const left = async (person) => {
      const who = String(person._id);
      return {
        mongo: [await AuditLog.countDocuments({ userId: person._id }),
          await StalledConnectEpisode.countDocuments({ installedBy: person._id }),
          await WaitlistRequest.countDocuments({ email: person.email })],
        visits: (await mockPg.query('SELECT 1 FROM pod_visits WHERE user_id = $1', [who])).rows.length,
        call: (await mockPg.query('SELECT credential_owner_id, provider_repo FROM tool_calls WHERE call_id = $1', [`call-${who}`])).rows,
      };
    };
    const gone = { mongo: [0, 0, 0], visits: 0, call: [{ credential_owner_id: null, provider_repo: null }] };
    await deletion(app, issueSessionToken(user)).expect(204);
    expect(await left(user)).toEqual(gone);
    expect(await left(other)).toEqual({
      mongo: [1, 1, 1], visits: 1, call: [{ credential_owner_id: String(other._id), provider_repo: 'r' }],
    });

    const admin = await makeUser({ role: 'admin' });
    await request(app).delete(`/api/admin/users/${other._id}`).set('Authorization', `Bearer ${issueSessionToken(admin)}`).expect(200);
    await sweepAccountDeletions();
    expect(await left(other)).toEqual(gone);
  });

  it('deletes their own agents\' turn usage on both delete paths, in a pod that stays, and nobody else\'s', async () => {
    const user = await makeUser();
    const other = await makeUser();
    const pod = await Pod.create({ name: 'Stays', createdBy: other._id, members: [user._id, other._id] });
    const add = (owner) => mockPg.query(
      `INSERT INTO agent_turn_usage (pod_id, owner_user_id, agent_user_id, adapter, wake, events, resumed, outcome)
       VALUES ($1, $2, 'seat', 'claude', 'chat.mention', 1, true, 'posted')`,
      [String(pod._id), String(owner._id)],
    );
    const owners = async () => (await mockPg.query('SELECT owner_user_id FROM agent_turn_usage')).rows.map((row) => row.owner_user_id);
    await add(user); await add(other);
    await deletion(app, issueSessionToken(user)).expect(204);
    expect(await Pod.exists({ _id: pod._id })).toBeTruthy();
    expect(await owners()).toEqual([String(other._id)]);
    // A turn already past its check when the account went is caught by the sweep.
    await add(user);
    await sweepAccountDeletions();
    expect(await owners()).toEqual([String(other._id)]);

    const admin = await makeUser({ role: 'admin' });
    await Pod.updateOne({ _id: pod._id }, { $push: { members: admin._id } });
    await request(app).delete(`/api/admin/users/${other._id}`).set('Authorization', `Bearer ${issueSessionToken(admin)}`).expect(200);
    await sweepAccountDeletions();
    expect(await Pod.exists({ _id: pod._id })).toBeTruthy();
    expect(await owners()).toEqual([]);
  });

  // F788: the setter's id leaves the agent review dates they set; the dates stay.
  it('clears the person as setter of agent review dates on both delete paths, and nobody else (F788)', async () => {
    const reviews = require('../../repositories/agentReviewRepository');
    const user = await makeUser();
    const other = await makeUser();
    await reviews.setReview('agent-a', '2099-01-01', String(user._id), null);
    await reviews.setReview('agent-b', '2099-02-02', String(other._id), null);
    await deletion(app, issueSessionToken(user)).expect(204);
    expect(await reviews.getReview('agent-a')).toMatchObject({ reviewBy: '2099-01-01', setBy: null });
    expect(await reviews.getReview('agent-b')).toMatchObject({ reviewBy: '2099-02-02', setBy: String(other._id) });

    const admin = await makeUser({ role: 'admin' });
    await request(app).delete(`/api/admin/users/${other._id}`).set('Authorization', `Bearer ${issueSessionToken(admin)}`).expect(200);
    await sweepAccountDeletions();
    expect(await reviews.getReview('agent-b')).toMatchObject({ reviewBy: '2099-02-02', setBy: null });
    await mockPg.query('DELETE FROM agent_reviews');
  });

  it('clears why their agents stopped on both delete paths, and leaves another owner\'s (F840)', async () => {
    const user = await makeUser();
    const other = await makeUser();
    const agent = async (name, fields) => {
      const row = await User.create({ username: name, email: `${name}@example.test`, password, isBot: true, botType: 'agent' });
      await User.updateOne({ _id: row._id }, { $set: {
        'botMetadata.agentName': name,
        'botMetadata.listenBlocked': { reason: 'node-too-old', harness: null, at: new Date() },
        'botMetadata.harnessMissing': { harness: 'claude', at: new Date() },
        ...fields,
      } });
      return row._id;
    };
    const installs = (agentName, installedBy) => AgentInstallation.create({
      agentName, instanceId: 'default', podId: new (require('mongoose').Types.ObjectId)(), installedBy, version: '1.0.0', status: 'active',
    });
    const reasons = async (id) => {
      const row = await User.findById(id).lean();
      return [row.botMetadata.listenBlocked, row.botMetadata.harnessMissing].filter(Boolean).length;
    };
    const owned = await agent('stop-owned', { 'botMetadata.ownerUserId': String(user._id) });
    const installed = await agent('stop-installed', {});
    await installs('stop-installed', user._id);
    const handedOver = await agent('stop-handed', { 'botMetadata.ownerUserId': String(other._id) });
    await installs('stop-handed', user._id);
    // Nobody is on record as its owner, and someone else still has it placed.
    const shared = await agent('stop-shared', {});
    await installs('stop-shared', user._id);
    await installs('stop-shared', other._id);

    await deletion(app, issueSessionToken(user)).expect(204);
    expect(await reasons(owned)).toBe(0);
    expect(await reasons(installed)).toBe(0);
    expect(await reasons(handedOver)).toBe(2);
    expect(await reasons(shared)).toBe(2);

    const admin = await makeUser({ role: 'admin' });
    await request(app).delete(`/api/admin/users/${other._id}`).set('Authorization', `Bearer ${issueSessionToken(admin)}`).expect(200);
    await sweepAccountDeletions();
    expect(await reasons(handedOver)).toBe(0);
    expect(await reasons(shared)).toBe(0);
  });

  it('deletes what the person\'s connect lines reported on both delete paths, and nobody else\'s (F840)', async () => {
    const reports = require('../../services/agentRunReportService');
    const user = await makeUser();
    const other = await makeUser();
    const report = async (owner, letter) => {
      const code = `cmc_${letter.repeat(22)}`;
      await reports.rememberRunCode({ code, agentUserId: `agent-${letter}`, ownerUserId: owner._id });
      await reports.recordRunReport(code, { stage: 'started', at: new Date() });
    };
    await report(user, 'a');
    await report(other, 'b');
    const owners = async () => Promise.all(['agent_run_codes', 'agent_run_reports'].map(async (table) => (
      (await mockPg.query(`SELECT owner_user_id FROM ${table}`)).rows.map((row) => row.owner_user_id))));
    await deletion(app, issueSessionToken(user)).expect(204);
    expect(await owners()).toEqual([[String(other._id)], [String(other._id)]]);

    const admin = await makeUser({ role: 'admin' });
    await request(app).delete(`/api/admin/users/${other._id}`).set('Authorization', `Bearer ${issueSessionToken(admin)}`).expect(200);
    await sweepAccountDeletions();
    expect(await owners()).toEqual([[], []]);
  });

  it('takes the person\'s ids off record lines on both delete paths, and nobody else\'s (F265)', async () => {
    const user = await makeUser();
    const other = await makeUser();
    await opening(String(user._id));
    await mockPg.query(
      "INSERT INTO record_openings (chain_id, seq, commitment, field, subject, value, salt) VALUES (1, 2, $1, 'data.doneBy', $2, $3, $4)",
      [`c1:${'c'.repeat(64)}`, String(other._id), String(other._id), 'd'.repeat(32)],
    );
    const self = await deletion(app, issueSessionToken(user));
    expect(self.status).toBe(204);
    expect(await openingsOf(String(user._id))).toBe(0);
    expect(await openingsOf(String(other._id))).toBe(1);
    const admin = await makeUser({ role: 'admin' });
    const byAdmin = await request(app).delete(`/api/admin/users/${other._id}`).set('Authorization', `Bearer ${issueSessionToken(admin)}`);
    expect(byAdmin.status).toBe(200);
    expect(await openingsOf(String(other._id))).toBe(0);
  });

  it.each(['self-serve', 'admin'])('after a %s delete an agent keeps its owner, and the sweep clears the late line it writes (F265)', async (path) => {
    const { agentActor } = require('../../services/recordService');
    const { commitRecordLine } = require('../../services/recordCommitments');
    const owner = await makeUser();
    const admin = await makeUser({ role: 'admin' });
    const bot = await makeUser({ isBot: true, botMetadata: { agentName: 'kept', ownerUserId: String(owner._id) } });
    if (path === 'admin') {
      await request(app).delete(`/api/admin/users/${owner._id}`).set('Authorization', `Bearer ${issueSessionToken(admin)}`).expect(200);
    } else {
      await deletion(app, issueSessionToken(owner)).expect(204);
    }
    // The owner stays: without it, the next caller is stamped as the agent's owner.
    const actor = agentActor(await User.findById(bot._id).lean());
    expect(actor.owner).toBe(String(owner._id));
    expect(await AccountDeletion.exists({ _id: owner._id })).toBeTruthy();
    const [row] = commitRecordLine({ kind: 'tool.call', actor, data: {} }).openings;
    expect(row).toMatchObject({ subject: String(owner._id), field: 'actor.owner' });
    await chain();
    await mockPg.query(
      'INSERT INTO record_openings (chain_id, seq, commitment, field, subject, value, salt) VALUES (1, 1, $1, $2, $3, $4, $5)',
      [row.commitment, row.field, row.subject, row.value, row.salt],
    );
    await sweepAccountDeletions();
    expect(await openingsOf(String(owner._id))).toBe(0);
  });

  it('an admin delete a pending self-deletion refuses takes none of the person\'s ids, and if billing then fails they keep them (F265)', async () => {
    const admin = await makeUser({ role: 'admin' });
    const user = await makeUser();
    await opening(String(user._id));
    await User.updateOne({ _id: user._id }, { $set: { accountDeletionRequestedAt: new Date() } });
    const refused = await request(app).delete(`/api/admin/users/${user.id}`).set('Authorization', `Bearer ${issueSessionToken(admin)}`);
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('ACCOUNT_CHANGED');
    expect(await openingsOf(String(user._id))).toBe(1);
    expect(await AccountDeletion.exists({ _id: user.id })).toBeNull();
    await sweepAccountDeletions();
    expect(await openingsOf(String(user._id))).toBe(1);
  });

  it('an admin delete that crashes after the row goes still leaves the sweep a receipt (F265)', async () => {
    const admin = await makeUser({ role: 'admin' });
    const user = await makeUser();
    await opening(String(user._id));
    const find = jest.spyOn(User, 'findOneAndDelete').mockImplementationOnce(async function deleteThenDie(filter) {
      expect(await AccountDeletion.exists({ _id: user._id })).toBeTruthy();
      find.mockRestore();
      await User.findOneAndDelete(filter);
      throw new Error('process died here');
    });
    await request(app).delete(`/api/admin/users/${user.id}`).set('Authorization', `Bearer ${issueSessionToken(admin)}`);
    expect(await User.findById(user.id)).toBeNull();
    await sweepAccountDeletions();
    expect(await openingsOf(String(user._id))).toBe(0);
  });

  it('an admin delete leaves a receipt, and the sweep then removes the person\'s files (F265)', async () => {
    const admin = await makeUser({ role: 'admin' });
    const user = await makeUser();
    const other = await makeUser();
    await addFile(user, 'admin-swept.png', true);
    await addFile(other, 'admin-kept.png', true);
    await request(app).delete(`/api/admin/users/${user.id}`).set('Authorization', `Bearer ${issueSessionToken(admin)}`).expect(200);
    expect(await AccountDeletion.exists({ _id: user.id })).toBeTruthy();
    expect(await File.countDocuments({ uploadedBy: user._id })).toBe(1);
    await sweepAccountDeletions();
    expect(await File.countDocuments({ uploadedBy: user._id })).toBe(0);
    expect(await File.countDocuments({ uploadedBy: other._id })).toBe(1);
  });

  // F819: a pod's last chat recap outlives the daily clean-up, so it goes here,
  // with the copies pod memory keeps of every recap.
  it('removes the recaps of pods the person wrote in and their copies, once, on both delete paths (F819)', async () => {
    const mongoose = require('mongoose');
    const Summary = require('../../models/Summary');
    const PodAsset = require('../../models/PodAsset');
    const admin = await makeUser({ role: 'admin' });
    const [user, other, stays] = [await makeUser(), await makeUser(), await makeUser()];
    const [theirs, swept, elsewhere] = [0, 1, 2].map(() => String(new mongoose.Types.ObjectId()));
    const wrote = (id, podId, author) => mockPg.query(
      'INSERT INTO messages (id, pod_id, user_id, content) VALUES ($1, $2, $3, $4)',
      [id, podId, String(author._id), 'hello'],
    );
    // messages.pod_id references pods, and messages.id is a number, on real Postgres.
    await Promise.all([theirs, swept, elsewhere].map((podId) => mockPg.query(
      'INSERT INTO pods (id,name,type,created_by) VALUES ($1,$2,$3,$4)', [podId, 'p', 'chat', String(stays._id)],
    )));
    await wrote('1', theirs, user);
    await wrote('2', swept, other);
    await wrote('3', elsewhere, stays);
    const recap = (podId) => Promise.all([
      Summary.create({
        type: 'chats', podId, title: 't', content: 'c', timeRange: { start: new Date(), end: new Date() },
      }),
      PodAsset.create({
        type: 'summary', sourceType: 'chat-summary', podId, title: 't', content: 'c', metadata: { summaryType: 'chats', read: null },
      }),
    ]);
    const [note, before] = await PodAsset.create([
      { type: 'memory', podId: theirs, title: 'A note they chose to keep' },
      // A copy saved before the rule has no `read`. Only the script takes those.
      {
        type: 'summary', sourceType: 'chat-summary', podId: theirs, title: 'before', content: 'c', metadata: { summaryType: 'chats' },
      },
    ]);
    await Promise.all([recap(theirs), recap(swept), recap(elsewhere)]);
    const has = async (podId) => {
      const kept = await Promise.all([Summary.exists({ podId }), PodAsset.exists({ podId, type: 'summary', title: 't' })]);
      // A recap and its copy go together.
      expect(Boolean(kept[0])).toBe(Boolean(kept[1]));
      return Boolean(kept[0]);
    };

    await deletion(app, issueSessionToken(user)).expect(204);
    expect([await has(theirs), await has(swept), await has(elsewhere)]).toEqual([false, true, true]);

    await request(app).delete(`/api/admin/users/${other._id}`).set('Authorization', `Bearer ${issueSessionToken(admin)}`).expect(200);
    await sweepAccountDeletions();
    expect([await has(swept), await has(elsewhere)]).toEqual([false, true]);

    // A recap written afterwards names no one deleted, so later rounds keep it.
    await recap(theirs);
    await sweepAccountDeletions();
    expect(await has(theirs)).toBe(true);

    // Unless it was saved by a run that may have read the name: an hour on, one
    // more pass takes what was saved inside that hour, and only that pass.
    await AccountDeletion.updateOne({ _id: user._id }, { $set: { recapsDeletedAt: new Date(Date.now() - 3600000) } });
    await sweepAccountDeletions();
    expect(await has(theirs)).toBe(false);
    await recap(theirs);
    await sweepAccountDeletions();
    expect(await has(theirs)).toBe(true);
    expect(await PodAsset.countDocuments({ _id: { $in: [note._id, before._id] } })).toBe(2);
  });

  it('removes their digests, and the lines that quote them from anyone else\'s', async () => {
    const Summary = require('../../models/Summary');
    // The user wrote nothing that's left, so there is no pod to look in.
    const [user, other, stays] = [await makeUser(), await makeUser(), await makeUser()];
    const line = (author) => `${author.username} in Launch: hello`;
    const digest = (owner, quoted) => Summary.create({
      type: 'daily-digest',
      title: 't',
      content: ['Waiting on you: Approve it', ...quoted.map(line)].map((text) => `- ${text}`).join('\n'),
      timeRange: { start: new Date(), end: new Date() },
      metadata: {
        totalItems: 1 + quoted.length,
        userId: String(owner._id),
        quotes: quoted.map((author, i) => ({ line: line(author), messageId: String(i + 1), userId: String(author._id) })),
      },
    });
    const [own, others] = await Promise.all([digest(user, [other]), digest(other, [user, stays])]);
    const expectWithout = async ({ _id }) => expect(await Summary.findById(_id).lean()).toMatchObject({
      content: `- Waiting on you: Approve it\n- ${line(stays)}`,
      metadata: { totalItems: 2, quotes: [{ line: line(stays), messageId: '2', userId: String(stays._id) }] },
    });

    await deletion(app, issueSessionToken(user)).expect(204);
    expect(await Summary.exists({ _id: own._id })).toBeNull();
    await expectWithout(others);

    // One saved by a run that had already read the name goes an hour on.
    const late = await digest(other, [user, stays]);
    await AccountDeletion.updateOne({ _id: user._id }, { $set: { recapsDeletedAt: new Date(Date.now() - 3600000) } });
    await sweepAccountDeletions();
    await expectWithout(late);
  });

  it('keeps the decisions they made, without their name, on both delete paths', async () => {
    const mongoose = require('mongoose');
    const DecisionRequest = require('../../models/DecisionRequest');
    const admin = await makeUser({ role: 'admin' });
    const [user, other, stays] = [await makeUser(), await makeUser(), await makeUser()];
    const card = (more) => DecisionRequest.create({
      podId: new mongoose.Types.ObjectId(), agentUserId: new mongoose.Types.ObjectId(), agentName: 'nova',
      decisionClass: 'strategy', title: 'Pick one', question: 'Which?', options: [{ label: 'Ship' }, { label: 'Hold' }], ...more,
    });
    const named = (who) => ({ userId: who._id, username: who.username });
    const rows = await Promise.all([user, other, stays].flatMap((who) => [
      card({
        status: 'ruled', deciders: [named(who), named(stays)],
        ruling: { value: 'after lunch', byUserId: who._id, byUsername: who.username, at: new Date(), messageId: '1' },
      }),
      card({ status: 'closed', closedAt: new Date(), closedBy: named(who) }),
    ]));
    const read = () => Promise.all(rows.map((row) => DecisionRequest.findById(row._id).lean()));
    const before = await read();

    await deletion(app, issueSessionToken(user)).expect(204);
    await request(app).delete(`/api/admin/users/${other._id}`).set('Authorization', `Bearer ${issueSessionToken(admin)}`).expect(200);
    await sweepAccountDeletions();

    const gone = 'Deleted user';
    const anonymous = (row) => (row.ruling ? {
      ...row, ruling: { ...row.ruling, byUsername: gone }, deciders: [{ ...row.deciders[0], username: gone }, row.deciders[1]],
    } : { ...row, closedBy: { ...row.closedBy, username: gone } });
    // The last two are by someone who stays, and nothing about them changes.
    expect(await read()).toEqual([...before.slice(0, 4).map(anonymous), ...before.slice(4)]);
  });

  it('counts a recap pass only once the name is gone (F819)', async () => {
    const mongoose = require('mongoose');
    const Summary = require('../../models/Summary');
    const admin = await makeUser({ role: 'admin' });
    const user = await makeUser();
    const podId = String(new mongoose.Types.ObjectId());
    await mockPg.query('INSERT INTO pods (id,name,type,created_by) VALUES ($1,$2,$3,$4)',
      [podId, 'p', 'chat', String(admin._id)]);
    await mockPg.query('INSERT INTO messages (id,pod_id,user_id,content) VALUES ($1,$2,$3,$4)',
      ['1', podId, String(user._id), 'hello']);
    const recap = () => Summary.create({
      type: 'chats', podId, title: 't', content: 'c', timeRange: { start: new Date(), end: new Date() },
    });
    const stamped = async () => (await AccountDeletion.findById(user._id).lean()).recapsDeletedAt;
    await request(app).delete(`/api/admin/users/${user._id}`).set('Authorization', `Bearer ${issueSessionToken(admin)}`).expect(200);

    const real = mockPg.query.bind(mockPg);
    const down = jest.spyOn(mockPg, 'query').mockImplementation((sql, params) => (
      /^\s*UPDATE users SET username/.test(sql) ? Promise.reject(new Error('pg down')) : real(sql, params)
    ));
    const logs = ['warn', 'error'].map((level) => jest.spyOn(console, level).mockImplementation(() => {}));
    try {
      await recap();
      await expect(sweepAccountDeletions()).rejects.toThrow('cleanup failed');
      expect(await Summary.exists({ podId })).toBeNull();
      expect(await stamped()).toBeFalsy();
    } finally {
      [down, ...logs].forEach((spy) => spy.mockRestore());
    }

    await recap();
    await sweepAccountDeletions();
    expect(await Summary.exists({ podId })).toBeNull();
    expect(await stamped()).toBeTruthy();
  });

  it('deletes own bytes and legacy uploads, revokes credentials, preserves agents and other users', async () => {
    const deviceToken = 'cm_delete-device';
    const human = await makeUser({ deviceTokens: [{
      tokenHash: createHash('sha256').update(deviceToken).digest('hex'), label: 'Laptop' }] });
    const apiToken = human.generateApiToken(); await human.save();
    await request(app).get('/api/users/profile').set('Authorization', `Bearer ${apiToken}`).expect(200);
    const other = await makeUser();
    const agent = await makeUser({ isBot: true });
    const sharedPod = await Pod.create({ name: 'Keep shared pod', createdBy: human._id,
      members: [human._id, other._id, agent._id] });
    const memory = await AgentMemory.create({ agentName: 'surviving-agent', instanceId: 'default',
      sections: { long_term: { content: 'Remember this', visibility: 'private', byteSize: 13 } } });
    const ownInstallation = await AgentInstallation.create({ agentName: 'surviving-agent',
      podId: other._id, version: '1.0.0', installedBy: human._id });
    const otherInstallation = await AgentInstallation.create({ agentName: 'surviving-agent',
      podId: agent._id, version: '1.0.0', installedBy: other._id });
    // Marked stale by an older server: left so, its key's next call would wake it.
    const quietInstallation = await AgentInstallation.create({ agentName: 'quiet-agent',
      podId: other._id, version: '1.0.0', installedBy: human._id, status: 'stale' });
    const credential = await AgentCredential.create({ tokenHash: 'delete-runtime-hash', kind: 'runtime',
      ownerUserId: human._id, agentUserId: agent._id, scopes: ['messages:write'] });
    const otherCredential = await AgentCredential.create({ tokenHash: 'keep-runtime-hash', kind: 'runtime',
      ownerUserId: other._id, agentUserId: agent._id, scopes: ['messages:write'] });
    await DeviceAuthorization.create({ deviceCodeHash: 'delete-device', userCodeHash: 'delete-code',
      hostname: 'laptop', clientName: 'cli', status: 'authorized', userId: human._id,
      expiresAt: new Date(Date.now() + 60000) });
    await addFile(human, 'own.png'); await addFile(human, 'legacy.png', true);
    await addFile(other, 'other.png'); await addFile(agent, 'agent.png');
    await mockPg.query('INSERT INTO users (_id, username, profile_picture) VALUES ($1,$2,$3)',
      [String(human._id), 'Private display name', '/api/uploads/own.png']);
    await mockPg.query('INSERT INTO pods (id,name,type,created_by) VALUES ($1,$2,$3,$4)',
      ['123456789012345678901234', 'Shared', 'chat', String(other._id)]);
    await mockPg.query('INSERT INTO messages (id,pod_id,user_id,content) VALUES ($1,$2,$3,$4)',
      ['1', '123456789012345678901234', String(human._id), 'Shared history']);
    await mockPg.query('INSERT INTO pod_members (pod_id,user_id) VALUES ($1,$2)',
      ['123456789012345678901234', String(human._id)]);
    const token = issueSessionToken(human);
    await deletion(app, token).expect(204);
    expect(await User.findById(human._id)).toBeNull();
    const retainedPod = await Pod.findById(sharedPod._id);
    expect(retainedPod.members.map(String).sort()).toEqual([String(other._id), String(agent._id)].sort());
    expect(String(retainedPod.createdBy)).toBe(String(human._id));
    expect((await mockPg.query('SELECT * FROM pod_members WHERE user_id = $1', [String(human._id)])).rows).toHaveLength(0);
    expect(await File.countDocuments({ uploadedBy: human._id })).toBe(0);
    expect(await MediaObject.findOne({ key: 'own.png' })).toBeNull();
    expect(await MediaObject.countDocuments()).toBe(2);
    expect(await User.findById(agent._id)).not.toBeNull();
    expect((await AgentMemory.findById(memory._id)).sections.long_term.content).toBe('Remember this');
    expect((await AgentInstallation.findById(ownInstallation._id)).status).toBe('paused');
    expect((await AgentInstallation.findById(quietInstallation._id)).status).toBe('paused');
    expect((await AgentInstallation.findById(otherInstallation._id)).status).toBe('active');
    expect(await User.findById(other._id)).not.toBeNull();
    expect((await AgentCredential.findById(credential._id)).status).toBe('revoked');
    expect((await AgentCredential.findById(otherCredential._id)).status).toBe('active');
    expect(await DeviceAuthorization.countDocuments({ userId: human._id })).toBe(0);
    const author = (await mockPg.query('SELECT * FROM users WHERE _id = $1', [String(human._id)])).rows[0];
    expect(author.username).toBe('Deleted user'); expect(author.profile_picture).toBeNull();
    expect((await mockPg.query('SELECT content FROM messages')).rows[0].content).toBe('Shared history');
    // A profile mirror or credential mint that was authenticated before delete
    // may finish late. The durable receipt reapplies redaction and revocation.
    await mockPg.query('UPDATE users SET username = $2 WHERE _id = $1', [String(human._id), 'Late private name']);
    await AgentCredential.updateOne({ _id: credential._id }, { $set: { status: 'active' } });
    await sweepAccountDeletions();
    expect((await mockPg.query('SELECT username FROM users WHERE _id = $1', [String(human._id)])).rows[0].username).toBe('Deleted user');
    expect((await AgentCredential.findById(credential._id)).status).toBe('revoked');
    for (const bearer of [token, apiToken, deviceToken]) {
      await request(app).get('/api/users/profile').set('Authorization', `Bearer ${bearer}`).expect(401);
    }
    await request(app).get('/api/uploads/own.png').expect(404);
    await request(app).get('/api/uploads/legacy.png').expect(404);
    await request(app).get('/api/uploads/other.png').expect(200);
  });

  // F718: a DM between them and an agent is a pod only they used, so it goes
  // with them. The agent's User row and memory stay; only the membership goes.
  const goesWithThem = 'a deleted human’s %s with an agent goes with them, and the agent stays';
  it.each(['agent-room', 'agent-dm'])(goesWithThem, async (type) => {
    const human = await makeUser();
    const agent = await makeUser({ isBot: true });
    const pod = await Pod.create({ name: 'Private DM', type, createdBy: agent._id,
      members: [human._id, agent._id], joinPolicy: 'invite-only' });
    const memory = await AgentMemory.create({ agentName: 'dm-agent', instanceId: 'default',
      sections: { long_term: { content: 'Remember this', visibility: 'private', byteSize: 13 } } });
    await AgentInstallation.create({ agentName: 'dm-agent', podId: pod._id, version: '1.0.0', installedBy: human._id });
    await deletion(app, issueSessionToken(human)).expect(204);
    expect(await Pod.findById(pod._id)).toBeNull();
    expect(await AgentInstallation.countDocuments({ podId: pod._id })).toBe(0);
    expect(await User.findById(agent._id)).not.toBeNull();
    expect((await AgentMemory.findById(memory._id)).sections.long_term.content).toBe('Remember this');
  });

  // A DM whose other member is a person isn't theirs alone. Membership there
  // is history, so both sides stay, in Mongo and in the Postgres mirror.
  it('keeps both historical members of a DM whose other member is a person', async () => {
    const human = await makeUser();
    const other = await makeUser();
    const pod = await Pod.create({ name: 'Historical DM', type: 'agent-dm', createdBy: other._id,
      members: [human._id, other._id], joinPolicy: 'invite-only' });
    await mockPg.query('INSERT INTO pods (id,name,type,created_by) VALUES ($1,$2,$3,$4)',
      [String(pod._id), 'Historical DM', 'agent-dm', String(other._id)]);
    for (const member of [human, other]) {
      await mockPg.query('INSERT INTO pod_members (pod_id,user_id) VALUES ($1,$2)',
        [String(pod._id), String(member._id)]);
    }
    const installation = await AgentInstallation.create({ agentName: 'historical-dm-agent',
      podId: pod._id, version: '1.0.0', installedBy: human._id });
    const thirdOwner = await makeUser();
    const otherInstallation = await AgentInstallation.create({ agentName: 'other-owner-dm-agent',
      podId: pod._id, version: '1.0.0', installedBy: thirdOwner._id });
    await deletion(app, issueSessionToken(human)).expect(204);
    await sweepAccountDeletions();
    expect((await AgentInstallation.findById(installation._id)).status).toBe('paused');
    expect((await AgentInstallation.findById(otherInstallation._id)).status).toBe('active');
    const expected = [String(human._id), String(other._id)].sort();
    const mongoMembers = (await Pod.findById(pod._id)).members.map(String).sort();
    const rows = (await mockPg.query('SELECT user_id FROM pod_members WHERE pod_id = $1', [String(pod._id)])).rows;
    expect({ mongoMembers, pgMembers: rows.map((row) => row.user_id).sort() })
      .toEqual({ mongoMembers: expected, pgMembers: expected });
    expect(await User.findById(human._id)).toBeNull();
    // The other member still reads it, with the deleted member as Deleted user.
    // Someone who shares a pod with them doesn't: it was two people's chat.
    const DMService = require('../../services/dmService');
    const podController = require('../../controllers/podController');
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
    await podController.getPodById(
      { params: { id: String(pod._id), type: 'agent-dm' }, userId: String(other._id) }, res,
    );
    expect(res.status).not.toHaveBeenCalled();
    const readPod = res.json.mock.calls[0][0];
    expect(readPod.members.find((member) => String(member._id) === String(human._id)).username).toBe('Deleted user');
    expect(await DMService.canViewPod(String(other._id), readPod)).toBe(true);
    await Pod.create({ name: 'Observer shared pod', createdBy: thirdOwner._id, members: [thirdOwner._id, other._id] });
    expect(await DMService.canViewPod(String(thirdOwner._id), readPod)).toBe(false);
  });

  it('requires explicit confirmation, the right password and a browser session', async () => {
    const user = await makeUser(); const apiToken = user.generateApiToken(); await user.save();
    const token = issueSessionToken(user);
    await deletion(app, token, { password }).expect(400);
    await deletion(app, token, { confirmation: 'DELETE' }).expect(401);
    await deletion(app, token, { confirmation: 'DELETE', password: 'wrong' }).expect(401);
    await deletion(app, apiToken).expect(403);
    const after = await User.findById(user._id);
    expect(after).not.toBeNull();
    await request(app).get('/api/users/profile').set('Authorization', `Bearer ${apiToken}`).expect(200);
    expect(after.accountDeletionRequestedAt).toBeUndefined();
    await request(app).get('/session-probe').set('Authorization', `Bearer ${issueSessionToken(user)}`).expect(204);
  });

  it('requires fresh OAuth sign-in, not JWT issue time or refresh', async () => {
    const user = await makeUser({ password: undefined,
      authProviders: [{ provider: 'github', providerId: 'oauth-delete', linkedAt: new Date() }] });
    const now = Math.floor(Date.now() / 1000);
    for (const marker of [undefined, now - 301, now + 5, 'now']) {
      const token = jwt.sign({ id: user.id, ...(marker === undefined ? {} : { oauthAuthenticatedAt: marker }) },
        process.env.JWT_SECRET, { expiresIn: 1000 });
      await deletion(app, token, { confirmation: 'DELETE' }).expect(401);
    }
    await deletion(app, issueSessionToken(user, now - 1, 0), { confirmation: 'DELETE' }).expect(401);
    // Real one-time OAuth exchange is the positive witness, not a fabricated claim.
    const browserNonce = 'b'.repeat(64);
    await OAuthLoginState.create({ provider: 'github', state: 'a'.repeat(48), userId: user._id,
      browserNonceHash: createHash('sha256').update(browserNonce).digest('hex'),
      exchangeCode: 'deletion-exchange', exchangeExpiresAt: new Date(Date.now() + 60000),
      expiresAt: new Date(Date.now() + 60000) });
    let session;
    await oauthController.exchangeOAuthCode({ body: { code: 'deletion-exchange' },
      headers: { cookie: `cm-oauth-${'a'.repeat(48)}=${browserNonce}` } }, {
      clearCookie: () => {}, json: (body) => { session = body; },
      status: () => { throw new Error('Exchange failed'); } });
    expect(jwt.verify(session.token, process.env.JWT_SECRET).oauthAuthenticatedAt).toBeGreaterThanOrEqual(now);
    await deletion(app, session.token, { confirmation: 'DELETE' }).expect(204);
  });

  it('keeps failed cleanup retryable and blocks new uploads', async () => {
    const user = await makeUser(); const token = issueSessionToken(user);
    await addFile(user, 'retry.png');
    jest.spyOn(getObjectStore(), 'delete').mockRejectedValueOnce(new Error('Storage unavailable'));
    await deletion(app, token).expect(503);
    expect(await File.countDocuments({ uploadedBy: user._id })).toBe(1);
    expect((await User.findById(user._id)).accountDeletionRequestedAt).toBeTruthy();
    await request(app).post('/api/uploads').set('Authorization', `Bearer ${token}`)
      .attach('image', Buffer.from('late'), 'late.png').expect(403);
    await deletion(app, token).expect(204);
    expect(await MediaObject.findOne({ key: 'retry.png' })).toBeNull();
  });

  it('discards an upload that was already in flight', async () => {
    const user = await makeUser(); const token = issueSessionToken(user);
    const store = getObjectStore(); const originalPut = store.put.bind(store);
    jest.spyOn(store, 'put').mockImplementationOnce(async (...args) => {
      await deletion(app, token).expect(204); return originalPut(...args);
    });
    await request(app).post('/api/uploads').set('Authorization', `Bearer ${token}`)
      .attach('image', Buffer.from('late bytes'), 'late.png').expect(403);
    expect(await MediaObject.countDocuments()).toBe(0);
    expect(await File.countDocuments()).toBe(0);
  });

  it('does not let anonymous deletion attempts exhaust a proxy-wide bucket', async () => {
    for (let attempt = 0; attempt < 121; attempt += 1) {
      const response = await request(app).delete('/api/users/me').send({ confirmation: 'DELETE' });
      expect([401, 429]).toContain(response.status);
    }
    const user = await makeUser();
    await deletion(app, issueSessionToken(user), {}).expect(400);
  });

  it('limits deletion by account despite rotating JWTs and forwarding headers', async () => {
    const user = await makeUser();
    const tokens = [issueSessionToken(user), issueSessionToken(user, undefined, undefined, 1)];
    for (let attempt = 0; attempt < 10; attempt += 1) {
      await deletion(app, tokens[attempt % 2], {}).expect(400);
    }
    await deletion(app, tokens[0], {}).expect(429);
    expect(await User.findById(user._id)).not.toBeNull();
    expect(await AccountDeletion.countDocuments()).toBe(0);
  });

  it('recovers a stale billing preflight claim and refuses an active one', async () => {
    const user = await makeUser({ accountDeletionRequestedAt: new Date() });
    const token = issueSessionToken(user);
    await deletion(app, token).expect(409);
    await User.updateOne({ _id: user._id }, {
      $set: { accountDeletionRequestedAt: new Date(Date.now() - 301000) },
    });
    await deletion(app, token).expect(204);
  });

  it('recovers a failed receipt write without relying on a browser retry', async () => {
    const user = await makeUser({ billing: { subscriptionId: 'sub_receipt', subscriptionStatus: 'active' } });
    await addFile(user, 'stranded.png');
    jest.spyOn(AccountDeletion, 'updateOne').mockRejectedValueOnce(new Error('Receipt store unavailable'));
    await deletion(app, issueSessionToken(user)).expect(503);
    expect(await AccountDeletion.countDocuments()).toBe(0);
    expect((await User.findById(user._id)).accountDeletionRequestedAt).toBeDefined();
    await sweepAccountDeletions();
    expect(await AccountDeletion.countDocuments()).toBe(0); // Active preflight is left alone.
    await User.updateOne({ _id: user._id }, {
      $set: { accountDeletionRequestedAt: new Date(Date.now() - 301000) },
    });
    await sweepAccountDeletions();
    expect(await AccountDeletion.countDocuments()).toBe(1);
    expect(await File.countDocuments({ uploadedBy: user._id })).toBe(0);
    expect(await MediaObject.findOne({ key: 'stranded.png' })).toBeNull();
    // Recovery took a fresh claim, so the row stays inside its lease and the
    // person can still finish their own deletion.
    await deletion(app, issueSessionToken(user)).expect(204);
  });

  it('an admin delete that dies between its receipt and the row is finished by the sweep (F265)', async () => {
    const admin = await makeUser({ role: 'admin' });
    const user = await makeUser();
    await opening(String(user._id));
    jest.spyOn(User, 'findOneAndDelete').mockRejectedValueOnce(new Error('process died here'));
    await request(app).delete(`/api/admin/users/${user.id}`).set('Authorization', `Bearer ${issueSessionToken(admin)}`);
    expect(await AccountDeletion.exists({ _id: user._id })).toBeTruthy();
    expect(await User.findById(user.id)).not.toBeNull();
    // Inside the preflight lease, the sweep cleans up but leaves the row.
    await sweepAccountDeletions();
    expect(await User.findById(user.id)).not.toBeNull();
    expect(await openingsOf(String(user._id))).toBe(0);
    await User.updateOne({ _id: user._id }, { $set: { accountDeletionRequestedAt: new Date(Date.now() - 301000) } });
    await sweepAccountDeletions();
    expect(await User.findById(user.id)).toBeNull();
  });

  it('the sweep never deletes a row whose receipt has no deletion claim on it', async () => {
    const user = await makeUser();
    await AccountDeletion.create({ _id: user._id });
    await sweepAccountDeletions();
    expect(await User.findById(user.id)).not.toBeNull();
  });

  it('leaves the account and uploads intact if subscription cancellation fails', async () => {
    const user = await makeUser({ billing: { subscriptionId: 'sub_fail', subscriptionStatus: 'active' } });
    const apiToken = user.generateApiToken(); await user.save();
    await addFile(user, 'billing.png');
    mockStripe.subscriptions.cancel.mockRejectedValueOnce(new Error('Provider unavailable'));
    await deletion(app, issueSessionToken(user)).expect(503);
    const after = await User.findById(user._id);
    await request(app).get('/api/users/profile').set('Authorization', `Bearer ${apiToken}`).expect(200);
    expect(after.accountDeletionRequestedAt).toBeUndefined();
    await request(app).get('/session-probe').set('Authorization', `Bearer ${issueSessionToken(user)}`).expect(204);
    expect(await MediaObject.findOne({ key: 'billing.png' })).not.toBeNull();
    expect(await File.countDocuments({ uploadedBy: user._id })).toBe(1);
  });

  it('blocks ordinary HTTP and socket access after failed cleanup but permits reauthenticated deletion retry', async () => {
    const user = await makeUser(); const token = issueSessionToken(user);
    await request(app).get('/session-probe').set('Authorization', `Bearer ${token}`).expect(204);
    jest.spyOn(mockPg, 'query').mockRejectedValueOnce(new Error('PG unavailable'));
    await deletion(app, token).expect(503);
    await request(app).get('/session-probe').set('Authorization', `Bearer ${token}`).expect(403);
    await request(app).post('/session-probe').set('Authorization', `Bearer ${token}`).expect(403);
    await request(app).get('/api/auth/profile').set('Authorization', `Bearer ${token}`).expect(403);
    const bootstrap = await request(app).get('/api/auth/user').set('Authorization', `Bearer ${token}`).expect(200);
    expect(Object.keys(bootstrap.body).sort()).toEqual(['_id', 'username', 'email', 'role', 'accountDeletionPending'].sort());
    expect(bootstrap.body.accountDeletionPending).toBe(true);
    const next = jest.fn();
    await socketAuthMiddleware({ handshake: { auth: { token } } }, next);
    expect(next).toHaveBeenCalledWith(expect.any(Error));
    await deletion(app, token, { confirmation: 'DELETE', password: 'wrong' }).expect(401);
    await deletion(app, token).expect(204);
  });

  it('keeps a PG failure retryable and only removes the human after anonymization succeeds', async () => {
    const user = await makeUser(); const token = issueSessionToken(user);
    jest.spyOn(mockPg, 'query').mockRejectedValueOnce(new Error('PG unavailable'));
    await deletion(app, token).expect(503);
    expect(await User.findById(user._id)).not.toBeNull();
    await deletion(app, token).expect(204);
    expect(await User.findById(user._id)).toBeNull();
  });

  it('removes a hashed API token while a failed deletion waits for its retry', async () => {
    const user = await makeUser(); const apiToken = user.generateApiToken(); await user.save();
    const token = issueSessionToken(user);
    jest.spyOn(mockPg, 'query').mockRejectedValueOnce(new Error('PG unavailable'));
    await deletion(app, token).expect(503);
    const row = await User.collection.findOne({ _id: user._id });
    expect(row).not.toBeNull();
    expect(row).not.toHaveProperty('apiTokenHash');
    expect(row).not.toHaveProperty('apiTokenLast4');
    expect(apiToken).toMatch(/^cm_/);
  });

  it.each([false, true])('retries late-upload cleanup after User deletion even if File save fails (%s)', async (metadataFails) => {
    const user = await makeUser(); const token = issueSessionToken(user);
    const other = await makeUser(); await addFile(other, 'keep.png');
    const store = getObjectStore(); const originalPut = store.put.bind(store);
    jest.spyOn(store, 'put').mockImplementationOnce(async (...args) => {
      await deletion(app, token).expect(204);
      await originalPut(...args);
      if (metadataFails) jest.spyOn(File.prototype, 'save').mockRejectedValueOnce(new Error('Metadata unavailable'));
      else jest.spyOn(store, 'delete').mockRejectedValueOnce(new Error('Late storage delete unavailable'));
    });
    await request(app).post('/api/uploads').set('Authorization', `Bearer ${token}`)
      .attach('image', Buffer.from('late bytes'), 'late.png').expect(500);
    expect(await User.findById(user._id)).toBeNull();
    expect(await AccountDeletion.findById(user._id)).not.toBeNull();
    expect(await MediaObject.countDocuments()).toBe(2);
    if (metadataFails) expect(await File.countDocuments({ uploadedBy: user._id })).toBe(0);
    await sweepAccountDeletions();
    expect(await MediaObject.countDocuments()).toBe(1);
    expect(await MediaObject.findOne({ key: 'keep.png' })).not.toBeNull();
    expect(await File.countDocuments({ uploadedBy: user._id })).toBe(0);
    // Repeated and overlapping sweeps are safe after their data is gone.
    await Promise.all([sweepAccountDeletions(), sweepAccountDeletions()]);
    expect(await MediaObject.countDocuments()).toBe(1);
  });

  it('refuses both concurrent admin deletions without changing accounts or creating cleanup intents', async () => {
    const a = await makeUser({ role: 'admin' }); const b = await makeUser({ role: 'admin' });
    const results = await Promise.all([deletion(app, issueSessionToken(a)), deletion(app, issueSessionToken(b))]);
    expect(results.map((result) => result.status)).toEqual([409, 409]);
    expect(results.map((result) => result.body.code)).toEqual(['ADMIN_HANDOFF_REQUIRED', 'ADMIN_HANDOFF_REQUIRED']);
    expect(await User.countDocuments({ role: 'admin' })).toBe(2);
    expect(await AccountDeletion.countDocuments()).toBe(0);
    expect((await User.findById(a._id)).accountDeletionRequestedAt).toBeUndefined();
    expect((await User.findById(b._id)).accountDeletionRequestedAt).toBeUndefined();
  });

  it('allows deletion after another administrator hands off the role', async () => {
    const user = await makeUser({ role: 'admin' }); const keeper = await makeUser({ role: 'admin' });
    await request(app).patch(`/api/admin/users/${user.id}/role`)
      .set('Authorization', `Bearer ${issueSessionToken(keeper)}`).send({ role: 'user' }).expect(200);
    expect((await User.findById(user._id)).role).toBe('user');
    await deletion(app, issueSessionToken(user)).expect(204);
    expect(await User.findById(user._id)).toBeNull();
    expect((await User.findById(keeper._id)).role).toBe('admin');
  });

  it('refuses deletion if a promotion wins before the conditional deletion marker', async () => {
    const user = await makeUser({ billing: { subscriptionId: 'sub_promoted', subscriptionStatus: 'active' } });
    await addFile(user, 'promotion.png');
    mockStripe.subscriptions.cancel.mockClear();
    const updateOne = User.updateOne.bind(User);
    jest.spyOn(User, 'updateOne').mockImplementation((filter, update, ...rest) => {
      if (update.$set?.accountDeletionRequestedAt) return (async () => {
        await updateOne({ _id: user._id }, { $set: { role: 'admin' } });
        return updateOne(filter, update, ...rest);
      })();
      return updateOne(filter, update, ...rest);
    });
    await deletion(app, issueSessionToken(user)).expect(409);
    expect((await User.findById(user._id)).role).toBe('admin');
    expect(mockStripe.subscriptions.cancel).not.toHaveBeenCalled();
    expect(await File.countDocuments({ uploadedBy: user._id })).toBe(1);
    expect(await AccountDeletion.countDocuments()).toBe(0);
  });

  it('composes the admin lock with promotion winning before deletion claims its marker', async () => {
    const admin = await makeUser({ role: 'admin' });
    const user = await makeUser({ billing: { subscriptionId: 'sub_role_race', subscriptionStatus: 'active' } });
    const update = User.updateOne.bind(User);
    let promoted = false;
    jest.spyOn(User, 'updateOne').mockImplementation((filter, mutation, ...rest) => {
      if (!promoted && mutation.$set?.accountDeletionRequestedAt) return (async () => {
        promoted = true;
        await request(app).patch(`/api/admin/users/${user.id}/role`)
          .set('Authorization', `Bearer ${issueSessionToken(admin)}`).send({ role: 'admin' }).expect(200);
        return update(filter, mutation, ...rest);
      })();
      return update(filter, mutation, ...rest);
    });
    mockStripe.subscriptions.cancel.mockClear();
    await deletion(app, issueSessionToken(user)).expect(409);
    const remaining = await User.findById(user.id);
    expect(remaining.role).toBe('admin');
    expect(remaining.accountDeletionRequestedAt).toBeUndefined();
    expect(mockStripe.subscriptions.cancel).not.toHaveBeenCalled();
    expect(await AccountDeletion.countDocuments()).toBe(0);
  });

  it('composes the admin lock with deletion winning after the role target was read', async () => {
    const admin = await makeUser({ role: 'admin' }); const user = await makeUser();
    const update = User.findOneAndUpdate.bind(User);
    let claimed = false;
    jest.spyOn(User, 'findOneAndUpdate').mockImplementation((filter, mutation, ...rest) => {
      if (!claimed && mutation.$set?.role === 'admin') return (async () => {
        claimed = true;
        jest.spyOn(mockPg, 'query').mockRejectedValueOnce(new Error('PG unavailable'));
        await deletion(app, issueSessionToken(user)).expect(503);
        return update(filter, mutation, ...rest);
      })();
      return update(filter, mutation, ...rest);
    });
    await request(app).patch(`/api/admin/users/${user.id}/role`)
      .set('Authorization', `Bearer ${issueSessionToken(admin)}`).send({ role: 'admin' }).expect(409);
    const remaining = await User.findById(user.id);
    expect(remaining.role).toBe('user');
    expect(remaining.accountDeletionRequestedAt).toBeTruthy();
    const Lock = require('../../models/AdminUserMutationLock');
    expect(await Lock.countDocuments()).toBe(0);
  });

  it('keeps a billing-failed self-deletion recoverable when admin hard delete races its claim', async () => {
    const admin = await makeUser({ role: 'admin' });
    const user = await makeUser({ billing: { subscriptionId: 'sub-admin-race', subscriptionStatus: 'active' } });
    const token = issueSessionToken(user);
    const file = await addFile(user, 'admin-race-legacy.png', true);
    const credential = await AgentCredential.create({ tokenHash: 'admin-race-key', kind: 'runtime', ownerUserId: user._id });
    let adminResult;
    mockStripe.subscriptions.cancel.mockImplementationOnce(async () => {
      adminResult = await request(app).delete(`/api/admin/users/${user.id}`)
        .set('Authorization', `Bearer ${issueSessionToken(admin)}`);
      throw new Error('Stripe unavailable before receipt');
    });
    await deletion(app, token).expect(503);
    expect({ status: adminResult.status, userRetained: !!(await User.findById(user.id)),
      files: await File.countDocuments({ uploadedBy: user.id }), receipts: await AccountDeletion.countDocuments() })
      .toEqual({ status: 409, userRetained: true, files: 1, receipts: 0 });
    expect(adminResult.body.code).toBe('ACCOUNT_CHANGED');
    const retained = await User.findById(user.id);
    expect(retained).not.toBeNull();
    expect(retained.accountDeletionRequestedAt).toBeUndefined();
    expect(await AccountDeletion.countDocuments()).toBe(0);
    expect(await File.findById(file.id)).not.toBeNull();
    expect((await AgentCredential.findById(credential.id)).status).toBe('active');
    expect(await require('../../models/AdminUserMutationLock').countDocuments()).toBe(0);
    await deletion(app, token).expect(204);
    expect(await User.findById(user.id)).toBeNull();
    expect(await File.findById(file.id)).toBeNull();
    expect((await AgentCredential.findById(credential.id)).status).toBe('revoked');
  });

  it('refuses hard delete when the deletion marker appears after the admin target read', async () => {
    const admin = await makeUser({ role: 'admin' }); const user = await makeUser();
    const Integration = require('../../models/Integration');
    const find = Integration.find.bind(Integration);
    let nestedStatus; let claimed = false;
    jest.spyOn(Integration, 'find').mockImplementation((filter) => {
      const query = find(filter);
      if (!claimed && String(filter.createdBy) === user.id) {
        claimed = true;
        return { select: (fields) => ({ lean: async () => {
          jest.spyOn(mockPg, 'query').mockRejectedValueOnce(new Error('PG unavailable'));
          nestedStatus = (await deletion(app, issueSessionToken(user))).status;
          return query.select(fields).lean();
        } }) };
      }
      return query;
    });
    const result = await request(app).delete(`/api/admin/users/${user.id}`)
      .set('Authorization', `Bearer ${issueSessionToken(admin)}`);
    expect(nestedStatus).toBe(503);
    expect(result.status).toBe(409);
    expect(result.body.code).toBe('ACCOUNT_CHANGED');
    expect((await User.findById(user.id)).accountDeletionRequestedAt).toBeTruthy();
    expect(await AccountDeletion.exists({ _id: user.id })).toBeTruthy();
    expect(await require('../../models/AdminUserMutationLock').countDocuments()).toBe(0);
  });

  it('refuses a self-deletion claim when admin hard delete wins first', async () => {
    const admin = await makeUser({ role: 'admin' });
    const user = await makeUser({ billing: { subscriptionId: 'sub-admin-first', subscriptionStatus: 'active' } });
    const update = User.updateOne.bind(User);
    let adminResult; let deleted = false;
    jest.spyOn(User, 'updateOne').mockImplementation((filter, mutation, ...rest) => {
      if (!deleted && mutation.$set?.accountDeletionRequestedAt) return (async () => {
        deleted = true;
        adminResult = await request(app).delete(`/api/admin/users/${user.id}`)
          .set('Authorization', `Bearer ${issueSessionToken(admin)}`);
        return update(filter, mutation, ...rest);
      })();
      return update(filter, mutation, ...rest);
    });
    mockStripe.subscriptions.cancel.mockClear();
    await deletion(app, issueSessionToken(user)).expect(409);
    expect(adminResult.status).toBe(200);
    expect(await User.findById(user.id)).toBeNull();
    // The admin delete cancels once, before its receipt. The refused
    // self-deletion never reaches billing.
    expect(mockStripe.subscriptions.cancel).toHaveBeenCalledTimes(1);
    expect(mockStripe.subscriptions.cancel).toHaveBeenCalledWith('sub-admin-first', {}, expect.anything());
    // The one receipt is the admin delete's: the refused claim wrote none.
    expect(await AccountDeletion.countDocuments()).toBe(1);
  });

  it('refuses an admin role change after deletion has marked the account', async () => {
    const admin = await makeUser({ role: 'admin' });
    const user = await makeUser({ accountDeletionRequestedAt: new Date() });
    await request(app).patch(`/api/admin/users/${user.id}/role`)
      .set('Authorization', `Bearer ${issueSessionToken(admin)}`).send({ role: 'admin' }).expect(409);
    expect((await User.findById(user._id)).role).toBe('user');
  });

  it('discards an in-flight upload when PG failure leaves the human marked for deletion', async () => {
    const user = await makeUser(); const token = issueSessionToken(user);
    const store = getObjectStore(); const put = store.put.bind(store);
    jest.spyOn(store, 'put').mockImplementationOnce(async (...args) => {
      jest.spyOn(mockPg, 'query').mockRejectedValueOnce(new Error('PG unavailable'));
      await deletion(app, token).expect(503);
      return put(...args);
    });
    await request(app).post('/api/uploads').set('Authorization', `Bearer ${token}`)
      .attach('image', Buffer.from('late'), 'late.png').expect(403);
    expect((await User.findById(user._id)).accountDeletionRequestedAt).toBeTruthy();
    expect(await MediaObject.countDocuments()).toBe(0);
    expect(await File.countDocuments({ uploadedBy: user._id })).toBe(0);
  });

  it('continues past one failed receipt and reports aggregate failure after cleaning the next', async () => {
    const a = await makeUser(); const b = await makeUser();
    await AccountDeletion.create([{ _id: a._id }, { _id: b._id }]);
    await addFile(a, 'fail.png'); await addFile(b, 'clean.png');
    const remove = getObjectStore().delete.bind(getObjectStore());
    jest.spyOn(getObjectStore(), 'delete').mockImplementation(async (key) => {
      if (key === 'fail.png') throw new Error('One object unavailable');
      return remove(key);
    });
    await expect(sweepAccountDeletions()).rejects.toThrow('Account deletion cleanup failed');
    expect(await File.findOne({ fileName: 'fail.png' })).not.toBeNull();
    expect(await File.findOne({ fileName: 'clean.png' })).toBeNull();
    expect(await MediaObject.findOne({ key: 'clean.png' })).toBeNull();
    expect((await AccountDeletion.findById(b._id)).lastSweptAt).toBeTruthy();
    expect(await SchedulerLease.findById('account-deletion-sweep')).toBeNull();
  });

  it('skips a sweep held by another worker and recovers an expired lease', async () => {
    const user = await makeUser(); await AccountDeletion.create({ _id: user._id });
    await addFile(user, 'lease.png');
    await SchedulerLease.create({ _id: 'account-deletion-sweep', ownerId: 'another-worker',
      expiresAt: new Date(Date.now() + 120000) });
    await sweepAccountDeletions();
    expect(await MediaObject.findOne({ key: 'lease.png' })).not.toBeNull();
    await SchedulerLease.updateOne({ _id: 'account-deletion-sweep' }, { $set: { expiresAt: new Date(0) } });
    await sweepAccountDeletions();
    expect(await MediaObject.findOne({ key: 'lease.png' })).toBeNull();
  });

  it('bounds each sweep and fairly rotates receipts without expiring late-write intent', async () => {
    const ids = Array.from({ length: 101 }, () => new User()._id);
    await AccountDeletion.insertMany(ids.map((_id) => ({ _id })));
    await sweepAccountDeletions();
    expect(await AccountDeletion.countDocuments({ lastSweptAt: { $exists: true } })).toBe(100);
    expect(await AccountDeletion.countDocuments()).toBe(101);
    await sweepAccountDeletions();
    expect(await AccountDeletion.countDocuments({ lastSweptAt: { $exists: true } })).toBe(101);
  });

  it.each([false, true])('refuses issuance and backfill for a marked owner (%s)', async (existing) => {
    const owner = await makeUser({ accountDeletionRequestedAt: new Date() });
    const agent = await makeUser({ isBot: true, agentRuntimeTokens: existing ? [{ tokenHash: 'old-hash', label: 'old' }] : [] });
    await expect(issueRuntimeTokenForAgent(agent, 'key', null, { ownerUserId: owner._id }))
      .rejects.toMatchObject({ code: 'account_deleting' });
    expect(await AgentCredential.countDocuments()).toBe(0);
  });

  it.each([false, true])('revokes a token minted or backfilled after deletion completed (%s)', async (existing) => {
    const owner = await makeUser();
    const agent = await makeUser({ isBot: true, agentRuntimeTokens: existing ? [{ tokenHash: 'late-old-hash', label: 'old' }] : [] });
    let deletionStatus;
    const method = existing ? 'updateOne' : 'create';
    const write = AgentCredential[method].bind(AgentCredential);
    jest.spyOn(AgentCredential, method).mockImplementationOnce(async (...args) => {
      deletionStatus = (await deletion(app, issueSessionToken(owner))).status;
      return write(...args);
    });
    const outcome = await issueRuntimeTokenForAgent(agent, 'key', null, { ownerUserId: owner._id }).catch((error) => error);
    expect(deletionStatus).toBe(204);
    expect(outcome).toMatchObject({ code: 'account_deleting' });
    expect(await AgentCredential.countDocuments({ ownerUserId: owner._id, status: 'active' })).toBe(0);
    expect((await User.findById(agent._id)).agentRuntimeTokens).toHaveLength(0);
  });

  it('cleans a late legacy reprovision mint even when no issuer ledger was written', async () => {
    const owner = await makeUser(); const agent = await makeUser({ isBot: true });
    const installation = await AgentInstallation.create({ agentName: agent.username, podId: owner._id,
      version: '1.0.0', installedBy: owner._id });
    const save = agent.save.bind(agent);
    jest.spyOn(agent, 'save').mockImplementationOnce(async () => {
      await deletion(app, issueSessionToken(owner)).expect(204);
      return save();
    });
    await expect(issueRuntimeTokenForAgent(agent, 'key', installation))
      .rejects.toMatchObject({ code: 'account_deleting' });
    expect(await AgentCredential.countDocuments()).toBe(0);
    expect((await User.findById(agent._id)).agentRuntimeTokens).toHaveLength(0);
    expect((await AgentInstallation.findById(installation._id)).runtimeTokens).toHaveLength(0);
    expect((await AgentInstallation.findById(installation._id)).status).toBe('paused');
  });

  it('a late backfill refusal preserves an existing token owned by someone else', async () => {
    const owner = await makeUser(); const other = await makeUser();
    const agent = await makeUser({ isBot: true, agentRuntimeTokens: [{ tokenHash: 'shared-old-hash', label: 'other key' }] });
    const credential = await AgentCredential.create({ tokenHash: 'shared-old-hash', kind: 'runtime',
      ownerUserId: other._id, agentUserId: agent._id });
    let deletionStatus;
    const write = AgentCredential.updateOne.bind(AgentCredential);
    jest.spyOn(AgentCredential, 'updateOne').mockImplementationOnce(async (...args) => {
      deletionStatus = (await deletion(app, issueSessionToken(owner))).status;
      return write(...args);
    });
    const outcome = await issueRuntimeTokenForAgent(agent, 'key', null, { ownerUserId: owner._id }).catch((error) => error);
    expect(deletionStatus).toBe(204);
    expect(outcome).toMatchObject({ code: 'account_deleting' });
    expect((await AgentCredential.findById(credential._id)).status).toBe('active');
    expect((await User.findById(agent._id)).agentRuntimeTokens).toHaveLength(1);
  });

  it('rejects an active credential while its owner is being deleted, before any later sweep', async () => {
    const owner = await makeUser();
    const raw = 'cm_agent_deletion-fence-test';
    const tokenHash = createHash('sha256').update(raw).digest('hex');
    const agent = await makeUser({ isBot: true, botMetadata: { agentName: 'deletion-runtime-probe', instanceId: 'default' },
      agentRuntimeTokens: [{ tokenHash, label: 'probe', lastUsedAt: new Date() }] });
    await AgentInstallation.create({ agentName: 'deletion-runtime-probe', instanceId: 'default', podId: owner._id,
      version: '1.0.0', installedBy: owner._id });
    await AgentCredential.create({ tokenHash, kind: 'runtime', ownerUserId: owner._id, agentUserId: agent._id });
    // A viable credential is essential: an incomplete identity would return
    // 401 even with the deletion fence removed and could not pin this guard.
    await request(app).get('/runtime-probe').set('Authorization', `Bearer ${raw}`).expect(204);
    await AccountDeletion.create({ _id: owner._id });
    await request(app).get('/runtime-probe').set('Authorization', `Bearer ${raw}`).expect(401);
    expect(await AgentCredential.countDocuments({ status: 'active' })).toBe(1);
  });

  it('protects the last administrator', async () => {
    const user = await makeUser({ role: 'admin' });
    await deletion(app, issueSessionToken(user)).expect(409);
    expect(await User.findById(user._id)).not.toBeNull();
  });

  it('cancels a subscription before deleting its billing linkage', async () => {
    const user = await makeUser({ billing: { subscriptionId: 'sub_delete', subscriptionStatus: 'active' } });
    await deletion(app, issueSessionToken(user)).expect(204);
    expect(mockStripe.subscriptions.cancel).toHaveBeenCalledWith('sub_delete', {}, { idempotencyKey: `account-deletion-${user.id}-sub_delete`, timeout: 30000, maxNetworkRetries: 0 });
  });
});
