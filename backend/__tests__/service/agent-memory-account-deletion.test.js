/**
 * F775 rows 14–16: account deletion and agent notes (ADR-003 amendment §A9).
 */
const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');
const { setupMongoDb, closeMongoDb, clearMongoDb } = require('../utils/testUtils');
const Pod = require('../../models/Pod');
const User = require('../../models/User');
const PodAsset = require('../../models/PodAsset');
const AgentMemory = require('../../models/AgentMemory');
const { AgentInstallation } = require('../../models/AgentRegistry');
const { appendPodNote, appendOwnerNote } = require('../../services/agentMemoryScope');
const { deleteAgentNotesFor } = require('../../services/agentMemoryAccountDeletion');
const { soloVerdict } = require('../../services/soloPodService');

const AGENT = { agentName: 'keeper', instanceId: 'default' };
const PRIVATE = { publicRead: false, communityListed: false, joinPolicy: 'invite-only' };

describe('account deletion and agent notes', () => {
  let ana;
  let ben;
  let bot;
  let shared;
  let benRoom;

  beforeAll(async () => { await setupMongoDb(); });
  afterAll(async () => { await closeMongoDb(); });
  beforeEach(async () => {
    await clearMongoDb();
    ana = await User.create({ username: 'ana', email: 'ana@test.com', password: 'Password123!' });
    ben = await User.create({ username: 'ben', email: 'ben@test.com', password: 'Password123!' });
    bot = await User.create({ username: 'keeper-bot', email: 'kb@test.com', password: 'Password123!', isBot: true });
    shared = await Pod.create({ name: 'shared', type: 'team', createdBy: ana._id, members: [ana._id, ben._id, bot._id], ...PRIVATE });
    benRoom = await Pod.create({ name: 'ben dm', type: 'agent-room', createdBy: ben._id, members: [ben._id, bot._id] });
    await AgentInstallation.create({ ...AGENT, podId: shared._id, version: '1.0.0', installedBy: ana._id, status: 'active' });
    await AgentInstallation.create({ ...AGENT, podId: benRoom._id, version: '1.0.0', installedBy: ben._id, status: 'active' });
  });

  const note = (podId, content, cause, extra = {}) => appendPodNote({
    identity: AGENT, podId: String(podId), content, cause, runtime: 'native', via: 'native-tool', ...extra,
  });
  const byContent = async () => Object.fromEntries((await PodAsset.find({ type: 'agent-note' }).lean()).map((row) => [row.content, row]));

  it('row 14: Ben\'s DM notes and pending notes go; his confirmed note stays as "deleted"; Ana\'s are untouched; twice is the same', async () => {
    await note(benRoom._id, 'ben dm', { kind: 'person', userId: String(ben._id) }, { dmPersonId: String(ben._id) });
    await note(shared._id, 'ben pending', { kind: 'person', userId: String(ben._id) });
    const confirmed = await note(shared._id, 'ben confirmed', { kind: 'person', userId: String(ben._id) });
    // Confirming is PR 2's owner act; here the row is set as it would leave it.
    await PodAsset.updateOne({ _id: confirmed.id }, {
      $set: { 'note.status': 'current', 'note.confirmedBy': ana._id },
      $push: { 'note.history': { at: new Date(), action: 'confirmed', by: ben._id } },
    });
    await note(shared._id, 'ana note', { kind: 'owner', userId: String(ana._id) });

    await deleteAgentNotesFor(String(ben._id));
    const after = await byContent();
    expect(Object.keys(after).sort()).toEqual(['ana note', 'ben confirmed']);
    expect(after['ben confirmed'].note).toMatchObject({ causedBy: null, causedByKind: 'deleted', status: 'current' });
    expect(JSON.stringify(after['ben confirmed'])).not.toContain(String(ben._id));
    expect(String(after['ana note'].note.causedBy)).toBe(String(ana._id));
    expect(after['ana note'].note.causedByKind).toBe('owner');

    const snapshot = JSON.stringify(await PodAsset.find({}).sort({ _id: 1 }).lean());
    await deleteAgentNotesFor(String(ben._id));
    expect(JSON.stringify(await PodAsset.find({}).sort({ _id: 1 }).lean())).toBe(snapshot);
  });

  it('row 14: a pending note Ben causes while a round runs keeps his id, and the next round deletes it', async () => {
    const realUpdateMany = PodAsset.updateMany.bind(PodAsset);
    let late = false;
    const spy = jest.spyOn(PodAsset, 'updateMany').mockImplementation((filter, ...rest) => {
      // A turn Ben started lands its pending note just before the round anonymizes his notes.
      if (!late && filter && filter['note.causedBy']) {
        late = true;
        return note(shared._id, 'ben late pending', { kind: 'person', userId: String(ben._id) })
          .then(() => realUpdateMany(filter, ...rest));
      }
      return realUpdateMany(filter, ...rest);
    });
    try { await deleteAgentNotesFor(String(ben._id)); } finally { spy.mockRestore(); }
    expect(late).toBe(true);
    await deleteAgentNotesFor(String(ben._id));
    expect(await PodAsset.countDocuments({ type: 'agent-note', content: 'ben late pending' })).toBe(0);
  });

  it('row 15: the sole owner\'s deletion clears owner_notes; a shared identity\'s stay', async () => {
    await appendOwnerNote({ identity: AGENT, content: 'ana private', cause: { kind: 'owner', userId: String(ana._id) }, runtime: 'native', via: 'native-tool' });
    await AgentMemory.updateOne({ agentName: 'keeper' }, { $set: {
      'sections.nopod': { content: 'saved with no pod' }, 'sections.owner_dm': { content: 'saved in her dm' },
    } });
    // Ben also installed the identity in a team pod (his DM row doesn't count), so Ana is not its sole owner.
    const bens = await Pod.create({ name: 'ben team', type: 'team', createdBy: ben._id, members: [ben._id, bot._id], ...PRIVATE });
    await AgentInstallation.create({ ...AGENT, podId: bens._id, version: '1.0.0', installedBy: ben._id, status: 'active' });
    await deleteAgentNotesFor(String(ana._id));
    expect((await AgentMemory.findOne({ agentName: 'keeper' }).lean()).sections.owner_notes.entries).toHaveLength(1);
    expect((await AgentMemory.findOne({ agentName: 'keeper' }).lean()).sections.nopod.content).toBe('saved with no pod');
    expect((await AgentMemory.findOne({ agentName: 'keeper' }).lean()).sections.owner_dm.content).toBe('saved in her dm');

    await AgentInstallation.deleteMany({ installedBy: ben._id });
    // Paused by revokeOwnedAccess before this step runs; paused rows still count.
    await AgentInstallation.updateMany({ installedBy: ana._id }, { $set: { status: 'paused' } });
    await deleteAgentNotesFor(String(ana._id));
    const cleared = (await AgentMemory.findOne({ agentName: 'keeper' }).lean()).sections;
    expect(cleared.owner_notes).toBeUndefined();
    expect(cleared.nopod).toBeUndefined();
    expect(cleared.owner_dm).toBeUndefined();
  });

  it('row 15: another person\'s older install row, with no instance id, keeps the notes when hers is stored as "Default"', async () => {
    await appendOwnerNote({ identity: AGENT, content: 'shared private', cause: { kind: 'owner', userId: String(ana._id) }, runtime: 'native', via: 'native-tool' });
    await AgentMemory.updateOne({ agentName: 'keeper' }, { $set: { 'sections.nopod': { content: 'saved with no pod' } } });
    await AgentInstallation.collection.updateOne({ podId: shared._id }, { $set: { instanceId: 'Default' } });
    const bens = await Pod.create({ name: 'ben team', type: 'team', createdBy: ben._id, members: [ben._id, bot._id], ...PRIVATE });
    await AgentInstallation.collection.insertOne({
      agentName: 'keeper', instanceId: null, podId: bens._id, version: '1.0.0', installedBy: ben._id, status: 'active',
    });
    await deleteAgentNotesFor(String(ana._id));
    const kept = (await AgentMemory.findOne({ agentName: 'keeper' }).lean()).sections;
    expect(kept.owner_notes.entries).toHaveLength(1);
    expect(kept.nopod.content).toBe('saved with no pod');
  });

  it('row 15: owner_notes go when the memory record\'s identity is cased differently from the install row', async () => {
    const desk = { agentName: 'keeper', instanceId: 'Desk' };
    await AgentInstallation.create({ ...desk, podId: shared._id, version: '1.0.0', installedBy: ana._id, status: 'active' });
    await AgentInstallation.deleteMany({ instanceId: 'default' });
    await AgentMemory.create({ agentName: 'Keeper', instanceId: 'desk', sections: {
      owner_dm: { content: 'saved in her dm' }, nopod: { content: 'saved with no pod' },
    } });
    await deleteAgentNotesFor(String(ana._id));
    const sections = (await AgentMemory.findOne({ instanceId: 'desk' }).lean()).sections || {};
    expect(sections.owner_dm).toBeUndefined();
    expect(sections.nopod).toBeUndefined();
  });

  it('row 16: a note Ben caused makes the pod shared for Ana\'s deletion', async () => {
    const solo = await Pod.create({ name: 'mostly ana', type: 'team', createdBy: ana._id, members: [ana._id, bot._id], ...PRIVATE });
    const lean = async () => Pod.findById(solo._id).select('_id type members createdBy createdAt __v soloCheck').lean();
    expect((await soloVerdict(await lean(), String(ana._id))).verdict).toBe('solo');
    await note(solo._id, 'ben said so', { kind: 'person', userId: String(ben._id) });
    expect(await soloVerdict(await lean(), String(ana._id))).toEqual({ verdict: 'shared', because: 'pod asset edits' });
  });

  it('runs in the sweep right after access is revoked, and in the direct delete', () => {
    const source = fs.readFileSync(path.resolve(__dirname, '../../services/accountDeletionService.ts'), 'utf8');
    expect(source).toMatch(/\(\) => revokeOwnedAccess\(userId\),\n\s*\/\/[^\n]*\n\s*\(\) => deleteAgentNotesFor\(userId\),/);
    expect(source).toMatch(/await revokeOwnedAccess\(userId\);[\s\S]{0,200}await deleteAgentNotesFor\(userId\);/);
  });

  it('ignores an id that isn\'t one', async () => {
    await expect(deleteAgentNotesFor('nope')).resolves.toBeUndefined();
    expect(mongoose.Types.ObjectId.isValid('nope')).toBe(false);
  });
});
