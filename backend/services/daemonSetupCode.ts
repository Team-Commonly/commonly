import { randomBytes } from 'crypto';
import DaemonSetupCode, { IDaemonSetupReport, SETUP_CODE_TTL_SECONDS } from '../models/DaemonSetupCode';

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
// working this afternoon, and a reload doesn't change it under them.
export async function currentSetupCode(userId: string): Promise<string> {
  const recent = await DaemonSetupCode.findOne({ userId, createdAt: { $gt: new Date(Date.now() - REUSE_MS) } })
    .sort({ createdAt: -1 })
    .select('code')
    .lean();
  if (recent?.code) return recent.code;
  const row = await DaemonSetupCode.create({ code: newCode(), userId });
  return row.code;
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
// even before the TTL monitor removes the row.
export async function recordSetupReport(code: string, report: IDaemonSetupReport): Promise<void> {
  await DaemonSetupCode.updateOne(
    { code, createdAt: { $gt: new Date(Date.now() - SETUP_CODE_TTL_SECONDS * 1000) } },
    { $push: { reports: { $each: [report], $slice: -KEEP_REPORTS } } },
  );
}

// The owner's reports for one code, oldest first, or null when the code isn't
// theirs (the route answers 404 either way).
export async function setupReportsFor(userId: string, code: string): Promise<IDaemonSetupReport[] | null> {
  if (!SETUP_CODE_PATTERN.test(code)) return null;
  const row = await DaemonSetupCode.findOne({ code, userId }).select('reports').lean();
  if (!row) return null;
  return (row.reports || []).map(({
    stage, reason, platform, nodeMajor, at,
  }) => ({
    stage,
    ...(reason ? { reason } : {}),
    ...(platform ? { platform } : {}),
    ...(nodeMajor ? { nodeMajor } : {}),
    at,
  }));
}
