/**
 * Older notes about a finished direct chat between two agents hold the last
 * message of that chat. New ones say only who it was with. This counts the
 * older notes and, with --apply, replaces that text with the new wording. The
 * notes themselves stay: who, when and which pod.
 *
 * Counts only, by default:
 *   ts-node scripts/clear-dm-note-text.ts
 * Replace the text:
 *   ts-node scripts/clear-dm-note-text.ts --apply
 */
/* eslint-disable no-console */
import mongoose from 'mongoose';
import AgentMemory from '../models/AgentMemory';

const APPLY = process.argv.includes('--apply');
const ENTRIES = 'sections.system_exchanges.entries';
const KIND = 'agent-dm-conclusion';
// What dmConclusionTakeaway writes, and noteWithoutText below.
const WITHOUT_TEXT = /^Direct chat with (another agent|@[\w.@/-]+)(, (another agent|@[\w.@/-]+))* ended$/;

type Entry = { kind?: string; ts?: Date; surfacePodId?: string; peers?: string[]; takeaway?: string };

// A note keeps only its peers' instance names, and 'default' names nobody.
const noteWithoutText = (peers: string[] = []): string => {
  const names = peers.map((peer) => (/^[\w.-]+$/.test(peer) && peer !== 'default' ? `@${peer}` : 'another agent'));
  return `Direct chat with ${names.join(', ') || 'another agent'} ended`;
};

export const clearDmNoteText = async ({ apply = false }: { apply?: boolean } = {}): Promise<{
  agents: number; notes: number; oldest: string | null; cleared: number;
}> => {
  const { collection } = AgentMemory;
  const result = { agents: 0, notes: 0, oldest: null as string | null, cleared: 0 };
  const memories = collection.find({ [`${ENTRIES}.kind`]: KIND }, { projection: { [ENTRIES]: 1 } });
  // eslint-disable-next-line no-restricted-syntax
  for await (const memory of memories) {
    const entries = (memory.sections?.system_exchanges?.entries || []) as Entry[];
    const old = entries.filter(({ kind, takeaway }) => kind === KIND && takeaway && !WITHOUT_TEXT.test(takeaway));
    if (old.length) result.agents += 1;
    result.notes += old.length;
    // eslint-disable-next-line no-restricted-syntax
    for (const { ts, surfacePodId, peers, takeaway } of old) {
      const when = ts ? new Date(ts).toISOString() : null;
      if (when && (!result.oldest || when < result.oldest)) result.oldest = when;
      if (apply) {
        // Matched by the note itself, not its place in the list: a new note may
        // arrive between the read and this write.
        // eslint-disable-next-line no-await-in-loop
        const written = await collection.updateOne(
          { _id: memory._id },
          { $set: { [`${ENTRIES}.$[note].takeaway`]: noteWithoutText(peers) } },
          { arrayFilters: [{ 'note.kind': KIND, 'note.ts': ts, 'note.surfacePodId': surfacePodId, 'note.takeaway': takeaway }] },
        );
        result.cleared += written.modifiedCount;
      }
    }
  }
  return result;
};

export const main = async (): Promise<void> => {
  if (!process.env.MONGO_URI) throw new Error('MONGO_URI is required');
  await mongoose.connect(process.env.MONGO_URI);
  try {
    console.log(JSON.stringify({ ...await clearDmNoteText({ apply: APPLY }), apply: APPLY }));
    if (!APPLY) console.log('COUNT ONLY: no note changed.');
  } finally {
    await mongoose.disconnect();
  }
};

if (require.main === module) {
  main().catch((error) => {
    console.error('direct chat notes failed:', error);
    process.exit(1);
  });
}
