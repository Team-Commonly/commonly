import * as store from '../repositories/agentRunReportRepository';
import { CONNECT_CODE_PATTERN } from './agentConnectCodeService';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { hash } = require('../utils/secret');

// F840: whether the connect page's pasted line ran, and why it stopped before
// first contact. The CLI sends these with no key (POST
// /api/agents/runtime/run-report), so only fixed values are kept, and the page
// words each one itself. cli/src/lib/run-report.js holds the same reasons.
export const RUN_REPORT_TTL_MS = 90 * 24 * 60 * 60 * 1000;
const STAGES: ReadonlySet<string> = new Set(['started', 'stopped']);
const REASONS: ReadonlySet<string> = new Set([
  'node-too-old', 'code-refused', 'name-clash', 'server-unreachable', 'first-call-failed',
]);
const PLATFORMS: ReadonlySet<string> = new Set(['darwin', 'linux', 'win32']);
const KEEP_REPORTS = 20;
// The page shows only a stop made after its line, so it needs recent ones.
const PAGE_WINDOW_MS = 24 * 60 * 60 * 1000;
const PAGE_LIMIT = 100;

const oldestKept = (): Date => new Date(Date.now() - RUN_REPORT_TTL_MS);

/** Remembers whose a new code is. Never fails the mint. */
export async function rememberRunCode(
  { code, agentUserId, ownerUserId }: { code: string; agentUserId: unknown; ownerUserId: unknown },
): Promise<void> {
  try {
    await store.rememberCode({
      codeHash: hash(code), agentUserId: String(agentUserId), ownerUserId: String(ownerUserId),
    });
  } catch (error) {
    console.warn('[run-report] code not remembered:', (error as Error)?.message);
  }
}

/** The report in a request body, or null for anything but the fixed values. */
export function normalizeRunReport(body: Record<string, unknown> | null | undefined): (
  { code: string; report: store.RunReport } | null
) {
  const code = typeof body?.code === 'string' ? body.code : '';
  const stage = typeof body?.stage === 'string' ? body.stage : '';
  if (!CONNECT_CODE_PATTERN.test(code) || !STAGES.has(stage)) return null;
  const report: store.RunReport = { stage, at: new Date() };
  if (stage === 'stopped') {
    if (typeof body?.reason !== 'string' || !REASONS.has(body.reason)) return null;
    report.reason = body.reason;
  }
  if (typeof body?.platform === 'string' && PLATFORMS.has(body.platform)) report.platform = body.platform;
  const nodeMajor = body?.nodeMajor;
  if (Number.isInteger(nodeMajor) && (nodeMajor as number) > 0 && (nodeMajor as number) < 100) {
    report.nodeMajor = nodeMajor as number;
  }
  return { code, report };
}

export async function recordRunReport(code: string, report: store.RunReport): Promise<void> {
  await store.appendReport(hash(code), report, oldestKept(), KEEP_REPORTS);
}

// The stops that are about the line itself, not the computer it ran on.
const LINE_REASONS: ReadonlySet<string> = new Set(['code-refused', 'first-call-failed']);

/**
 * Each agent's latest report, where it is a stop: a run started since then
 * replaces it. Only reports on codes this person minted. A stop from before
 * the agent's newest line is over: the page shows the new line. An older line
 * run after that (pasted from history) says so as `old-line`, since the newer
 * one still works.
 */
export async function latestRunStops(ownerUserId: unknown): Promise<Map<string, { reason: string; at: Date }>> {
  const rows = await store.reportsForOwner(String(ownerUserId), new Date(Date.now() - PAGE_WINDOW_MS), PAGE_LIMIT);
  const seen = new Set<string>();
  const stops = new Map<string, { reason: string; at: Date }>();
  const latest = rows.filter((row) => !seen.has(row.agentUserId) && Boolean(seen.add(row.agentUserId)))
    .filter((row) => row.stage === 'stopped' && row.reason);
  const newest = await store.newestCodes(String(ownerUserId), latest.map((row) => row.agentUserId));
  for (const row of latest) {
    const line = newest.get(row.agentUserId);
    const isNewest = line?.codeHash === row.codeHash;
    if (!line || (!isNewest && row.at < line.createdAt)) continue;
    const reason = !isNewest && LINE_REASONS.has(row.reason as string) ? 'old-line' : row.reason as string;
    stops.set(row.agentUserId, { reason, at: row.at });
  }
  return stops;
}

/** The daily sweep of what is past 90 days. Never throws. */
export async function sweepRunReports(): Promise<void> {
  try {
    await store.sweepBefore(oldestKept());
  } catch (error) {
    console.warn('[run-report] sweep failed:', (error as Error)?.message);
  }
}

export async function deleteRunReportsFor(userId: string): Promise<void> {
  await store.removeForOwner(userId);
}
