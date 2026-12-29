/**
 * Notes a refused sign-in or file link against the account, with the hour and
 * a count: never the address, the browser, the email or anything typed.
 *
 * The caller doesn't wait, and a failure is only logged. So the answer and its
 * timing are the same whether or not an email has an account.
 */
import File from '../models/File';
import { addRefusals } from '../repositories/refusedAccessRepository';

const HOUR_MS = 60 * 60 * 1000;
const thisHour = (): Date => new Date(Math.floor(Date.now() / HOUR_MS) * HOUR_MS);

const quietly = async (what: string, write: () => Promise<void>): Promise<void> => {
  try {
    await write();
  } catch (error) {
    console.warn('[refused-access] %s not noted:', what, (error as Error)?.name || 'Error');
  }
};

/** `accountId` is null when no account has that email: then it is only counted. */
export const noteRefusedSignIn = (accountId: unknown): Promise<void> => quietly('sign-in', () => (
  addRefusals(accountId ? String(accountId) : '', 'sign_in', new Map([['', 1]]), thisHour())));

/** The files are kept by id. A name with no file behind it could be anything, so it is only counted. */
export const noteRefusedFileLinks = (accountId: unknown, fileNames: string[]): Promise<void> => quietly('file link', async () => {
  if (!accountId || !fileNames.length) return;
  const hour = thisHour();
  const files = await File.find({ fileName: { $in: fileNames } }).select('_id').lean();
  const counts = new Map(files.map((file) => [String(file._id), 1]));
  const unknown = fileNames.length - files.length;
  if (unknown > 0) counts.set('', unknown);
  await addRefusals(String(accountId), 'file_link', counts, hour);
});
