/**
 * F707: the owner's call trail shows a refused or failed call's code through
 * `reasonLabel` (useToolConnectors), and falls back to the bare code. This reads
 * every error code the backend can throw and fails on any that has no label, so
 * a new code can't reach the trail as a raw string.
 */
import fs from 'fs';
import path from 'path';

const ROOT = path.join(__dirname, '../../../..');
const read = (file: string) => fs.readFileSync(path.join(ROOT, file), 'utf8');
const CODE = /['"]([a-z][a-z_]*)['"]/g;

// Codes no recorded call carries: grant minting and narrowing, the grants
// route, the pending-approval line (it shows no reason), and the limited-use
// refusal, thrown before the call's try, so it is never recorded.
const NEVER_ON_THE_TRAIL = new Set([
  'access_denied',
  'approval_required',
  'grant_not_attenuated',
  'invalid_budget',
  'invalid_expiry',
  'invalid_write_mode',
  'limited_use_native_only',
  'missing_expiry',
]);

// A throw whose code is an expression, not a literal, by file. Each one
// forwards codes read below from their own source; a new one (in any file)
// must be added here with its source read, or the test fails.
const KNOWN_CODE_EXPRESSIONS = new Set([
  // Hosted tool verdicts and credential codes, read below.
  'backend/services/hostedMcpToolDefinitions.ts: code',
  // tools/list's forwarded code, already thrown elsewhere.
  'backend/services/hostedMcpToolDefinitions.ts: reason',
  // The approved-call rethrow of a code already recorded.
  'backend/services/toolBrokerService.ts: reason',
  // GRANT_OWNER_MESSAGES keys.
  'backend/services/roomGrantService.ts: refusal',
  // The *_TRAILER constants.
  'backend/services/toolBrokerService.ts: refusal.code',
  // HOSTED_OWNER_REFUSAL_CODES (agentFacingRefusal).
  'backend/services/toolBrokerService.ts: HOSTED_OWNER_REFUSALS[refusal]',
  // OutsiderGrantRefusal (outsiderGrantPodEligibility).
  'backend/services/toolBrokerService.ts: `outsider_grant_${refusal}`',
  // grantBrokerConfinement.
  'backend/services/toolBrokerService.ts: GRANT_BROKER_REFUSAL_CODE',
  // The hosted pod refusal (hostedRoomRefusal).
  'backend/services/toolBrokerService.ts: error.code',
  // An approval refusal, rethrown with its own code.
  'backend/services/toolBrokerService.ts: cause.code',
]);

// Error classes a call can let through with a plain `code` field, which
// safeReason records as is.
const CODE_FIELD_FILES = ['backend/services/githubAppService.ts', 'backend/services/connectorSecrets.ts'];

const backendSources = (dir: string): string[] => fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })
  .flatMap((entry) => {
    const rel = `${dir}/${entry.name}`;
    if (entry.isDirectory()) return entry.name === '__tests__' || entry.name === 'node_modules' ? [] : backendSources(rel);
    return /\.(ts|js)$/.test(entry.name) && !/\.d\.ts$/.test(entry.name) ? [rel] : [];
  });

/** The first argument of each `new <Error>(` call, as source text. */
const firstArguments = (source: string): string[] => {
  const args: string[] = [];
  for (const match of source.matchAll(/new\s+(?:RoomGrantError|SeatPushError|HostedMcpCredentialError)\(/g)) {
    let depth = 0;
    let end = match.index! + match[0].length;
    for (; end < source.length; end += 1) {
      const char = source[end];
      if (char === "'" || char === '"' || char === '`') end = source.indexOf(char, end + 1);
      else if ('([{'.includes(char)) depth += 1;
      else if (')]}'.includes(char)) { if (depth === 0) break; depth -= 1; } else if (char === ',' && depth === 0) break;
    }
    args.push(source.slice(match.index! + match[0].length, end).replace(/\s+/g, ' ').trim());
  }
  return args;
};

const literalsIn = (text: string): string[] => Array.from(text.matchAll(CODE), (match) => match[1]);
const block = (file: string, pattern: RegExp): string => read(file).match(pattern)?.[1] || '';

const scan = () => {
  const codes = new Set<string>();
  const unknownExpressions = new Set<string>();
  backendSources('backend/services').concat(backendSources('backend/routes')).forEach((file) => {
    firstArguments(read(file)).forEach((arg) => {
      const literals = literalsIn(arg).filter((code) => !code.includes('.'));
      if (literals.length) literals.forEach((code) => codes.add(code));
      else if (!KNOWN_CODE_EXPRESSIONS.has(`${file}: ${arg}`)) unknownExpressions.add(`${file}: ${arg}`);
    });
  });
  const add = (list: string[]) => list.forEach((code) => codes.add(code));
  add(literalsIn(block('backend/services/hostedMcpCredentialError.ts', /HostedMcpCredentialErrorCode\s*=([\s\S]*?);/)));
  add(Array.from(block('backend/services/roomGrantService.ts', /GRANT_OWNER_MESSAGES\s*=\s*\{([\s\S]*?)\}/)
    .matchAll(/^\s*([a-z_]+):/gm), (match) => match[1]));
  // `ok` is no failure, and `not_granted` is thrown as write_scope_required.
  add(literalsIn(block('backend/services/hostedMcpEntryService.ts', /type HostedMcpToolVerdict\s*=([^;]*);/))
    .filter((verdict) => !['ok', 'not_granted'].includes(verdict)));
  add(literalsIn(block('backend/services/hostedRoomRefusal.ts', /(HOSTED_NO_SHARED_OWNER\s*=\s*['"][a-z_]+['"])/)));
  add(literalsIn(block('backend/services/agentFacingRefusal.ts', /HOSTED_OWNER_REFUSAL_CODES\s*=\s*\{([\s\S]*?)\}/)));
  add(literalsIn(block('backend/services/outsiderGrantPodEligibility.ts', /type OutsiderGrantRefusal\s*=([^;]*);/))
    .map((reason) => `outsider_grant_${reason}`));
  add(literalsIn(block('backend/services/grantBrokerConfinement.ts', /(GRANT_BROKER_REFUSAL_CODE\s*=\s*['"][a-z_]+['"])/)));
  add(Array.from(read('backend/services/toolBrokerService.ts')
    .matchAll(/const [A-Z_]+_TRAILER\s*=\s*\{\s*code:\s*['"]([a-z_]+)['"]/g), (match) => match[1]));
  CODE_FIELD_FILES.forEach((file) => add(Array.from(read(file)
    .matchAll(/^\s*(?:readonly\s+)?code\s*=\s*['"]([a-z_]+)['"]/gm), (match) => match[1])));
  return { codes, unknownExpressions };
};

const labelledCodes = (): Set<string> => {
  const source = read('frontend/src/v2/connectors/useToolConnectors.ts');
  const start = source.indexOf('const reasonLabel');
  const end = source.indexOf('Object.prototype.hasOwnProperty.call(labels, reason)', start);
  if (start < 0 || end < 0) throw new Error('reasonLabel block not found in useToolConnectors.ts');
  return new Set(Array.from(source.slice(start, end).matchAll(/^\s+([a-z_]+): t\(/gm), (match) => match[1]));
};

describe('every code a call can record has a trail label (F707)', () => {
  const { codes, unknownExpressions } = scan();
  const labelled = labelledCodes();

  it('reads the backend codes and the labels it checks', () => {
    // Positive controls, one per source: an empty scan would pass vacuously.
    [
      'stale_branch', 'non_fast_forward', 'host_github_push_rate_limited', 'client_unavailable',
      'grant_owner_deleted', 'tool_drift', 'hosted_no_shared_owner', 'connection_owner_banned',
      'outsider_grant_pod_bridged', 'grant_broker_unconfined', 'pr_attribution_trailer', 'github_repository_required',
      'connector_secret_not_found',
    ].forEach((code) => expect(codes).toContain(code));
    expect(labelled.size).toBeGreaterThan(60);
  });

  it('knows where every code passed as an expression comes from', () => {
    expect(Array.from(unknownExpressions).sort()).toEqual([]);
  });

  it('labels every code outside the never-on-the-trail list', () => {
    const missing = Array.from(codes).filter((code) => !labelled.has(code) && !NEVER_ON_THE_TRAIL.has(code)).sort();
    expect(missing).toEqual([]);
  });

  it('keeps the never-on-the-trail list to codes the backend still throws, without a label', () => {
    expect(Array.from(NEVER_ON_THE_TRAIL).filter((code) => !codes.has(code) || labelled.has(code))).toEqual([]);
  });
});
