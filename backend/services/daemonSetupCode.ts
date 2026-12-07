import { randomBytes } from 'crypto';
import {
  appendReport, findRecentCode, reportsForOwner, reuseOrInsertCode, SetupReport, sweepBefore,
} from '../repositories/daemonSetupCodeRepository';

export type IDaemonSetupReport = SetupReport;
// A code takes reports for a week; a mint sweeps codes and reports past it.
export const SETUP_CODE_TTL_SECONDS = 7 * 24 * 60 * 60;

// F693: how far `daemon setup --code` got, told to the page that minted the
// code. The CLI sends these with no sign-in (POST /api/machines/setup-report),
// so only fixed values are kept; the page words each one itself.
//
// Stages, in the order setup runs them. `installing` is the daemon service
// install; an update of a registered computer goes started → installing → done.
export const SETUP_STAGES: ReadonlySet<string> = new Set([
  'started', 'signing-in', 'registering', 'installing', 'done', 'stopped',
]);
// Why setup stopped, sent only with `stopped`. Anything else is kept as `unknown`.
export const SETUP_STOP_REASONS: ReadonlySet<string> = new Set([
  'node-too-old', 'foreign-daemon', 'cli-install-failed', 'login-failed',
  'register-failed', 'daemon-install-failed', 'unknown',
]);
const SETUP_PLATFORMS: ReadonlySet<string> = new Set(['darwin', 'linux', 'win32']);

export const SETUP_CODE_PATTERN = /^[A-Za-z0-9_-]{16}$/;
const REUSE_MS = 24 * 60 * 60 * 1000;
const KEEP_REPORTS = 20;

const newCode = (): string => randomBytes(12).toString('base64url');

// One code per person for a day: the line a person copied this morning keeps
// working this afternoon, and a reload doesn't change it under them. A new
// code is the moment to drop what is past the week. The first read takes no
// lock; a mint repeats it under the person's lock, so two at once agree.
export async function currentSetupCode(userId: string): Promise<string> {
  const now = Date.now();
  const since = new Date(now - REUSE_MS);
  const recent = await findRecentCode(String(userId), since);
  if (recent) return recent;
  await sweepBefore(new Date(now - SETUP_CODE_TTL_SECONDS * 1000));
  return reuseOrInsertCode(String(userId), since, newCode());
}

// The fields a report may carry, checked one by one. Strings only: String()
// on a crafted object throws, and an operator object must never reach a query.
export function normalizeSetupReport(body: Record<string, unknown> | undefined): (
  { code: string; report: IDaemonSetupReport } | null
) {
  const code = typeof body?.code === 'string' ? body.code : '';
  const stage = typeof body?.stage === 'string' ? body.stage : '';
  if (!SETUP_CODE_PATTERN.test(code) || !SETUP_STAGES.has(stage)) return null;
  const report: IDaemonSetupReport = { stage, at: new Date() };
  if (stage === 'stopped') {
    const reason = typeof body?.reason === 'string' ? body.reason : '';
    report.reason = SETUP_STOP_REASONS.has(reason) ? reason : 'unknown';
  }
  if (typeof body?.platform === 'string' && SETUP_PLATFORMS.has(body.platform)) report.platform = body.platform;
  const { nodeMajor } = body || {};
  if (Number.isInteger(nodeMajor) && (nodeMajor as number) > 0 && (nodeMajor as number) < 100) {
    report.nodeMajor = nodeMajor as number;
  }
  return { code, report };
}

// Appends to a live code's last 20 reports. A code past its week is skipped
// even before a sweep removes it.
export async function recordSetupReport(code: string, report: IDaemonSetupReport): Promise<void> {
  await appendReport(code, report, new Date(Date.now() - SETUP_CODE_TTL_SECONDS * 1000), KEEP_REPORTS);
}

// The owner's reports for one code, in the order they arrived, or null when
// the code isn't theirs or is past its week (the route answers 404 either way).
export async function setupReportsFor(userId: string, code: string): Promise<IDaemonSetupReport[] | null> {
  if (!SETUP_CODE_PATTERN.test(code)) return null;
  return reportsForOwner(code, String(userId), new Date(Date.now() - SETUP_CODE_TTL_SECONDS * 1000));
}
