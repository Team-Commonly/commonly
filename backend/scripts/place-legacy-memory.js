#!/usr/bin/env node
/**
 * F775: place memory written before pods had memory in the pod it came from
 * (ADR-003 amendment §A10). Plain Node, no build step: it needs only the
 * `mongodb` driver, which the backend's runtime image already installs.
 *
 *   node scripts/place-legacy-memory.js report [--json]
 *   node scripts/place-legacy-memory.js export --out <file>
 *   node scripts/place-legacy-memory.js apply --export <file> --export-sha <sha256>
 *
 * MONGO_URI comes from the environment and is never printed. Output is
 * aggregates only: no note text, no names, no ids. A failure prints only the
 * error's class name.
 *
 * Run `apply` once, from one shell.
 *
 * The rule (no guessing, ever: a guessed pod is the leak):
 * - A note is placeable when the moment it was written falls inside native
 *   runs (AgentRun rows) of that agent in exactly one pod. Runs in two pods,
 *   or none, leave it over. Only a time fixed when the note was written counts
 *   (a native `[ISO]` long-term block, a cycle's stamp): a `daily` entry's or
 *   the `shared` section's time is its last write, which may have carried text
 *   from any pod, so for an identity in 2+ pods those are held. An identity
 *   installed in one pod places every note there, unless it has a run in any
 *   other pod (then its notes may have come from there, so none is placed);
 *   one in no pod places none. A stamp counts only where the kernel's native
 *   append wrote it: a client's write is stored verbatim, so a `[ISO]` in
 *   text a client wrote is not a time (the section's `source` and `history`
 *   say which text the kernel appended). Each native append is one note,
 *   timed only by its leading stamp, and only when that stamp is the time the
 *   kernel recorded for the write; a `[ISO]` inside an append's own text is
 *   the model's text, not a time.
 * - A v1 `content` that differs from `long_term` (a v1 write after a v2 one)
 *   is kept as one more untimed note, never cleared unread. The report counts
 *   these first.
 * - A note is placed only into a pod that exists and keeps notes: never into
 *   a public or listed pod (ADR-003 §A1), where anyone who joins could read
 *   it. A note placed in an agent-room carries that room's one person
 *   (`dmPersonId`, label 'private'), so the room's turns read it, the owner's
 *   own DM included, and that person's account deletion removes it. A room
 *   with no one person to name holds its notes.
 * - A placed note becomes an 'agent-note' row in its pod, pending, cause
 *   unknown. Every note left over goes to the envelope's `owner_notes`, read
 *   only in the owner's own DM and shown on the owner screen under "From
 *   before pods had memory". The report and apply count the notes held, by
 *   reason.
 * - `soul`, `runtime_meta`, `relationships` and `dedup_state` aren't touched.
 * - When the envelope changed between apply's check and its write, or a pod it
 *   placed into is being deleted, apply takes back only the rows its own
 *   attempt inserted, never rows another run placed. A rerun after a stopped
 *   attempt first removes that attempt's rows the placement no longer names.
 *
 * `report` and `export` hold only `readOnlyDb(...)`, which exposes find,
 * countDocuments, distinct and aggregate (without $out or $merge). `apply`
 * holds `placementWriter(...)`, which adds the three writes it makes.
 */
/* eslint-disable max-classes-per-file -- two error classes, see ReadOnlyViolation below */
const crypto = require('crypto');
const fs = require('fs');

const READ_METHODS = new Set(['find', 'findOne', 'countDocuments', 'distinct', 'aggregate']);
const WRITE_STAGES = ['$out', '$merge'];

// Two error classes on purpose: the entry point prints a refusal's message and
// only the class name of anything else, so the two must stay distinguishable.

class ReadOnlyViolation extends Error {}
class PlacementRefused extends Error {}

const guardedCollection = (collection, allowed) => new Proxy({}, {
  get(_target, prop) {
    if (typeof prop !== 'string' || !allowed[prop]) {
      return () => { throw new ReadOnlyViolation(`place-legacy-memory: ${String(prop)} refused`); };
    }
    return allowed[prop](collection);
  },
  set: () => { throw new ReadOnlyViolation('place-legacy-memory: handle is fixed'); },
  defineProperty: () => { throw new ReadOnlyViolation('place-legacy-memory: handle is fixed'); },
});

const readMethods = () => {
  const methods = {};
  READ_METHODS.forEach((name) => {
    methods[name] = (collection) => (...args) => collection[name](...args);
  });
  methods.aggregate = (collection) => (pipeline, options) => {
    const writes = (stage) => WRITE_STAGES.some((key) => Object.prototype.hasOwnProperty.call(stage || {}, key));
    if ((pipeline || []).some(writes)) throw new ReadOnlyViolation('place-legacy-memory: $out/$merge refused');
    return collection.aggregate(pipeline, options);
  };
  return methods;
};

const readOnlyDb = (db) => Object.freeze({
  collection: (name) => guardedCollection(db.collection(name), readMethods()),
});

/** apply's handle: reads, plus exactly the writes placement makes, each on its own collection. */
const placementWriter = (db) => Object.freeze({
  collection: (name) => {
    const methods = readMethods();
    if (name === 'podassets') {
      methods.updateOne = (collection) => (filter, update, options) => {
        if (filter?.type !== 'agent-note' || !filter['note.placementKey']) throw new ReadOnlyViolation('place-legacy-memory: only placed notes');
        return collection.updateOne(filter, update, options);
      };
      methods.deleteMany = (collection) => (filter) => {
        // A rollback names the rows its own attempt inserted (by _id), and their keys.
        if (filter?.type !== 'agent-note' || !filter['note.placementKey']?.$in || !Array.isArray(filter._id?.$in)) {
          throw new ReadOnlyViolation('place-legacy-memory: only placed notes');
        }
        return collection.deleteMany(filter);
      };
    }
    if (name === 'agentmemories') {
      methods.updateOne = (collection) => (filter, update) => {
        if (!filter?._id) throw new ReadOnlyViolation('place-legacy-memory: one envelope at a time');
        return collection.updateOne(filter, update);
      };
    }
    return guardedCollection(db.collection(name), methods);
  },
});

const COLLATION = { locale: 'en', strength: 2 };
const RUN_GRACE_MS = 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const NOTE_START = /^\[(\d{4}-\d{2}-\d{2}T[^\]]+)\] /;
const SECTIONS = ['long_term', 'daily', 'cycles', 'shared'];
// Sections whose stored time isn't one the kernel fixed when the text was
// written: daily and shared keep the last write's, and a cycle keeps whatever
// `ts` its writer sent (a CAP client may send one), so it can't place by runs.
const RESTAMPED_SECTIONS = new Set(['daily', 'shared', 'cycles']);
// The envelope fields placement reads and changes. Compared whole to the export.
const LEGACY_FIELDS = ['content', 'sections.long_term', 'sections.daily', 'sections.cycles', 'sections.shared'];

const toTime = (value) => {
  if (!value) return null;
  const time = new Date(value).getTime();
  return Number.isFinite(time) ? time : null;
};

const getPath = (doc, dotted) => dotted.split('.').reduce((value, key) => (value == null ? undefined : value[key]), doc);

const NATIVE_APPEND_VIA = 'native-tool';
// models/AgentMemory MEMORY_HISTORY_CAP, restated (no build step; a test holds the two equal).
const HISTORY_CAP = 10;
const splitBlocks = (text) => text.split(/\n\n(?=\[\d{4}-\d{2}-\d{2}T[^\]]+\] )/);

/**
 * long_term split by who wrote what. Only the kernel's own native append
 * writes `[ISO] text` with a time it fixed; a CAP write stores client text
 * verbatim, stamps included, so a stamp there isn't provenance. Each write
 * records its source and pushes the version it replaced, with that version's
 * source, into `history`. A native append's text is exactly its version minus
 * the version before it (`content.slice(prior.length + 2)`), so each append is
 * rebuilt from the history as one note. Walking back through native appends
 * reaches the last version something else wrote: the client's `prefix`.
 *
 * Returns `{ prefix, appends }`, appends oldest first, each `{ text, times }`
 * where `times` are the moments the kernel recorded for that write (its
 * `source.writtenAt`, and the replaced entry's `replacedAt`), or null when
 * the split can't be established: a version that isn't text, a history capped
 * out, or a version that doesn't extend the one before it.
 */
const longTermPieces = (longTerm) => {
  const versions = [
    { content: longTerm.content, source: longTerm.source },
    ...(Array.isArray(longTerm.history) ? longTerm.history : []),
  ];
  const appends = [];
  for (let k = 0; k < versions.length; k += 1) {
    const version = versions[k];
    if (typeof version?.content !== 'string') return null;
    if (version.source?.via !== NATIVE_APPEND_VIA) return { prefix: version.content, appends: appends.reverse() };
    const older = versions[k + 1];
    let prior;
    if (older) {
      if (typeof older.content !== 'string') return null;
      prior = older.content;
    } else {
      // The oldest recorded version is a native append. Its prior was empty (a
      // non-empty prior is always pushed) unless the history is full.
      if (versions.length - 1 >= HISTORY_CAP) return null;
      prior = '';
    }
    const joiner = prior ? '\n\n' : '';
    if (!version.content.startsWith(prior + joiner)) return null;
    appends.push({
      text: version.content.slice(prior.length + joiner.length),
      times: [toTime(version.source?.writtenAt), toTime(older?.replacedAt)].filter((time) => time !== null),
    });
  }
  return { prefix: '', appends: appends.reverse() };
};

/**
 * The legacy notes of one envelope, each with the time span it was written in
 * (`null` when nothing says when). Native notes in long_term are the appends
 * the kernel made after the last client write, one note each, timed by their
 * leading stamp only when it is the time the kernel recorded; any other
 * long_term text, stamped or not, has no time. A v1 `content`
 * that differs from `long_term` is one more untimed note (`v1: true`), last,
 * so the keys of the notes before it don't move.
 */
const legacyNotesOf = (envelope) => {
  const sections = envelope?.sections || {};
  const notes = [];
  const envelopeText = typeof envelope?.content === 'string' ? envelope.content : '';
  const longTermIsText = typeof sections.long_term?.content === 'string';
  const longTerm = longTermIsText ? sections.long_term.content : envelopeText;
  // A block with no proof the kernel wrote it keeps its text whole: a leading
  // stamp there is the writer's words, not a time placement may drop.
  const untimed = (text) => splitBlocks(text).forEach((block) => {
    if (!block.trim()) return;
    notes.push({
      section: 'long_term', from: null, to: null, content: block,
    });
  });
  // Blocks a client wrote keep no time, whatever their text says. A v1
  // `content` has no provenance at all, so none of its blocks are timed.
  const pieces = longTermIsText ? longTermPieces(sections.long_term) : null;
  if (!pieces) {
    if (longTerm.trim()) untimed(longTerm);
  } else {
    untimed(pieces.prefix);
    // Each native append is one note. Only its leading stamp can time it, and
    // only when the kernel recorded that same moment for the write; any other
    // stamp in it is the model's text (a quoted earlier note, say).
    pieces.appends.forEach(({ text, times }) => {
      if (!text.trim()) return;
      const match = NOTE_START.exec(text);
      const stamp = match ? toTime(match[1]) : null;
      const at = stamp !== null && times.includes(stamp) ? stamp : null;
      notes.push({
        section: 'long_term', from: at, to: at, content: match ? text.slice(match[0].length) : text,
      });
    });
  }
  (Array.isArray(sections.daily) ? sections.daily : []).forEach((entry) => {
    if (!entry || !String(entry.content || '').trim()) return;
    const at = toTime(entry.updatedAt);
    const day = toTime(`${entry.date}T00:00:00Z`);
    const content = `${entry.date}: ${entry.content}`;
    if (at !== null) {
      notes.push({
        section: 'daily', from: at, to: at, content,
      });
    } else {
      notes.push({
        section: 'daily', from: day, to: day === null ? null : day + DAY_MS - 1, content,
      });
    }
  });
  (sections.cycles?.entries || []).forEach((entry) => {
    // A cycle with a pod is already placed; one saved with no pod (`noPod`) is
    // owner-private, never legacy.
    if (!entry || entry.podId || entry.noPod) return;
    const at = toTime(entry.ts);
    notes.push({
      section: 'cycles', from: at, to: at, content: String(entry.content || ''),
    });
  });
  if (String(sections.shared?.content || '').trim()) {
    const at = toTime(sections.shared.updatedAt) ?? toTime(sections.shared.source?.writtenAt);
    notes.push({
      section: 'shared', from: at, to: at, content: sections.shared.content,
    });
  }
  const v1Text = envelopeText.trim();
  if (typeof sections.long_term?.content === 'string' && v1Text && v1Text !== sections.long_term.content.trim()) {
    notes.push({
      section: 'long_term', from: null, to: null, content: envelopeText, v1: true,
    });
  }
  return notes.map((note, index) => ({
    ...note,
    key: crypto.createHash('sha256').update(`${envelope._id}|${note.section}|${index}|${note.content}`).digest('hex'),
  }));
};

/**
 * The pod a note goes to under the run rule, or null when runs don't settle it.
 * Only a time fixed at write counts: daily and shared never go by runs.
 * A run nobody closed (`open`) may still be going, so it counts against every
 * other pod from its start on, but places a note only in the minute after it.
 */
const podForNote = (note, runs) => {
  if (RESTAMPED_SECTIONS.has(note.section)) return null;
  if (note.from === null || note.to === null) return null;
  const possible = runs.filter((run) => run.start <= note.to && (run.open || note.from <= run.end));
  const pods = new Set(possible.map((run) => run.podId));
  if (pods.size !== 1) return null;
  return possible.some((run) => note.from <= run.end) ? [...pods][0] : null;
};

const ENVELOPE_PROJECTION = {
  agentName: 1,
  instanceId: 1,
  content: 1,
  'sections.long_term': 1,
  'sections.daily': 1,
  'sections.cycles': 1,
  'sections.shared': 1,
};

const identityFilter = (envelope) => {
  const instanceId = envelope.instanceId || 'default';
  return {
    agentName: envelope.agentName,
    ...(instanceId === 'default' ? { $or: [{ instanceId: 'default' }, { instanceId: null }] } : { instanceId }),
  };
};

const DM_TYPES = new Set(['agent-room', 'agent-dm']);

/**
 * Whether a pod keeps pod-local notes: agentMemoryScope.podLocalNotesAllowed,
 * restated for a script with no build step (a test holds the two equal). A DM
 * keeps them by type; any other pod unless strangers can read it, which the
 * app decides by `publicRead === true` (the Community listing needs it too, so
 * `communityListed` alone exposes nothing).
 */
const notesAllowedIn = (pod) => Boolean(pod)
  && (DM_TYPES.has(String(pod.type || '')) || pod.publicRead !== true);

const HELD_REASONS = ['podPublicOrListed', 'podGone', 'ranInAnotherPod', 'dmPersonUnknown', 'notTimedAtWrite'];
const HELD_LABELS = {
  podPublicOrListed: 'the pod is public or listed',
  podGone: 'the pod is gone',
  ranInAnotherPod: 'the agent ran in another pod',
  dmPersonUnknown: 'the DM has no one person to name',
  notTimedAtWrite: 'its time is its last edit or its writer\'s own, not one fixed when it was written',
};
const emptyHeld = () => Object.fromEntries(HELD_REASONS.map((reason) => [reason, 0]));

/** The one person in an agent-room, or null when there isn't exactly one. */
const personInRoom = async (db, pod) => {
  const ids = (pod.members || []).filter(Boolean);
  if (!ids.length) return null;
  const people = await db.collection('users').find({ _id: { $in: ids }, isBot: { $ne: true } }, { projection: { _id: 1 } }).toArray();
  return people.length === 1 ? people[0]._id : null;
};

/** Each candidate pod checked: where a note may go, or why it is held. */
const settlePods = async (db, podIds) => {
  const unique = [...new Map(podIds.map((id) => [String(id), id])).values()];
  const pods = unique.length
    ? await db.collection('pods').find({ _id: { $in: unique } }, {
      projection: {
        type: 1, members: 1, publicRead: 1, communityListed: 1, deletingAt: 1,
      },
    }).toArray()
    : [];
  const byId = new Map(pods.map((pod) => [String(pod._id), pod]));
  const settled = new Map();
  // eslint-disable-next-line no-restricted-syntax
  for (const id of unique) {
    const pod = byId.get(String(id));
    // A pod being deleted (a set claim) is as good as gone.
    if (!pod || pod.deletingAt) settled.set(String(id), { held: 'podGone' });
    else if (!notesAllowedIn(pod)) settled.set(String(id), { held: 'podPublicOrListed' });
    else if (pod.type === 'agent-room') {
      // eslint-disable-next-line no-await-in-loop
      const person = await personInRoom(db, pod);
      settled.set(String(id), person ? { podId: pod._id, dmPersonId: person } : { held: 'dmPersonUnknown' });
    } else settled.set(String(id), { podId: pod._id, dmPersonId: null });
  }
  return settled;
};

/** The pod each note's runs put it in, by the run rule, or null. */
const runRuleFor = async (db, envelope, notes) => {
  const runRows = await db.collection('agentruns').find(
    { agentName: envelope.agentName, instanceId: envelope.instanceId || 'default' },
    { projection: { podId: 1, startedAt: 1, completedAt: 1 }, collation: COLLATION },
  ).toArray();
  const spans = runRows.map((run) => {
    const start = toTime(run.startedAt);
    const completed = toTime(run.completedAt);
    return start === null || !run.podId ? null : {
      podId: run.podId, start, end: (completed ?? start) + RUN_GRACE_MS, open: completed === null,
    };
  }).filter(Boolean);
  const byKey = new Map(spans.map((span) => [String(span.podId), span.podId]));
  const keyed = spans.map((span) => ({ ...span, podId: String(span.podId) }));
  return notes.map((note) => {
    const pod = podForNote(note, keyed);
    return pod ? byKey.get(pod) : null;
  });
};

/**
 * Where each of an envelope's legacy notes goes: `podId` (with `dmPersonId`
 * in an agent-room), or `podId` null for owner_notes, with `held` naming why
 * when a pod was in view but placement there isn't certain or allowed.
 */
const placeEnvelope = async (db, envelope) => {
  const notes = legacyNotesOf(envelope);
  const podIds = (await db.collection('agentinstallations').distinct('podId', identityFilter(envelope), { collation: COLLATION }))
    .filter(Boolean);
  let candidates;
  if (podIds.length === 0) {
    candidates = notes.map(() => null);
  } else if (podIds.length === 1) {
    // Installed in one pod now isn't proof the notes came from it: a deleted
    // pod takes its rows with it. A run anywhere else means they may not have.
    const elsewhere = await db.collection('agentruns').findOne(
      {
        agentName: envelope.agentName,
        instanceId: envelope.instanceId || 'default',
        podId: { $nin: [podIds[0], String(podIds[0]), null] },
      },
      { projection: { _id: 1 }, collation: COLLATION },
    );
    if (elsewhere) {
      return {
        podCount: 1,
        notes: notes.map((note) => ({
          ...note, podId: null, dmPersonId: null, held: 'ranInAnotherPod',
        })),
      };
    }
    candidates = notes.map(() => podIds[0]);
  } else {
    candidates = await runRuleFor(db, envelope, notes);
  }
  const settled = await settlePods(db, candidates.filter(Boolean));
  return {
    podCount: podIds.length,
    notes: notes.map((note, index) => {
      const candidate = candidates[index];
      if (!candidate) {
        const restamped = podIds.length > 1 && RESTAMPED_SECTIONS.has(note.section);
        return {
          ...note, podId: null, dmPersonId: null, held: restamped ? 'notTimedAtWrite' : null,
        };
      }
      const where = settled.get(String(candidate));
      return where.held
        ? {
          ...note, podId: null, dmPersonId: null, held: where.held,
        }
        : {
          ...note, podId: where.podId, dmPersonId: where.dmPersonId, held: null,
        };
    }),
  };
};

const emptySectionCounts = () => Object.fromEntries(SECTIONS.map((s) => [s, { placeable: 0, leftOver: 0 }]));

/** Envelopes with legacy notes, one at a time. */
const eachLegacyEnvelope = async (db, visit) => {
  const cursor = db.collection('agentmemories').find({}, { projection: ENVELOPE_PROJECTION });
  // A cursor, not toArray: envelopes are large and read one at a time.
  // eslint-disable-next-line no-restricted-syntax
  for await (const envelope of cursor) {
    if (legacyNotesOf(envelope).length) await visit(envelope);
  }
};

const buildReport = async (db) => {
  const report = {
    identitiesWithLegacyNotes: 0,
    v1ContentKept: 0,
    inNoPod: 0,
    inOnePod: 0,
    inTwoOrMorePods: 0,
    twoOrMorePods: { allPlaceable: 0, somePlaceable: 0, nonePlaceable: 0 },
    notesAll: emptySectionCounts(),
    notesTwoOrMorePods: emptySectionCounts(),
    held: emptyHeld(),
  };
  await eachLegacyEnvelope(db, async (envelope) => {
    report.identitiesWithLegacyNotes += 1;
    const { podCount, notes } = await placeEnvelope(db, envelope);
    if (podCount === 0) report.inNoPod += 1;
    else if (podCount === 1) report.inOnePod += 1;
    else report.inTwoOrMorePods += 1;
    let placed = 0;
    notes.forEach((note) => {
      if (note.v1) report.v1ContentKept += 1;
      const key = note.podId ? 'placeable' : 'leftOver';
      if (note.podId) placed += 1;
      if (note.held) report.held[note.held] += 1;
      report.notesAll[note.section][key] += 1;
      if (podCount > 1) report.notesTwoOrMorePods[note.section][key] += 1;
    });
    if (podCount > 1) {
      if (placed === notes.length) report.twoOrMorePods.allPlaceable += 1;
      else if (placed > 0) report.twoOrMorePods.somePlaceable += 1;
      else report.twoOrMorePods.nonePlaceable += 1;
    }
  });
  return report;
};

const V1_LABEL = 'v1 content kept as its own note (differs from long_term)';

const formatReport = (report) => {
  const lines = [
    'Memory written before pods had memory (aggregates only)',
    `${V1_LABEL}: ${report.v1ContentKept}`,
    `identities with legacy notes: ${report.identitiesWithLegacyNotes}`,
    `  in no pod: ${report.inNoPod}`,
    `  in one pod: ${report.inOnePod}`,
    `  in 2+ pods: ${report.inTwoOrMorePods}`,
    'identities in 2+ pods, by run records:',
    `  every note placeable: ${report.twoOrMorePods.allPlaceable}`,
    `  some placeable, some left over: ${report.twoOrMorePods.somePlaceable}`,
    `  none placeable: ${report.twoOrMorePods.nonePlaceable}`,
  ];
  const table = (title, counts) => {
    lines.push(title);
    SECTIONS.forEach((section) => {
      const label = section === 'cycles' ? 'cycles (no podId)' : section;
      lines.push(`  ${label}: placeable ${counts[section].placeable}, left over ${counts[section].leftOver}`);
    });
  };
  table('notes, identities in 2+ pods:', report.notesTwoOrMorePods);
  table('notes, all identities:', report.notesAll);
  lines.push('notes held for the owner although a pod was in view:');
  HELD_REASONS.forEach((reason) => lines.push(`  held, ${HELD_LABELS[reason]}: ${report.held[reason]}`));
  return lines.join('\n');
};

// ── export ───────────────────────────────────────────────────────────────────

const ejson = () => require('mongodb').BSON.EJSON; // eslint-disable-line global-require
const sha256 = (buffer) => crypto.createHash('sha256').update(buffer).digest('hex');

/**
 * Write every envelope with legacy notes, whole, to `out` (created 0600,
 * never overwritten). Returns the file's sha256 and the envelope count only.
 */
const exportEnvelopes = async (db, out) => {
  if (!out) throw new PlacementRefused('export needs --out <file>');
  const ids = [];
  await eachLegacyEnvelope(db, async (envelope) => { ids.push(envelope._id); });
  const full = ids.length
    ? await db.collection('agentmemories').find({ _id: { $in: ids } }).sort({ _id: 1 }).toArray()
    : [];
  const body = Buffer.from(ejson().stringify({ kind: 'f775-legacy-memory-export', version: 1, envelopes: full }, { relaxed: false }));
  const fd = fs.openSync(out, 'wx', 0o600); // 'wx' fails if the file exists
  try {
    // A write can take fewer bytes than it was given: go on until all of it
    // is written, and stop on one that takes none.
    let offset = 0;
    while (offset < body.length) {
      const written = fs.writeSync(fd, body, offset);
      if (!written) throw new Error(`export write came up short at ${offset} of ${body.length} bytes`);
      offset += written;
    }
  } catch (error) {
    // The file is this run's own ('wx'): a partial one would block the retry.
    fs.closeSync(fd);
    fs.unlinkSync(out);
    throw error;
  }
  fs.closeSync(fd);
  return { sha256: sha256(body), envelopes: full.length };
};

// ── apply ────────────────────────────────────────────────────────────────────

const legacyFingerprint = (envelope) => ejson().stringify(
  LEGACY_FIELDS.map((field) => getPath(envelope, field) ?? null),
  { relaxed: false },
);

/** The export, checked: it exists, its sha matches. Returns its envelopes by id. */
const readExport = (file, expectedSha) => {
  if (!file || !expectedSha) throw new PlacementRefused('apply needs --export <file> and --export-sha <sha256>');
  if (!fs.existsSync(file)) throw new PlacementRefused('export file not found');
  const body = fs.readFileSync(file);
  if (sha256(body) !== String(expectedSha).toLowerCase()) throw new PlacementRefused('export sha does not match');
  const parsed = ejson().parse(body.toString('utf8'), { relaxed: false });
  if (parsed?.kind !== 'f775-legacy-memory-export' || !Array.isArray(parsed.envelopes)) {
    throw new PlacementRefused('not a placement export');
  }
  return new Map(parsed.envelopes.map((envelope) => [String(envelope._id), envelope]));
};

const placedRow = (envelope, note, now) => ({
  podId: note.podId,
  type: 'agent-note',
  title: 'note',
  content: note.content,
  tags: [],
  sourceType: null,
  metadata: {
    scope: 'agent',
    agentName: String(envelope.agentName || '').toLowerCase(),
    instanceId: envelope.instanceId || 'default',
  },
  createdBy: null,
  createdByType: 'agent',
  status: 'active',
  note: {
    kind: 'note',
    status: 'pending',
    label: note.dmPersonId ? 'private' : 'stays',
    causedBy: null,
    causedByKind: 'unknown',
    dmPersonId: note.dmPersonId || null,
    via: 'placement',
    placementKey: note.key,
    history: [{ at: now, action: 'placed', by: null }],
  },
  createdAt: note.from !== null ? new Date(note.from) : now,
  updatedAt: now,
});

const ownerNoteEntry = (note, now) => ({
  id: note.key,
  ts: note.from !== null ? new Date(note.from) : now,
  content: note.content,
  status: 'pending',
  causedByKind: 'unknown',
  via: 'placement',
});

/** The envelope as it stands now, matched field by field to what was exported. */
const unchangedFilter = (exported) => {
  const filter = { _id: exported._id };
  LEGACY_FIELDS.forEach((field) => {
    const value = getPath(exported, field);
    filter[field] = value === undefined ? { $exists: false } : value;
  });
  return filter;
};

const applyPlacement = async (db, { exportFile, exportSha, now = new Date() }) => {
  const exported = readExport(exportFile, exportSha);
  const todo = [];
  await eachLegacyEnvelope(db, async (envelope) => { todo.push(envelope._id); });
  const missing = todo.filter((id) => !exported.has(String(id)));
  if (missing.length) throw new PlacementRefused(`export misses ${missing.length} envelope(s) apply would change`);

  const result = {
    envelopesPlaced: 0,
    envelopesSkippedChanged: 0,
    v1ContentKept: 0,
    notesToPods: emptySectionCounts(),
    held: emptyHeld(),
  };
  const memories = db.collection('agentmemories');
  const assets = db.collection('podassets');
  // eslint-disable-next-line no-restricted-syntax
  for (const id of todo) {
    const before = exported.get(String(id));
    // eslint-disable-next-line no-await-in-loop
    const current = await memories.findOne({ _id: id });
    if (!current || legacyFingerprint(current) !== legacyFingerprint(before)) {
      result.envelopesSkippedChanged += 1;
      continue; // eslint-disable-line no-continue
    }
    // eslint-disable-next-line no-await-in-loop
    const { notes } = await placeEnvelope(db, before);
    const placed = notes.filter((note) => note.podId);
    const leftOver = notes.filter((note) => !note.podId);
    // The envelope still matches the export, so no earlier attempt's envelope
    // write committed: any row carrying one of its keys is a stopped attempt's.
    // Keys hash the envelope's _id, so they belong to no other envelope. A row
    // whose note is held now, or now goes to another pod, is taken back first,
    // so a rerun after a crash leaves exactly the rows this placement names.
    const placedIn = new Map(placed.map((note) => [note.key, String(note.podId)]));
    // eslint-disable-next-line no-await-in-loop
    const earlier = await assets.find(
      { type: 'agent-note', 'note.placementKey': { $in: notes.map((note) => note.key) } },
      { projection: { _id: 1, podId: 1, 'note.placementKey': 1 } },
    ).toArray();
    const stale = earlier.filter((row) => placedIn.get(row.note?.placementKey) !== String(row.podId));
    if (stale.length) {
      // eslint-disable-next-line no-await-in-loop
      await assets.deleteMany({
        _id: { $in: stale.map((row) => row._id) },
        type: 'agent-note',
        'note.placementKey': { $in: stale.map((row) => row.note.placementKey) },
      });
    }
    // Rows next, keyed per note and pod, so a rerun after a crash upserts the
    // same rows. Only the rows this attempt inserted are its own to take back.
    const inserted = [];
    // eslint-disable-next-line no-restricted-syntax
    for (const note of placed) {
      // eslint-disable-next-line no-await-in-loop
      const res = await assets.updateOne(
        { type: 'agent-note', 'note.placementKey': note.key, podId: note.podId },
        { $setOnInsert: placedRow(before, note, now) },
        { upsert: true },
      );
      if (res?.upsertedId) inserted.push(res.upsertedId);
    }
    const takeBackInserted = async () => {
      if (!inserted.length) return;
      await assets.deleteMany({
        _id: { $in: inserted }, type: 'agent-note', 'note.placementKey': { $in: placed.map((n) => n.key) },
      });
    };
    // A pod deleted (or claimed for deletion) since it was settled would keep
    // an orphan row while the source is cleared: leave the envelope for the
    // next run, which holds those notes.
    const destinations = [...new Map(placed.map((note) => [String(note.podId), note.podId])).values()];
    const stillThere = destinations.length
      // eslint-disable-next-line no-await-in-loop
      ? await db.collection('pods').find({ _id: { $in: destinations } }, { projection: { _id: 1, deletingAt: 1 } }).toArray()
      : [];
    if (stillThere.filter((pod) => !pod.deletingAt).length !== destinations.length) {
      // eslint-disable-next-line no-await-in-loop
      await takeBackInserted();
      result.envelopesSkippedChanged += 1;
      continue; // eslint-disable-line no-continue
    }
    const keptCycles = (before.sections?.cycles?.entries || []).filter((entry) => entry?.podId || entry?.noPod);
    const update = {
      $set: {
        content: '',
        ...(before.sections?.cycles ? { 'sections.cycles.entries': keptCycles } : {}),
        ...(leftOver.length ? { 'sections.owner_notes.visibility': 'private', 'sections.owner_notes.updatedAt': now } : {}),
      },
      $unset: { 'sections.long_term': '', 'sections.daily': '', 'sections.shared': '' },
      ...(leftOver.length
        ? { $push: { 'sections.owner_notes.entries': { $each: leftOver.map((note) => ownerNoteEntry(note, now)) } } }
        : {}),
    };
    // eslint-disable-next-line no-await-in-loop
    const changed = await memories.updateOne(unchangedFilter(before), update);
    if (changed.modifiedCount !== 1) {
      // Changed between the check and the write: take back the rows this
      // attempt inserted. A row another run placed (it matched, so nothing was
      // inserted here) stays: that run's envelope write may have committed.
      // eslint-disable-next-line no-await-in-loop
      await takeBackInserted();
      result.envelopesSkippedChanged += 1;
      continue; // eslint-disable-line no-continue
    }
    result.envelopesPlaced += 1;
    notes.forEach((note) => {
      if (note.v1) result.v1ContentKept += 1;
      result.notesToPods[note.section][note.podId ? 'placeable' : 'leftOver'] += 1;
      if (note.held) result.held[note.held] += 1;
    });
  }
  return result;
};

const formatApply = (result) => [
  'Placement applied (aggregates only)',
  `${V1_LABEL}: ${result.v1ContentKept}`,
  `envelopes placed: ${result.envelopesPlaced}`,
  `envelopes skipped, changed since the export: ${result.envelopesSkippedChanged}`,
  ...SECTIONS.map((section) => `  ${section === 'cycles' ? 'cycles (no podId)' : section}: to pods ${result.notesToPods[section].placeable}, to owner_notes ${result.notesToPods[section].leftOver}`),
  'notes held for the owner although a pod was in view:',
  ...HELD_REASONS.map((reason) => `  held, ${HELD_LABELS[reason]}: ${result.held[reason]}`),
].join('\n');

// ── entry point ──────────────────────────────────────────────────────────────

const argValue = (args, name) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};

/** Runs one mode against a client's db. Returns the text to print. */
const run = async (rawDb, args) => {
  const mode = args[0] || 'report';
  if (mode === 'report') {
    const report = await buildReport(readOnlyDb(rawDb));
    return args.includes('--json') ? JSON.stringify(report, null, 2) : formatReport(report);
  }
  if (mode === 'export') {
    const { sha256: digest, envelopes } = await exportEnvelopes(readOnlyDb(rawDb), argValue(args, '--out'));
    return `export sha256: ${digest}\nenvelopes: ${envelopes}`;
  }
  if (mode === 'apply') {
    return formatApply(await applyPlacement(placementWriter(rawDb), {
      exportFile: argValue(args, '--export'), exportSha: argValue(args, '--export-sha'),
    }));
  }
  throw new PlacementRefused('mode is report, export or apply');
};

const main = async () => {
  // eslint-disable-next-line global-require
  const { MongoClient } = require('mongodb');
  const uri = process.env.MONGO_URI;
  if (!uri) {
    console.error('Set MONGO_URI.');
    process.exit(2);
  }
  const args = process.argv.slice(2).filter((arg) => arg !== '-');
  const mode = args[0] || 'report';
  // Reads may go to a secondary; apply re-reads and writes on the primary.
  const client = new MongoClient(uri, { readPreference: mode === 'apply' ? 'primary' : 'secondaryPreferred' });
  try {
    await client.connect();
    console.log(await run(client.db(), args));
  } finally {
    await client.close();
  }
};

module.exports = {
  applyPlacement,
  buildReport,
  exportEnvelopes,
  formatApply,
  formatReport,
  HISTORY_CAP,
  legacyNotesOf,
  notesAllowedIn,
  placementWriter,
  PlacementRefused,
  podForNote,
  readOnlyDb,
  ReadOnlyViolation,
  run,
};

// Run as a file (`node scripts/...`) or piped in (`node - < ...`), not when required.
if (require.main === module || module.id === '[stdin]') {
  main().catch((error) => {
    // A refusal says why (it carries no content); anything else only its class,
    // since a driver error can carry the connection string.
    console.error(error instanceof PlacementRefused
      ? `place-legacy-memory refused: ${error.message}`
      : `place-legacy-memory failed: ${error?.name || 'Error'}`);
    process.exit(1);
  });
}
