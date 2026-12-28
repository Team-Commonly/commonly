/**
 * F775 test 20: the placement report reads and counts, and nothing else.
 * - counts follow the run rule (one pod's runs place a note; two pods' or
 *   none leave it over; one-pod identities place everything);
 * - its output carries no note text, no names and no ids;
 * - no write method is reachable through its database handle, and a run of
 *   the report leaves every collection byte-identical.
 */
const crypto = require('crypto');
const mongoose = require('mongoose');
const { setupMongoDb, closeMongoDb, clearMongoDb } = require('../utils/testUtils');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { MongoClient, ObjectId } = require('mongodb');
const {
  applyPlacement, buildReport, exportEnvelopes, formatApply, formatReport, HISTORY_CAP, legacyNotesOf, notesAllowedIn, placementWriter,
  PlacementRefused, readOnlyDb, ReadOnlyViolation, run,
} = require('../../scripts/place-legacy-memory');
const {
  appendOwnerNote, composeScopedMemory, loadPodForMemory, podLocalNotesAllowed, scopeForPod,
} = require('../../services/agentMemoryScope');
const { deleteAgentNotesFor } = require('../../services/agentMemoryAccountDeletion');
const { MEMORY_HISTORY_CAP, OWNER_NOTES_CAP } = require('../../models/AgentMemory');

const COLLECTIONS = ['agentmemories', 'agentinstallations', 'agentruns', 'podassets', 'pods', 'users'];
const iso = (s) => new Date(s);
const oid = () => new ObjectId(); // the script's driver's ObjectId
const CLIENT_SOURCE = { runtime: 'cap', via: 'sync', writtenAt: iso('2026-01-01T00:00:00Z') };
const NATIVE_SOURCE = { runtime: 'native', via: 'native-tool', writtenAt: iso('2026-10-05T00:00:00Z') };
/**
 * long_term as real writes leave it: `prefix` written by a client (or none),
 * then each block appended by the kernel's native append, which records its
 * source and pushes the version it replaced into history. The append stamps
 * its block, its `source.writtenAt` and the replaced entry's `replacedAt` with
 * one `now`, so a block's leading stamp is that time (`at` overrides it).
 */
const nativeLongTerm = (prefix, blocks, { at } = {}) => {
  let content = prefix;
  let source = prefix ? CLIENT_SOURCE : undefined;
  let history = [];
  blocks.forEach((block) => {
    const stamp = /^\[([^\]]+)\] /.exec(block);
    const now = at || (stamp ? iso(stamp[1]) : NATIVE_SOURCE.writtenAt);
    if (content) history = [{ content, replacedAt: now, ...(source ? { source } : {}) }, ...history].slice(0, 10);
    content = content ? `${content}\n\n${block}` : block;
    source = { ...NATIVE_SOURCE, writtenAt: now };
  });
  return { content, ...(source ? { source } : {}), ...(history.length ? { history } : {}) };
};

describe('place-legacy-memory', () => {
  let db;
  const P1 = oid();
  const P2 = oid();
  const P3 = oid();

  const hashAll = async () => {
    const hash = crypto.createHash('sha256');
    for (const name of COLLECTIONS) {
      const docs = await db.collection(name).find({}).sort({ _id: 1 }).toArray();
      hash.update(name).update(JSON.stringify(docs));
    }
    return hash.digest('hex');
  };

  let client;
  let uri;
  beforeAll(async () => {
    await setupMongoDb();
    // The script's own driver (top-level `mongodb`), as in prod, not mongoose's copy.
    // eslint-disable-next-line no-underscore-dangle
    uri = mongoose.connection._connectionString;
    client = new MongoClient(uri);
    await client.connect();
    db = client.db(mongoose.connection.name);
  });
  afterAll(async () => {
    await client.close();
    await closeMongoDb();
  });
  beforeEach(async () => {
    await clearMongoDb();
    await Promise.all(COLLECTIONS.map((name) => db.collection(name).deleteMany({})));
    // Placement reads each pod it would place into; these are private team pods.
    await db.collection('pods').insertMany([P1, P2, P3].map((_id) => ({
      _id, name: 'p', type: 'team', members: [], publicRead: false, communityListed: false, joinPolicy: 'invite-only',
    })));
    const install = (agentName, instanceId, podId) => ({ agentName, instanceId, podId, status: 'active' });
    await db.collection('agentinstallations').insertMany([
      install('solo', 'default', P1),
      install('multi', 'm1', P1), install('multi', 'm1', P2),
      install('allin', 'a1', P1), install('allin', 'a1', P3),
      install('noneplaced', 'n1', P2), install('noneplaced', 'n1', P3),
    ]);
    const run = (agentName, instanceId, podId, start, end) => ({
      agentName, instanceId, podId, startedAt: iso(start), completedAt: iso(end),
    });
    await db.collection('agentruns').insertMany([
      run('multi', 'm1', P1, '2026-10-01T10:00:00Z', '2026-10-01T10:01:00Z'),
      run('multi', 'm1', P1, '2026-10-02T10:00:00Z', '2026-10-02T10:05:00Z'),
      run('multi', 'm1', P2, '2026-10-02T10:02:00Z', '2026-10-02T10:03:00Z'),
      run('multi', 'm1', P2, '2026-10-03T09:00:00Z', '2026-10-03T09:01:00Z'),
      run('allin', 'a1', P3, '2026-10-04T08:00:00Z', '2026-10-04T08:01:00Z'),
    ]);
    await db.collection('agentmemories').insertMany([
      {
        agentName: 'solo', instanceId: 'default',
        sections: { long_term: { content: '[2026-09-01T00:00:00.000Z] SECRET-SOLO-ONE\n\n[2026-09-02T00:00:00.000Z] SECRET-SOLO-TWO' } },
      },
      {
        agentName: 'multi', instanceId: 'm1',
        sections: {
          long_term: nativeLongTerm('SECRET-untimed opening blob', [ // a client's text: no time, left over
            '[2026-10-01T10:00:30.000Z] SECRET-in P1 run', // P1
            '[2026-10-02T10:02:30.000Z] SECRET-in both pods\' runs', // P1 and P2: left over
          ]),
          daily: [
            // Daily and shared times are the last write, not where the text came from: held in 2+ pods.
            { date: '2026-10-03', content: 'SECRET-daily', updatedAt: iso('2026-10-03T09:00:30Z') }, // inside a P2 run: held
            { date: '2026-10-01', content: 'SECRET-daily no stamp' }, // the whole day, only P1 ran then: held
          ],
          cycles: {
            entries: [
              { ts: iso('2026-12-01T00:00:00Z'), content: 'SECRET-cycle outside runs' }, // left over
              { ts: iso('2026-10-01T10:00:10Z'), content: 'SECRET-cycle with pod', podId: String(P2) }, // already placed: not counted
            ],
          },
          shared: { content: 'SECRET-shared', updatedAt: iso('2026-10-01T10:00:45Z') }, // inside a P1 run: held
          soul: { content: 'SECRET-soul' },
        },
      },
      {
        agentName: 'allin', instanceId: 'a1',
        sections: { long_term: nativeLongTerm('', ['[2026-10-04T08:00:20.000Z] SECRET-allin']) },
      },
      {
        agentName: 'noneplaced', instanceId: 'n1',
        sections: { long_term: nativeLongTerm('', ['[2026-01-01T00:00:00.000Z] SECRET-none']) },
      },
      {
        agentName: 'orphan', instanceId: 'o1',
        sections: { long_term: { content: 'SECRET-orphan' } },
      },
      { agentName: 'soulonly', instanceId: 'default', sections: { soul: { content: 'SECRET-soul only' } } },
    ]);
  });

  it('counts identities and notes by the run rule', async () => {
    const report = await buildReport(readOnlyDb(db));
    expect(report).toEqual({
      identitiesWithLegacyNotes: 5,
      inNoPod: 1,
      inOnePod: 1,
      inTwoOrMorePods: 3,
      v1ContentKept: 0,
      twoOrMorePods: { allPlaceable: 1, somePlaceable: 1, nonePlaceable: 1 },
      notesTwoOrMorePods: {
        long_term: { placeable: 2, leftOver: 3 },
        daily: { placeable: 0, leftOver: 2 },
        cycles: { placeable: 0, leftOver: 1 },
        shared: { placeable: 0, leftOver: 1 },
      },
      notesAll: {
        long_term: { placeable: 4, leftOver: 4 },
        daily: { placeable: 0, leftOver: 2 },
        cycles: { placeable: 0, leftOver: 1 },
        shared: { placeable: 0, leftOver: 1 },
      },
      held: {
        podPublicOrListed: 0, podGone: 0, ranInAnotherPod: 0, dmPersonUnknown: 0, notTimedAtWrite: 4,
      },
    });
  });

  it('prints aggregates only: no note text, no names, no ids', async () => {
    const report = await buildReport(readOnlyDb(db));
    for (const out of [formatReport(report), JSON.stringify(report)]) {
      expect(out).not.toMatch(/SECRET/);
      for (const name of ['solo', 'multi', 'allin', 'noneplaced', 'orphan', 'soulonly', 'm1', 'a1', 'n1', 'o1']) {
        expect(out).not.toMatch(new RegExp(`\\b${name}\\b`));
      }
      expect(out).not.toMatch(/[0-9a-f]{24}/);
    }
  });

  it('the all-identities table doesn\'t claim one pod means placeable: a one-pod identity can still be held', async () => {
    const printed = formatReport(await buildReport(readOnlyDb(db)));
    expect(printed).toMatch(/^notes, all identities:$/m);
    expect(printed).not.toMatch(/one pod = placeable/);
  });

  it('leaves every collection byte-identical', async () => {
    const before = await hashAll();
    await buildReport(readOnlyDb(db));
    expect(await hashAll()).toBe(before);
  });

  it('reaches no write method through its handle', async () => {
    const collection = readOnlyDb(db).collection('agentmemories');
    for (const method of [
      'insertOne', 'insertMany', 'updateOne', 'updateMany', 'replaceOne', 'deleteOne', 'deleteMany',
      'findOneAndUpdate', 'findOneAndReplace', 'findOneAndDelete', 'bulkWrite', 'drop', 'createIndex',
      'dropIndex', 'rename', 'initializeOrderedBulkOp', 'initializeUnorderedBulkOp',
    ]) {
      expect(() => collection[method]({}, {})).toThrow(ReadOnlyViolation);
    }
    expect(() => collection.aggregate([{ $match: {} }, { $merge: { into: 'x' } }])).toThrow(ReadOnlyViolation);
    expect(() => collection.aggregate([{ $out: 'x' }])).toThrow(ReadOnlyViolation);
    expect(() => { collection.insertOne = () => null; }).toThrow(ReadOnlyViolation);
    expect(Object.keys(readOnlyDb(db))).toEqual(['collection']);
    expect(await db.listCollections({ name: 'x' }).toArray()).toHaveLength(0);
  });

  describe('export and apply', () => {
    let dir;
    beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'f775-place-')); });
    afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

    const exportTo = async (name = 'export.json') => {
      const out = path.join(dir, name);
      const printed = await run(db, ['export', '--out', out]);
      const sha = /export sha256: ([0-9a-f]{64})/.exec(printed)[1];
      return { out, sha, printed };
    };
    const multi = () => db.collection('agentmemories').findOne({ agentName: 'multi' });
    const rows = () => db.collection('podassets').find({ type: 'agent-note' }).toArray();

    it('export writes nothing to the database, prints only sha and count, and is 0600 and never overwritten', async () => {
      const before = await hashAll();
      const { out, printed } = await exportTo();
      expect(await hashAll()).toBe(before);
      expect(printed).toMatch(/^export sha256: [0-9a-f]{64}\nenvelopes: 5$/);
      expect(printed).not.toMatch(/SECRET/);
      expect(fs.statSync(out).mode & 0o777).toBe(0o600);
      // The file is the full old documents, soul included.
      expect(fs.readFileSync(out, 'utf8')).toMatch(/SECRET-soul/);
      await expect(run(db, ['export', '--out', out])).rejects.toThrow(/EEXIST/);
    });

    it('export content never reaches stdout of the real process', async () => {
      const out = path.join(dir, 'child.json');
      const script = path.resolve(__dirname, '../../scripts/place-legacy-memory.js');
      const stdout = execFileSync(process.execPath, [script, 'export', '--out', out], {
        env: { ...process.env, MONGO_URI: uri }, encoding: 'utf8',
      });
      expect(stdout).toMatch(/^export sha256: [0-9a-f]{64}\nenvelopes: 5\n$/);
      expect(fs.readFileSync(out, 'utf8')).toMatch(/SECRET/);
    });

    it('apply refuses without an export, with a wrong sha, or with an export that misses an envelope', async () => {
      const before = await hashAll();
      await expect(applyPlacement(placementWriter(db), {})).rejects.toThrow(PlacementRefused);
      await expect(applyPlacement(placementWriter(db), { exportFile: path.join(dir, 'none.json'), exportSha: 'a'.repeat(64) }))
        .rejects.toThrow(/not found/);
      const { out, sha } = await exportTo();
      await expect(applyPlacement(placementWriter(db), { exportFile: out, exportSha: 'b'.repeat(64) }))
        .rejects.toThrow(/sha does not match/);
      await db.collection('agentmemories').insertOne({ agentName: 'late', instanceId: 'l1', sections: { long_term: { content: 'SECRET-late' } } });
      const withLate = await hashAll();
      await expect(applyPlacement(placementWriter(db), { exportFile: out, exportSha: sha }))
        .rejects.toThrow(/export misses 1 envelope/);
      expect(await hashAll()).toBe(withLate);
      await db.collection('agentmemories').deleteOne({ agentName: 'late' });
      expect(await hashAll()).toBe(before);
    });

    it('places exactly the certain notes, sends the rest to owner_notes, skips a changed envelope; twice is a no-op', async () => {
      const { out, sha } = await exportTo();
      await db.collection('agentmemories').updateOne(
        { agentName: 'noneplaced' }, { $set: { 'sections.long_term.content': '[2026-02-02T00:00:00.000Z] SECRET-edited' } },
      );
      const result = await applyPlacement(placementWriter(db), { exportFile: out, exportSha: sha });
      expect(result.envelopesPlaced).toBe(4);
      expect(result.envelopesSkippedChanged).toBe(1);

      const placed = await rows();
      const where = Object.fromEntries(placed.map((row) => [row.content, String(row.podId)]));
      expect(where).toEqual({
        // A client's text, kept whole: its stamps are its words, not proven times.
        '[2026-09-01T00:00:00.000Z] SECRET-SOLO-ONE': String(P1),
        '[2026-09-02T00:00:00.000Z] SECRET-SOLO-TWO': String(P1),
        'SECRET-in P1 run': String(P1),
        'SECRET-allin': String(P3),
      });
      placed.forEach((row) => {
        expect(row.note).toMatchObject({ kind: 'note', status: 'pending', causedByKind: 'unknown', via: 'placement' });
        expect(row.metadata).toMatchObject({ scope: 'agent' });
      });

      const m = await multi();
      expect(m.sections.owner_notes.entries.map((entry) => entry.content).sort()).toEqual([
        '2026-10-01: SECRET-daily no stamp', '2026-10-03: SECRET-daily',
        'SECRET-cycle outside runs', 'SECRET-in both pods\' runs', 'SECRET-shared', 'SECRET-untimed opening blob',
      ]);
      m.sections.owner_notes.entries.forEach((entry) => expect(entry).toMatchObject({ status: 'pending', via: 'placement' }));
      expect(m.sections.long_term).toBeUndefined();
      expect(m.sections.daily).toBeUndefined();
      expect(m.sections.shared).toBeUndefined();
      expect(m.sections.soul.content).toBe('SECRET-soul');
      expect(m.sections.cycles.entries).toEqual([expect.objectContaining({ content: 'SECRET-cycle with pod' })]);
      const orphan = await db.collection('agentmemories').findOne({ agentName: 'orphan' });
      expect(orphan.sections.owner_notes.entries.map((entry) => entry.content)).toEqual(['SECRET-orphan']);
      const edited = await db.collection('agentmemories').findOne({ agentName: 'noneplaced' });
      expect(edited.sections.long_term.content).toMatch(/SECRET-edited/);
      expect(edited.sections.owner_notes).toBeUndefined();

      const afterFirst = await hashAll();
      const again = await applyPlacement(placementWriter(db), { exportFile: out, exportSha: sha });
      expect(again.envelopesPlaced).toBe(0);
      expect(await hashAll()).toBe(afterFirst);
    });

    it('held notes past the owner-notes cap all stay when the owner\'s DM saves a note, and the DM reads them', async () => {
      const days = OWNER_NOTES_CAP + 10;
      const daily = Array.from({ length: days }, (_, i) => ({
        date: new Date(Date.UTC(2024, 0, 1 + i)).toISOString().slice(0, 10), content: `SECRET-held-day-${i}`,
      }));
      await db.collection('agentmemories').updateOne({ agentName: 'multi' }, { $set: { 'sections.daily': daily } });
      const { out, sha } = await exportTo();
      await applyPlacement(placementWriter(db), { exportFile: out, exportSha: sha });
      const held = (await multi()).sections.owner_notes.entries.filter((entry) => entry.via === 'placement');
      expect(held.length).toBeGreaterThan(OWNER_NOTES_CAP);

      const identity = { agentName: 'multi', instanceId: 'm1' };
      await appendOwnerNote({ identity, content: 'saved in the DM', cause: { kind: 'owner', userId: null }, runtime: 'native', via: 'native-tool' });
      const read = await composeScopedMemory(identity, { kind: 'owner', podId: null, noPodOnly: false });
      const contents = read.ownerNotes.map((entry) => entry.content);
      expect(contents).toEqual(expect.arrayContaining([...held.map((entry) => entry.content), 'saved in the DM']));
      expect(contents).toHaveLength(held.length + 1);
    });

    it('the owner-notes cap still drops the DM\'s own oldest note, keeps held ones in place, and keeps order', async () => {
      const own = (i) => ({ id: `o${i}`, ts: new Date(), content: `own-${i}`, status: 'current', causedByKind: 'owner' });
      const heldNote = (i) => ({ id: `h${i}`, ts: new Date(), content: `held-${i}`, status: 'pending', causedByKind: 'unknown', via: 'placement' });
      const entries = [own(0), heldNote(0), ...Array.from({ length: OWNER_NOTES_CAP - 1 }, (_, i) => own(i + 1)), heldNote(1)];
      await db.collection('agentmemories').insertOne({ agentName: 'capped', instanceId: 'default', sections: { owner_notes: { visibility: 'private', entries } } });
      await appendOwnerNote({
        identity: { agentName: 'capped', instanceId: 'default' }, content: 'own-new', cause: { kind: 'owner', userId: null }, runtime: 'native', via: 'native-tool',
      });
      const after = (await db.collection('agentmemories').findOne({ agentName: 'capped' })).sections.owner_notes.entries.map((entry) => entry.content);
      expect(after.filter((text) => text.startsWith('own-'))).toHaveLength(OWNER_NOTES_CAP);
      expect(after.slice(0, 2)).toEqual(['held-0', 'own-1']);
      expect(after.slice(-2)).toEqual(['held-1', 'own-new']);
    });

    it('the first owner note for an agent with no memory yet starts its record as a plain write would', async () => {
      await appendOwnerNote({
        identity: { agentName: 'fresh', instanceId: 'default' }, content: 'first', cause: { kind: 'owner', userId: null }, runtime: 'native', via: 'native-tool',
      });
      const fresh = await db.collection('agentmemories').findOne({ agentName: 'fresh' });
      expect(fresh).toMatchObject({ content: '', revision: 0, lastSeenRevision: 0 });
      expect(fresh.createdAt).toBeInstanceOf(Date);
      expect(fresh.updatedAt).toBeInstanceOf(Date);
      expect(fresh.sections.owner_notes.entries.map((entry) => entry.content)).toEqual(['first']);
      // A record that already exists keeps its own values.
      await db.collection('agentmemories').updateOne({ agentName: 'fresh' }, { $set: { revision: 7, content: 'kept' } });
      await appendOwnerNote({
        identity: { agentName: 'fresh', instanceId: 'default' }, content: 'second', cause: { kind: 'owner', userId: null }, runtime: 'native', via: 'native-tool',
      });
      const again = await db.collection('agentmemories').findOne({ agentName: 'fresh' });
      expect(again).toMatchObject({ content: 'kept', revision: 7 });
      expect(again.createdAt).toEqual(fresh.createdAt);
    });

    it('apply prints aggregates only', async () => {
      const { out, sha } = await exportTo();
      const printed = await run(db, ['apply', '--export', out, '--export-sha', sha]);
      expect(printed).not.toMatch(/SECRET|multi|solo|[0-9a-f]{24}/);
      expect(printed).toMatch(/envelopes placed: 5/);
    });

    it('daily, shared and cycles are held for an identity in 2+ pods, whatever their time says, and counted', async () => {
      const report = await buildReport(readOnlyDb(db));
      expect(formatReport(report)).toMatch(/held, its time is its last edit or its writer's own, not one fixed when it was written: 4/);
      const { out, sha } = await exportTo();
      const result = await applyPlacement(placementWriter(db), { exportFile: out, exportSha: sha });
      expect(result.held.notTimedAtWrite).toBe(4);
      expect(formatApply(result)).toMatch(/held, its time is its last edit or its writer's own, not one fixed when it was written: 4/);
      const texts = (await rows()).map((row) => row.content);
      expect(texts.filter((text) => /daily|shared/.test(text))).toEqual([]);
      expect(await db.collection('podassets').countDocuments({ podId: P2 })).toBe(0);
    });

    it('an untagged cycle whose ts falls in a run in pod B is held for a multi-pod identity, not placed in B', async () => {
      // A cycle's ts can be the client's: nothing says the kernel stamped it.
      await db.collection('agentmemories').updateOne({ agentName: 'multi' }, {
        $push: { 'sections.cycles.entries': { ts: iso('2026-10-03T09:00:30Z'), content: 'SECRET-cycle in a P2 run' } },
      });
      const { out, sha } = await exportTo();
      const result = await applyPlacement(placementWriter(db), { exportFile: out, exportSha: sha });
      expect(await db.collection('podassets').countDocuments({ podId: P2 })).toBe(0);
      expect((await rows()).map((row) => row.content)).not.toContain('SECRET-cycle in a P2 run');
      expect((await multi()).sections.owner_notes.entries.map((entry) => entry.content)).toContain('SECRET-cycle in a P2 run');
      // Held for its time, beside daily and shared, and the left-over cycle with it.
      expect(result.held.notTimedAtWrite).toBe(5);
    });

    it('a client-written block keeps its leading date text in the placed note', async () => {
      const notes = legacyNotesOf({
        _id: 'e1', sections: { long_term: { content: '[2026-09-01T00:00:00.000Z] a client wrote this date\n\n[2026-09-02T00:00:00.000Z] and this one' } },
      });
      expect(notes.map((note) => note.content))
        .toEqual(['[2026-09-01T00:00:00.000Z] a client wrote this date', '[2026-09-02T00:00:00.000Z] and this one']);
      expect(notes.every((note) => note.from === null)).toBe(true);
    });

    it('export fails and leaves no file when the write comes up short', async () => {
      const out = path.join(dir, 'short.json');
      const realWrite = fs.writeSync;
      // A partial write that goes on: the rest is written, and the file is the whole export.
      const partial = jest.spyOn(fs, 'writeSync').mockImplementationOnce((fd, buffer) => realWrite(fd, buffer, 0, 5));
      let printed;
      try { printed = await run(db, ['export', '--out', out]); } finally { partial.mockRestore(); }
      const sha = /export sha256: ([0-9a-f]{64})/.exec(printed)[1];
      expect(crypto.createHash('sha256').update(fs.readFileSync(out)).digest('hex')).toBe(sha);

      // A write that stops short: no export is reported, and no file blocks the retry.
      const stuck = path.join(dir, 'stuck.json');
      const short = jest.spyOn(fs, 'writeSync')
        .mockImplementationOnce((fd, buffer) => realWrite(fd, buffer, 0, 5))
        .mockImplementationOnce(() => 0);
      try {
        await expect(run(db, ['export', '--out', stuck])).rejects.toThrow(/short/);
      } finally { short.mockRestore(); }
      expect(fs.existsSync(stuck)).toBe(false);
    });

    it('an identity in one pod still places its daily and shared there', async () => {
      await db.collection('agentmemories').updateOne({ agentName: 'solo' }, {
        $set: {
          'sections.daily': [{ date: '2026-09-03', content: 'SECRET-solo daily', updatedAt: iso('2026-09-03T01:00:00Z') }],
          'sections.shared': { content: 'SECRET-solo shared' },
        },
      });
      const { out, sha } = await exportTo();
      await applyPlacement(placementWriter(db), { exportFile: out, exportSha: sha });
      const where = Object.fromEntries((await rows()).map((row) => [row.content, String(row.podId)]));
      expect(where['2026-09-03: SECRET-solo daily']).toBe(String(P1));
      expect(where['SECRET-solo shared']).toBe(String(P1));
    });

    it('keeps a v1 content that differs from long_term as its own note, never clears it, and counts it', async () => {
      await db.collection('agentmemories').updateOne({ agentName: 'multi' }, { $set: { content: 'SECRET-v1 only' } });
      await db.collection('agentmemories').updateOne({ agentName: 'solo' }, { $set: { content: 'SECRET-solo v1' } });
      // An equal mirror (after trim) adds nothing.
      await db.collection('agentmemories').updateOne(
        { agentName: 'allin' }, { $set: { content: '  [2026-10-04T08:00:20.000Z] SECRET-allin\n' } },
      );
      const report = await buildReport(readOnlyDb(db));
      expect(report.v1ContentKept).toBe(2);
      expect(formatReport(report).split('\n')[1]).toBe('v1 content kept as its own note (differs from long_term): 2');
      const { out, sha } = await exportTo();
      const result = await applyPlacement(placementWriter(db), { exportFile: out, exportSha: sha });
      expect(result.v1ContentKept).toBe(2);
      expect(formatApply(result)).toMatch(/v1 content kept as its own note \(differs from long_term\): 2/);

      const m = await multi();
      expect(m.content).toBe('');
      // Untimed, in 2+ pods: held for the owner; the timed long_term blocks place as before.
      expect(m.sections.owner_notes.entries.map((entry) => entry.content)).toContain('SECRET-v1 only');
      const where = Object.fromEntries((await rows()).map((row) => [row.content, String(row.podId)]));
      expect(where['SECRET-in P1 run']).toBe(String(P1));
      // One pod: placed there, like any untimed note of a one-pod identity.
      expect(where['SECRET-solo v1']).toBe(String(P1));
      expect(Object.keys(where).filter((text) => /SECRET-allin/.test(text))).toEqual(['SECRET-allin']);
    });

    it('keeps a v1 content beside an empty long_term', async () => {
      await db.collection('agentmemories').insertOne({
        agentName: 'solo2', instanceId: 'default', content: 'SECRET-v1 beside empty', sections: { long_term: { content: '' } },
      });
      const { out, sha } = await exportTo();
      await applyPlacement(placementWriter(db), { exportFile: out, exportSha: sha });
      const env = await db.collection('agentmemories').findOne({ agentName: 'solo2' });
      expect(env.content).toBe('');
      expect(env.sections.owner_notes.entries.map((entry) => entry.content)).toEqual(['SECRET-v1 beside empty']);
    });

    // A handle whose envelope reads are stale (the export's state) while every write is real.
    const staleReads = (exportedById) => {
      const writer = placementWriter(db);
      return {
        collection: (name) => {
          const real = writer.collection(name);
          if (name !== 'agentmemories') return real;
          return {
            find: () => [...exportedById.values()],
            findOne: async ({ _id }) => exportedById.get(String(_id)) || null,
            updateOne: (filter, update) => real.updateOne(filter, update),
          };
        },
      };
    };
    const readExported = (file) => {
      const { EJSON } = require('mongodb').BSON; // eslint-disable-line global-require
      const parsed = EJSON.parse(fs.readFileSync(file, 'utf8'), { relaxed: false });
      return new Map(parsed.envelopes.map((envelope) => [String(envelope._id), envelope]));
    };

    it('a second apply that loses the envelope write never deletes the rows the first apply placed', async () => {
      const { out, sha } = await exportTo();
      await applyPlacement(placementWriter(db), { exportFile: out, exportSha: sha });
      const placedFirst = (await rows()).map((row) => String(row._id)).sort();
      expect(placedFirst.length).toBeGreaterThan(0);

      const second = await applyPlacement(staleReads(readExported(out)), { exportFile: out, exportSha: sha });
      expect(second.envelopesPlaced).toBe(0);
      expect((await rows()).map((row) => String(row._id)).sort()).toEqual(placedFirst);
    });

    it('an apply that loses the envelope write takes back the rows it inserted', async () => {
      const { out, sha } = await exportTo();
      // The envelopes change after the fingerprint check: every write misses.
      await db.collection('agentmemories').updateMany({}, { $set: { content: 'SECRET-changed in between' } });
      const result = await applyPlacement(staleReads(readExported(out)), { exportFile: out, exportSha: sha });
      expect(result.envelopesSkippedChanged).toBe(5);
      expect(await rows()).toEqual([]);
    });

    // apply's handle with some methods replaced, every other read and write real.
    const hooked = (hooks) => {
      const writer = placementWriter(db);
      return {
        collection: (name) => {
          const real = writer.collection(name);
          if (!hooks[name]) return real;
          return new Proxy({}, { get: (_t, prop) => (hooks[name][prop] ? hooks[name][prop](real) : real[prop]) });
        },
      };
    };
    const ownerNotes = async (agentName) => ((await db.collection('agentmemories').findOne({ agentName }))
      ?.sections?.owner_notes?.entries || []).map((entry) => entry.content);
    const rowsWith = (content) => db.collection('podassets').find({ type: 'agent-note', content }).toArray();

    describe('a stamp in text a client wrote is not a time (§A10)', () => {
      const setMulti = (longTerm) => db.collection('agentmemories').updateOne(
        { agentName: 'multi' }, { $set: { 'sections.long_term': longTerm } },
      );
      const applyNow = async () => {
        const { out, sha } = await exportTo();
        return applyPlacement(placementWriter(db), { exportFile: out, exportSha: sha });
      };

      it('a stamped block a CAP client wrote is held, though a run in one pod covers its time', async () => {
        await setMulti({ content: '[2026-10-01T10:00:30.000Z] SECRET-client stamped', source: CLIENT_SOURCE });
        await applyNow();
        expect(await rowsWith('SECRET-client stamped')).toHaveLength(0);
        expect(await ownerNotes('multi')).toContain('[2026-10-01T10:00:30.000Z] SECRET-client stamped');
      });

      it('a native block appended after the client\'s write is still placed by its run', async () => {
        await setMulti(nativeLongTerm('[2026-10-01T10:00:30.000Z] SECRET-client stamped', ['[2026-10-01T10:00:40.000Z] SECRET-native after']));
        await applyNow();
        expect(await rowsWith('SECRET-client stamped')).toHaveLength(0);
        expect((await rowsWith('SECRET-native after')).map((row) => String(row.podId))).toEqual([String(P1)]);
        expect(await ownerNotes('multi')).toContain('[2026-10-01T10:00:30.000Z] SECRET-client stamped');
      });

      it('a stamp quoted inside a native append is text: the append is one note, timed by its own stamp (D2)', async () => {
        // The kernel wrote this at 10-03, in a P2 run; the model's text quotes an older stamp from a P1 run.
        await setMulti(nativeLongTerm('', ['[2026-10-03T09:00:30.000Z] note from owner DM\n\n[2026-10-01T10:00:30.000Z] SECRET-quoted']));
        const notes = legacyNotesOf({ _id: 'e', sections: { long_term: (await multi()).sections.long_term } });
        expect(notes.filter((note) => note.section === 'long_term').map((note) => [note.from, note.content])).toEqual([
          [iso('2026-10-03T09:00:30.000Z').getTime(), 'note from owner DM\n\n[2026-10-01T10:00:30.000Z] SECRET-quoted'],
        ]);
        await applyNow();
        const placed = await db.collection('podassets').find({ type: 'agent-note', content: /SECRET-quoted/ }).toArray();
        expect(placed.map((row) => String(row.podId))).toEqual([String(P2)]);
      });

      it('a native append whose leading stamp isn\'t the time the kernel recorded is held (D2)', async () => {
        // Same text as a placeable P1 note, but the version says it was written at 10-03.
        await setMulti(nativeLongTerm('', ['[2026-10-01T10:00:30.000Z] SECRET-restamped'], { at: iso('2026-10-03T09:00:30.000Z') }));
        const notes = legacyNotesOf({ _id: 'e', sections: { long_term: (await multi()).sections.long_term } });
        expect(notes.filter((note) => note.section === 'long_term').map((note) => note.from)).toEqual([null]);
        await applyNow();
        expect(await rowsWith('SECRET-restamped')).toHaveLength(0);
        expect(await ownerNotes('multi')).toContain('SECRET-restamped');
      });

      it('when the client-written prefix can\'t be found, every block is held', async () => {
        const native = '[2026-10-01T10:00:40.000Z] SECRET-native after';
        const cases = [
          // no source at all: nothing says who wrote it
          { content: `[2026-10-01T10:00:30.000Z] SECRET-a\n\n${native}` },
          // the text doesn't start with the version the client wrote
          {
            content: `[2026-10-01T10:00:30.000Z] SECRET-a\n\n${native}`,
            source: NATIVE_SOURCE,
            history: [{ content: 'SECRET-something else', source: CLIENT_SOURCE }],
          },
          // every recorded version is a native append and the history is full
          nativeLongTerm('', Array.from({ length: 11 }, (_, i) => `[2026-10-01T10:00:${String(30 + i).padStart(2, '0')}.000Z] SECRET-n${i}`)),
        ];
        expect(cases[2].history).toHaveLength(HISTORY_CAP);
        for (const longTerm of cases) {
          const notes = legacyNotesOf({ _id: 'e', sections: { long_term: longTerm } });
          expect(notes.length).toBeGreaterThan(1);
          expect(notes.filter((note) => note.from !== null)).toEqual([]);
        }
        // The same text with its provenance intact keeps the native block's time.
        const intact = legacyNotesOf({ _id: 'e', sections: { long_term: nativeLongTerm('[2026-10-01T10:00:30.000Z] SECRET-a', [native]) } });
        expect(intact.map((note) => note.from !== null)).toEqual([false, true]);
        expect(HISTORY_CAP).toBe(MEMORY_HISTORY_CAP);
      });
    });

    describe('a rerun after a stopped apply', () => {
      // The first attempt places its rows, then stops before any envelope write.
      const stoppedApply = async (out, sha) => {
        const { _id: multiId } = await multi();
        const crashing = hooked({
          agentmemories: {
            updateOne: (real) => (filter, update) => {
              if (String(filter._id) === String(multiId)) throw new Error('stopped');
              return real.updateOne(filter, update);
            },
          },
        });
        await expect(applyPlacement(crashing, { exportFile: out, exportSha: sha })).rejects.toThrow('stopped');
      };

      it('holds a note a new run makes ambiguous, and leaves no copy in the pod', async () => {
        const { out, sha } = await exportTo();
        await stoppedApply(out, sha);
        expect(await rowsWith('SECRET-in P1 run')).toHaveLength(1);
        await db.collection('agentruns').insertOne({
          agentName: 'multi', instanceId: 'm1', podId: P2, startedAt: iso('2026-10-01T10:00:20Z'), completedAt: iso('2026-10-01T10:00:50Z'),
        });
        await applyPlacement(placementWriter(db), { exportFile: out, exportSha: sha });
        expect(await rowsWith('SECRET-in P1 run')).toHaveLength(0);
        expect(await ownerNotes('multi')).toContain('SECRET-in P1 run');
      });

      it('moves the row when the note now belongs to another pod', async () => {
        const { out, sha } = await exportTo();
        await stoppedApply(out, sha);
        await db.collection('agentruns').updateOne(
          { agentName: 'multi', startedAt: iso('2026-10-01T10:00:00Z') }, { $set: { podId: P2 } },
        );
        await applyPlacement(placementWriter(db), { exportFile: out, exportSha: sha });
        expect((await rowsWith('SECRET-in P1 run')).map((row) => String(row.podId))).toEqual([String(P2)]);
      });

      it('keeps one row when nothing changed', async () => {
        const { out, sha } = await exportTo();
        await stoppedApply(out, sha);
        const first = (await rowsWith('SECRET-in P1 run')).map((row) => String(row._id));
        expect(first).toHaveLength(1);
        await applyPlacement(placementWriter(db), { exportFile: out, exportSha: sha });
        expect((await rowsWith('SECRET-in P1 run')).map((row) => String(row._id))).toEqual(first);
      });
    });

    it('a pod deleted after apply settled it keeps no placed row, and the envelope is left for the next run, which holds the note', async () => {
      const { out, sha } = await exportTo();
      // The pod is claimed for deletion right after the first row lands in it.
      const claiming = hooked({
        podassets: {
          updateOne: (real) => async (...args) => {
            const res = await real.updateOne(...args);
            await db.collection('pods').updateOne({ _id: P1 }, { $set: { deletingAt: new Date() } });
            return res;
          },
        },
      });
      const first = await applyPlacement(claiming, { exportFile: out, exportSha: sha });
      expect(await db.collection('podassets').countDocuments({ podId: P1 })).toBe(0);
      expect(first.envelopesSkippedChanged).toBeGreaterThan(0);
      const solo = await db.collection('agentmemories').findOne({ agentName: 'solo' });
      expect(solo.sections.long_term.content).toMatch(/SECRET-SOLO-ONE/);

      const second = await applyPlacement(placementWriter(db), { exportFile: out, exportSha: sha });
      expect(second.held.podGone).toBeGreaterThan(0);
      expect(await ownerNotes('solo')).toEqual(['[2026-09-01T00:00:00.000Z] SECRET-SOLO-ONE', '[2026-09-02T00:00:00.000Z] SECRET-SOLO-TWO']);
      expect(await db.collection('podassets').countDocuments({ podId: P1 })).toBe(0);
    });

    it('apply\'s handle reaches only the writes placement makes', () => {
      const writer = placementWriter(db);
      expect(() => writer.collection('agentmemories').deleteMany({})).toThrow(ReadOnlyViolation);
      expect(() => writer.collection('agentmemories').updateOne({}, { $set: { x: 1 } })).toThrow(ReadOnlyViolation);
      expect(() => writer.collection('podassets').updateOne({ type: 'doc' }, { $set: { x: 1 } })).toThrow(ReadOnlyViolation);
      expect(() => writer.collection('podassets').deleteMany({ type: 'agent-note' })).toThrow(ReadOnlyViolation);
      // A rollback names the rows its own attempt inserted, not only their keys.
      expect(() => writer.collection('podassets').deleteMany({ type: 'agent-note', 'note.placementKey': { $in: ['k'] } }))
        .toThrow(ReadOnlyViolation);
      expect(() => writer.collection('agentinstallations').updateOne({ _id: 1 }, {})).toThrow(ReadOnlyViolation);
      expect(() => writer.collection('pods').insertOne({})).toThrow(ReadOnlyViolation);
    });
  });

  describe('placement is certain or it holds (ADR-003 §A1 rule 4, §A10)', () => {
    const PUB = oid();
    const LST = oid();
    const PRV = oid();
    const OTHER = oid();
    const BEN_ROOM = oid();
    const ANA_ROOM = oid();
    const ANA = oid();
    const BEN = oid();
    const BOT = oid();
    let dir;

    beforeEach(async () => {
      await Promise.all(COLLECTIONS.map((name) => db.collection(name).deleteMany({})));
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'f775-certain-'));
      const team = (_id, fields) => ({
        _id, name: 'p', type: 'team', members: [ANA, BEN, BOT], publicRead: false, communityListed: false, joinPolicy: 'invite-only', ...fields,
      });
      await db.collection('pods').insertMany([
        team(PUB, { publicRead: true, joinPolicy: 'open' }),
        team(LST, { publicRead: true, communityListed: true, joinPolicy: 'open' }),
        team(PRV),
        team(OTHER),
        { _id: BEN_ROOM, name: 'ben dm', type: 'agent-room', members: [BEN, BOT] },
        { _id: ANA_ROOM, name: 'ana dm', type: 'agent-room', members: [ANA, BOT] },
      ]);
      await db.collection('users').insertMany([
        { _id: ANA, username: 'ana-u', email: 'a@t.co' }, { _id: BEN, username: 'ben-u', email: 'b@t.co' },
        { _id: BOT, username: 'bot-u', email: 'bot@t.co', isBot: true },
      ]);
      const install = (agentName, podId, installedBy = ANA) => ({
        agentName, instanceId: 'default', podId, installedBy, status: 'active', version: '1.0.0',
      });
      await db.collection('agentinstallations').insertMany([
        install('pubsolo', PUB),
        install('lstsolo', LST),
        install('ranelse', PRV),
        install('dmsolo', BEN_ROOM, BEN),
        install('ownerdm', PRV), install('ownerdm', ANA_ROOM),
        install('multipub', PRV), install('multipub', PUB),
      ]);
      const runIn = (agentName, podId, start, end) => ({
        agentName, instanceId: 'default', podId, startedAt: iso(start), completedAt: iso(end),
      });
      await db.collection('agentruns').insertMany([
        runIn('ranelse', OTHER, '2026-06-01T00:00:00Z', '2026-06-01T00:01:00Z'),
        runIn('ownerdm', ANA_ROOM, '2026-10-01T10:00:00Z', '2026-10-01T10:01:00Z'),
        runIn('multipub', PUB, '2026-10-01T10:00:00Z', '2026-10-01T10:01:00Z'),
      ]);
      const legacy = (agentName, text) => ({
        agentName, instanceId: 'default', sections: { long_term: nativeLongTerm('', [`[2026-10-01T10:00:30.000Z] ${text}`]) },
      });
      await db.collection('agentmemories').insertMany([
        legacy('pubsolo', 'SECRET-public'),
        legacy('lstsolo', 'SECRET-listed'),
        legacy('ranelse', 'SECRET-ran elsewhere'),
        legacy('dmsolo', 'SECRET-ben dm'),
        legacy('ownerdm', 'SECRET-ana dm'),
        legacy('multipub', 'SECRET-run in public'),
      ]);
    });
    afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

    const applied = async () => {
      const out = path.join(dir, 'export.json');
      const printed = await run(db, ['export', '--out', out]);
      const sha = /export sha256: ([0-9a-f]{64})/.exec(printed)[1];
      return applyPlacement(placementWriter(db), { exportFile: out, exportSha: sha });
    };
    const ownerNotesOf = async (agentName) => ((await db.collection('agentmemories').findOne({ agentName }))
      ?.sections?.owner_notes?.entries || []).map((entry) => entry.content);
    const rowsOf = (agentName) => db.collection('podassets').find({ type: 'agent-note', 'metadata.agentName': agentName }).toArray();

    it('never places into a public or listed pod, sole pod or by the run rule; holds the notes and says how many', async () => {
      const report = await buildReport(readOnlyDb(db));
      expect(report.held).toMatchObject({ podPublicOrListed: 3 });
      expect(formatReport(report)).toMatch(/held, the pod is public or listed: 3/);

      const result = await applied();
      expect(result.held).toMatchObject({ podPublicOrListed: 3 });
      expect(formatApply(result)).toMatch(/held, the pod is public or listed: 3/);
      for (const [agentName, text] of [['pubsolo', 'SECRET-public'], ['lstsolo', 'SECRET-listed'], ['multipub', 'SECRET-run in public']]) {
        // eslint-disable-next-line no-await-in-loop
        expect(await rowsOf(agentName)).toHaveLength(0);
        // eslint-disable-next-line no-await-in-loop
        expect(await ownerNotesOf(agentName)).toEqual([text]);
      }
      expect(await db.collection('podassets').countDocuments({ podId: { $in: [PUB, LST] } })).toBe(0);
    });

    it('holds every note of an identity in one pod that ran in another pod', async () => {
      const report = await buildReport(readOnlyDb(db));
      expect(report.held).toMatchObject({ ranInAnotherPod: 1 });
      expect(formatReport(report)).toMatch(/held, the agent ran in another pod: 1/);
      await applied();
      expect(await rowsOf('ranelse')).toHaveLength(0);
      expect(await ownerNotesOf('ranelse')).toEqual(['SECRET-ran elsewhere']);
    });

    it('a run nobody closed counts against every other pod, and alone places only a note from its first minute', async () => {
      const at = '2026-10-01T10:00:00Z';
      const cases = [
        // Written while A's open run and B's finished one were both going.
        ['openboth', '2026-10-01T10:05:00.000Z', [[PRV, at], [ANA_ROOM, '2026-10-01T10:04:00Z', '2026-10-01T10:06:00Z']], null],
        // Only the open run, but well after it started: it may have ended by then.
        ['openlater', '2026-10-01T10:05:00.000Z', [[PRV, at]], null],
        ['openstart', '2026-10-01T10:00:30.000Z', [[PRV, at]], PRV],
      ];
      await db.collection('agentinstallations').insertMany(cases.flatMap(([agentName]) => [PRV, ANA_ROOM].map((podId) => ({
        agentName, instanceId: 'default', podId, installedBy: ANA, status: 'active', version: '1.0.0',
      }))));
      await db.collection('agentruns').insertMany(cases.flatMap(([agentName, , runs]) => runs.map(([podId, start, end]) => ({
        agentName, instanceId: 'default', podId, startedAt: iso(start), ...(end ? { completedAt: iso(end) } : {}),
      }))));
      await db.collection('agentmemories').insertMany(cases.map(([agentName, stamp]) => ({
        agentName, instanceId: 'default', sections: { long_term: nativeLongTerm('', [`[${stamp}] SECRET-${agentName}`]) },
      })));
      await applied();
      for (const [agentName, , , pod] of cases) {
        // eslint-disable-next-line no-await-in-loop
        expect([agentName, (await rowsOf(agentName)).map((row) => String(row.podId))]).toEqual([agentName, pod ? [String(pod)] : []]);
        // eslint-disable-next-line no-await-in-loop
        expect([agentName, await ownerNotesOf(agentName)]).toEqual([agentName, pod ? [] : [`SECRET-${agentName}`]]);
      }
    });

    it('a note placed in a DM carries that DM\'s person: read in the DM, gone with their account', async () => {
      await applied();
      const [benRow] = await rowsOf('dmsolo');
      expect(String(benRow.podId)).toBe(String(BEN_ROOM));
      expect(benRow.note).toMatchObject({ label: 'private', status: 'pending', via: 'placement' });
      expect(String(benRow.note.dmPersonId)).toBe(String(BEN));
      const [anaRow] = await rowsOf('ownerdm');
      expect(String(anaRow.podId)).toBe(String(ANA_ROOM));
      expect(String(anaRow.note.dmPersonId)).toBe(String(ANA));

      // Each DM's turns read their placed note, the owner's own DM included.
      const read = async (agentName, podId) => {
        const identity = { agentName, instanceId: 'default' };
        const scope = await scopeForPod(identity, await loadPodForMemory(String(podId)));
        return { scope: scope.kind, composed: JSON.stringify(await composeScopedMemory(identity, scope)) };
      };
      expect(await read('ownerdm', ANA_ROOM)).toEqual({ scope: 'owner', composed: expect.stringContaining('SECRET-ana dm') });
      expect((await read('ownerdm', PRV)).composed).not.toContain('SECRET-ana dm');
      expect((await read('dmsolo', BEN_ROOM)).composed).toContain('SECRET-ben dm');

      await deleteAgentNotesFor(String(BEN));
      await deleteAgentNotesFor(String(ANA));
      expect(await rowsOf('dmsolo')).toHaveLength(0);
      expect(await rowsOf('ownerdm')).toHaveLength(0);
    });

    it('a DM with no one person to name holds its notes', async () => {
      await db.collection('pods').updateOne({ _id: BEN_ROOM }, { $set: { members: [BEN, ANA, BOT] } });
      const result = await applied();
      expect(result.held).toMatchObject({ dmPersonUnknown: 1 });
      expect(await rowsOf('dmsolo')).toHaveLength(0);
      expect(await ownerNotesOf('dmsolo')).toEqual(['SECRET-ben dm']);
    });

    it('a pod that is gone holds its notes', async () => {
      await db.collection('pods').deleteOne({ _id: PRV });
      await db.collection('agentinstallations').deleteMany({ agentName: 'ranelse' });
      await db.collection('agentinstallations').insertOne({ agentName: 'ranelse', instanceId: 'default', podId: PRV, status: 'active' });
      await db.collection('agentruns').deleteMany({ agentName: 'ranelse' });
      const result = await applied();
      expect(result.held).toMatchObject({ podGone: 1 });
      expect(await ownerNotesOf('ranelse')).toEqual(['SECRET-ran elsewhere']);
    });

    it('reads a pod the way the backend does', () => {
      const shapes = [];
      ['team', 'chat', 'agent-room', 'agent-dm', 'agent-admin'].forEach((type) => {
        [undefined, false, true].forEach((publicRead) => {
          [undefined, false, true].forEach((communityListed) => {
            shapes.push({ type, publicRead, communityListed });
          });
        });
      });
      shapes.forEach((pod) => expect([pod, notesAllowedIn(pod)]).toEqual([pod, podLocalNotesAllowed(pod)]));
    });
  });
});
