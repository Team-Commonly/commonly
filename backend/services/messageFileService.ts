/**
 * A message deleted by hand takes its files with it: the ones its author uploaded
 * to that pod and that nothing else uses. The clean-up of old messages never comes
 * here, so it leaves files alone.
 *
 * Whether something else uses a file is asked twice: for the confirmation, and
 * again once the message is gone. A file it can't answer for stays.
 *
 * Two dates on the file make this survive a failure. `leavingSince` is set before
 * the message goes, so a restart in between is finished by the sweep. `removedAt`
 * is set before the stored bytes go, and hides the file everywhere (models/File),
 * so one whose bytes are still there is not in the pod's list or readable by link.
 */
import type { Schema, Types } from 'mongoose';
import { escapeRegExp } from '../utils/escape';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const File = require('../models/File');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { getObjectStore } = require('./objectStore');

export type FileOutcome = 'deleted' | 'used' | 'unknown' | 'retrying';
interface OwnFile { _id: Types.ObjectId; fileName: string; originalName: string }
interface FileMessage { id: unknown; pod_id: unknown; user_id: unknown; content?: unknown; payload?: unknown }

/** Longer than any delete request takes, so the sweep never works on a file one is still settling. */
const SETTLE_MS = 2 * 60 * 1000;
const SWEEP_LIMIT = 200;
const OBJECT_ID = /^[0-9a-f]{24}$/i;
const FILE_REFS = [/\[\[upload:([A-Za-z0-9._-]{1,128})(?=[|\]])/g, /\/api\/uploads\/([A-Za-z0-9._-]{1,128})/g];

/** The files this message shows that the person deleting it uploaded to its pod. */
const ownFiles = async (message: FileMessage, deletedBy: string): Promise<OwnFile[]> => {
  if (String(message.user_id) !== deletedBy) return [];
  if (!OBJECT_ID.test(deletedBy) || !OBJECT_ID.test(String(message.pod_id))) return [];
  const text = `${message.content || ''} ${JSON.stringify(message.payload || '')}`;
  const names = FILE_REFS.flatMap((ref) => Array.from(text.matchAll(ref), (match) => match[1]));
  if (!names.length) return [];
  return File.find({ fileName: { $in: [...new Set(names)] }, uploadedBy: deletedBy, podId: message.pod_id })
    .select('_id fileName originalName').sort({ _id: 1 }).lean();
};

// Every text field of a model, lists and nested parts included, so a field added
// later is searched too. Untyped fields are not: none of these keeps a file name in one.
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
    return rows.some((row: { id: unknown; payload?: { approvalId?: unknown } }) => isOther(row.id, row.payload));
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

/**
 * What deleting this message would do to each of its files, for the confirmation:
 * `stays` is null for one that goes. The message itself doesn't count as a use, nor
 * do the cards of requests it made, which lose its words with it.
 */
export const previewFiles = async (
  message: FileMessage & { pgId?: unknown }, deletedBy: string,
): Promise<Array<{ name: string; stays: 'used' | 'unknown' | null }>> => {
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
  return Promise.all(files.map(async (file) => {
    const stays = await usedElsewhere(file.fileName, except).then((used) => (used ? 'used' as const : null), (error) => {
      console.warn('[message-files] could not check where a file is used:', (error as Error).message);
      return 'unknown' as const;
    });
    return { name: file.originalName, stays };
  }));
};

/** Before the message goes: marks its files, so one left behind by a failure is finished later. */
export const markLeaving = async (message: FileMessage, deletedBy: string): Promise<OwnFile[]> => {
  const files = await ownFiles(message, deletedBy);
  if (files.length) {
    await File.updateMany({ _id: { $in: files.map((file) => file._id) } }, { $set: { leavingSince: new Date() } });
  }
  return files;
};

// Bytes first: the row is what a later attempt finds them by.
const removeFile = async (file: OwnFile): Promise<void> => {
  await getObjectStore().delete(file.fileName);
  await File.deleteOne({ _id: file._id });
};

const settle = async (file: OwnFile): Promise<FileOutcome> => {
  let outcome: FileOutcome = 'retrying';
  try {
    const used = await usedElsewhere(file.fileName).catch((error) => {
      console.warn('[message-files] could not check where a file is used:', (error as Error).message);
      return null;
    });
    if (used !== false) {
      await File.updateOne({ _id: file._id }, { $unset: { leavingSince: '' } });
      return used ? 'used' : 'unknown';
    }
    await File.updateOne({ _id: file._id }, { $set: { removedAt: new Date() } });
    await removeFile(file);
    outcome = 'deleted';
  } catch (error) {
    // Still marked, so the sweep tries again.
    console.warn('[message-files] a deleted message\'s file is left for a retry:', (error as Error).message);
  }
  return outcome;
};

/** Once the message is gone: of several messages with one file, the last to go takes it. */
export const settleFiles = async (files: OwnFile[]): Promise<Array<{ name: string; outcome: FileOutcome }>> => {
  const settled = [];
  for (const file of files) {
    // eslint-disable-next-line no-await-in-loop
    settled.push({ name: file.originalName, outcome: await settle(file) });
  }
  return settled;
};

/** Every minute: finishes files whose delete was interrupted or whose bytes couldn't be removed. */
export const sweepLeavingFiles = async (): Promise<void> => {
  const due = { leavingSince: { $lt: new Date(Date.now() - SETTLE_MS) } };
  const hidden: OwnFile[] = await File.find({ ...due, removedAt: { $ne: null } })
    .select('_id fileName originalName').limit(SWEEP_LIMIT).lean();
  for (const file of hidden) {
    // eslint-disable-next-line no-await-in-loop
    await removeFile(file).catch((error) => {
      console.warn('[message-files] a removed file still has its bytes:', (error as Error).message);
    });
  }
  await settleFiles(await File.find(due).select('_id fileName originalName').limit(SWEEP_LIMIT).lean());
};

export default { previewFiles, markLeaving, settleFiles, sweepLeavingFiles };
// CJS compat: let require() return the default export directly
// eslint-disable-next-line @typescript-eslint/no-require-imports
module.exports = exports["default"]; Object.assign(module.exports, exports);
