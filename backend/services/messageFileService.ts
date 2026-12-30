/**
 * A message deleted by hand takes its files with it: the ones its author uploaded
 * to that pod with it and that nothing else uses. The clean-up of old messages never
 * comes here, so it leaves files alone.
 *
 * Whether something else uses a file is looked up for the confirmation, and again
 * once the message is gone. A file it can't answer for stays.
 *
 * Two dates on the file make this survive a failure. `leavingSince` is set before
 * the message goes, so a restart in between is finished by the sweep. `removedAt`
 * hides the file everywhere (models/File) before the last look and before its bytes
 * go: whatever starts to use it before then is found, and a file whose bytes are
 * still there is not in the pod's list or readable by link.
 */
import type { Schema, Types } from 'mongoose';
import { escapeRegExp } from '../utils/escape';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const File = require('../models/File');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { getObjectStore } = require('./objectStore');

/** Why a file stays: something else uses it, that couldn't be told, or it was uploaded long before the message. */
type Stays = 'used' | 'unknown' | 'earlier';
export type FileOutcome = 'deleted' | 'retrying' | Stays;
interface OwnFile { _id: Types.ObjectId; fileName: string; originalName: string; leavingSince?: Date }
interface FileMessage {
  id: unknown; pod_id: unknown; user_id: unknown; created_at?: unknown; content?: unknown; payload?: unknown;
}

/** How long the sweep leaves a delete to finish by itself. */
const SETTLE_MS = 2 * 60 * 1000;
/**
 * A file still in use after this long stays. Before that, its message may be the use, and
 * the delete only slow. If the delete failed and the message expires meanwhile, the file
 * goes, as the person had asked.
 */
const GIVE_UP_MS = 12 * 60 * 60 * 1000;
const SWEEP_LIMIT = 200;
/**
 * How long an upload can wait in an unsent message and still count as uploaded with it.
 * Nothing links the two, and an older file may have come with a message that is gone by now.
 */
const WITH_MESSAGE_MS = 24 * 60 * 60 * 1000;
const OBJECT_ID = /^[0-9a-f]{24}$/i;
const FILE_REFS = [/\[\[upload:([A-Za-z0-9._-]{1,128})(?=[|\]])/g, /\/api\/uploads\/([A-Za-z0-9._-]{1,128})/g];

/** The files this message shows that the person deleting it uploaded to its pod, and whether each came with it. */
const ownFiles = async (message: FileMessage, deletedBy: string): Promise<Array<OwnFile & { came: boolean }>> => {
  if (String(message.user_id) !== deletedBy) return [];
  if (!OBJECT_ID.test(deletedBy) || !OBJECT_ID.test(String(message.pod_id))) return [];
  const text = `${message.content || ''} ${JSON.stringify(message.payload || '')}`;
  const names = FILE_REFS.flatMap((ref) => Array.from(text.matchAll(ref), (match) => match[1]));
  if (!names.length) return [];
  const files: Array<OwnFile & { createdAt: Date }> = await File.find(
    { fileName: { $in: [...new Set(names)] }, uploadedBy: deletedBy, podId: message.pod_id },
  ).select('_id fileName originalName createdAt').sort({ _id: 1 }).lean();
  const since = new Date(message.created_at as string | Date).getTime() - WITH_MESSAGE_MS;
  // With either date missing the comparison is false, and the file stays.
  return files.map(({ createdAt, ...file }) => ({ ...file, came: new Date(createdAt).getTime() >= since }));
};

// Every text field of a model, lists and nested parts included, so a field added
// later is searched too. An untyped field can't be named in a query, so what is in one doesn't count.
const textPaths = (schema: Schema, prefix = ''): string[] => {
  const paths: string[] = [];
  schema.eachPath((path, type) => {
    const { schema: nested, embeddedSchemaType: item, instance } = type as unknown as {
      schema?: Schema; embeddedSchemaType?: { instance?: string }; instance?: string;
    };
    if (nested) paths.push(...textPaths(nested, `${prefix}${path}.`));
    else if (instance === 'String' || item?.instance === 'String') paths.push(prefix + path);
  });
  // `$*` stands for a map's keys, which a query can't name.
  return paths.filter((path) => !path.includes('$*'));
};

/* eslint-disable global-require, @typescript-eslint/no-require-imports */
const searched = () => [
  require('../models/Post'),
  require('../models/Task'),
  require('../models/PodAsset'),
  require('../models/DecisionRequest'),
  require('../models/Announcement'),
  require('../models/ExternalLink'),
  require('../models/Pod'),
  require('../models/App'),
  require('../models/Installable'),
  require('../models/AgentTemplate'),
  require('../models/AgentRegistry').AgentRegistry,
];

interface Except { messageId: string; approvalIds: string[] }

const usedInMessages = async (name: string, except: Except | null): Promise<boolean> => {
  const isOther = (id: unknown, payload: { approvalId?: unknown } | null | undefined): boolean => (
    String(id) !== except?.messageId && !except?.approvalIds.includes(String(payload?.approvalId))
  );
  if (process.env.PG_HOST) {
    const { pool } = require('../config/db-pg');
    // An underscore in the name matches any character here, which can only keep a file.
    const { rows } = await pool.query(
      'SELECT id, payload FROM messages WHERE content LIKE $1 OR payload::text LIKE $1', [`%${name}%`],
    );
    // Its cards show the start of a plan or a result, so the whole of it is looked at here.
    const handBacks = await pool.query('SELECT 1 FROM hand_backs h WHERE h::text LIKE $1 LIMIT 1', [`%${name}%`]);
    return handBacks.rows.length > 0
      || rows.some((row: { id: unknown; payload?: { approvalId?: unknown } }) => isOther(row.id, row.payload));
  }
  const MongoMessage = require('../models/Message');
  const rows = await MongoMessage.find({ $or: [{ content: new RegExp(escapeRegExp(name)) }, { payload: { $ne: null } }] })
    .select('content payload').lean();
  return rows.some((row: { _id: unknown; content?: unknown; payload?: { approvalId?: unknown } }) => (
    isOther(row._id, row.payload) && `${row.content || ''} ${JSON.stringify(row.payload || '')}`.includes(name)
  ));
};

const usedElsewhere = async (name: string, except: Except | null = null): Promise<boolean> => {
  if (await usedInMessages(name, except)) return true;
  const match = new RegExp(escapeRegExp(name));
  if (await require('../models/User').exists({ profilePicture: match })) return true;
  for (const model of searched()) {
    // eslint-disable-next-line no-await-in-loop
    if (await model.exists({ $or: textPaths(model.schema).map((path) => ({ [path]: match })) })) return true;
  }
  return false;
};
/* eslint-enable global-require, @typescript-eslint/no-require-imports */

/** What keeps this file, or null when nothing does. */
const useOf = async (file: OwnFile, except: Except | null = null): Promise<'used' | 'unknown' | null> => {
  try {
    return await usedElsewhere(file.fileName, except) ? 'used' : null;
  } catch (error) {
    console.warn('[message-files] could not check where a file is used:', (error as Error).message);
    return 'unknown';
  }
};

/**
 * What deleting this message would do to each of its files, for the confirmation:
 * `stays` is null for one that goes. The message itself doesn't count as a use, nor
 * do the cards of requests it made, which lose its words with it.
 */
export const previewFiles = async (
  message: FileMessage & { pgId?: unknown }, deletedBy: string,
): Promise<Array<{ name: string; stays: Stays | null }>> => {
  const files = await ownFiles(message, deletedBy);
  if (!files.length) return [];
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const ApprovalAction = require('../models/ApprovalAction');
  const requests = await ApprovalAction.find({
    podId: message.pod_id,
    actionType: 'run_request',
    'heldEvent.payload.messageId': { $in: [String(message.id), String(message.pgId)] },
  }).select('_id').lean() as Array<{ _id: unknown }>;
  const except = { messageId: String(message.pgId || message.id), approvalIds: requests.map((row) => String(row._id)) };
  const answers: Array<{ name: string; stays: Stays | null }> = [];
  for (const file of files) {
    // One at a time: each is a search of everything a file can be used in.
    // eslint-disable-next-line no-await-in-loop
    answers.push({ name: file.originalName, stays: file.came ? await useOf(file, except) : 'earlier' });
  }
  return answers;
};

/** Before the message goes: marks the files that came with it, so one left behind by a failure is finished later. */
export const markLeaving = async (message: FileMessage, deletedBy: string): Promise<Array<OwnFile & { came: boolean }>> => {
  const files = await ownFiles(message, deletedBy);
  const leaving = files.filter((file) => file.came).map((file) => file._id);
  const leavingSince = new Date();
  if (leaving.length) await File.updateMany({ _id: { $in: leaving } }, { $set: { leavingSince } });
  return files.map((file) => ({ ...file, leavingSince }));
};

const unhide = (file: OwnFile): Promise<unknown> => File.updateOne({ _id: file._id }, { $unset: { removedAt: '' } });

/** The delete that marked it is over, and it stays. The mark of another delete since then does too. */
const keep = async (file: OwnFile): Promise<void> => {
  await unhide(file);
  await File.updateOne({ _id: file._id, leavingSince: file.leavingSince }, { $unset: { leavingSince: '' } });
};

/** What the sweep does instead: it can't tell a delete that stopped from one that is only slow. */
const keepForNow = async (file: OwnFile, stays: Stays): Promise<void> => {
  const over = stays === 'used' && Number(file.leavingSince) < Date.now() - GIVE_UP_MS;
  await (over ? keep(file) : unhide(file));
};

// Bytes first: the row is what a later attempt finds them by.
const removeFile = async (file: OwnFile): Promise<void> => {
  await getObjectStore().delete(file.fileName);
  await File.deleteOne({ _id: file._id });
};

const settle = async (file: OwnFile, spare: typeof keepForNow): Promise<FileOutcome> => {
  try {
    // The first look spares a file that is in use from being hidden at all.
    let stays = await useOf(file);
    if (!stays) {
      // Marked again: another delete of the same file may have replaced the mark and taken it off.
      await File.updateOne({ _id: file._id }, { $set: { removedAt: new Date(), leavingSince: file.leavingSince } });
      stays = await useOf(file);
    }
    if (stays) {
      await spare(file, stays);
      return stays;
    }
    await removeFile(file);
    return 'deleted';
  } catch (error) {
    // Still marked, so the sweep tries again.
    console.warn('[message-files] a deleted message\'s file is left for a retry:', (error as Error).message);
    return 'retrying';
  }
};

/** Once the message is gone: of several messages with one file, the last to go takes it. */
export const settleFiles = async (
  files: Array<OwnFile & { came?: boolean }>, spare: typeof keepForNow = keep,
): Promise<Array<{ name: string; outcome: FileOutcome }>> => {
  const settled = [];
  for (const file of files) {
    // eslint-disable-next-line no-await-in-loop
    settled.push({ name: file.originalName, outcome: file.came === false ? 'earlier' as const : await settle(file, spare) });
  }
  return settled;
};

/** Every minute: finishes files whose delete was interrupted or whose bytes couldn't be removed. */
export const sweepLeavingFiles = async (): Promise<void> => {
  const due = { leavingSince: { $lt: new Date(Date.now() - SETTLE_MS) } };
  const hidden: OwnFile[] = await File.find({ ...due, removedAt: { $ne: null } })
    .select('_id fileName originalName leavingSince').limit(SWEEP_LIMIT).lean();
  for (const file of hidden) {
    try {
      // Hidden, but maybe never looked up again: the server can have stopped in between.
      // eslint-disable-next-line no-await-in-loop
      const stays = await useOf(file);
      // eslint-disable-next-line no-await-in-loop
      if (stays !== 'unknown') await (stays ? keepForNow(file, stays) : removeFile(file));
    } catch (error) {
      console.warn('[message-files] a removed file still has its bytes:', (error as Error).message);
    }
  }
  await settleFiles(await File.find(due).select('_id fileName originalName leavingSince').limit(SWEEP_LIMIT).lean(), keepForNow);
};

export default { previewFiles, markLeaving, settleFiles, sweepLeavingFiles };
// CJS compat: let require() return the default export directly
// eslint-disable-next-line @typescript-eslint/no-require-imports
module.exports = exports["default"]; Object.assign(module.exports, exports);
