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

// Codes thrown only where no call is recorded: grant minting and narrowing, the
// grants route, and the pending-approval line, which shows no reason.
const NEVER_ON_THE_TRAIL = new Set([
  'access_denied',
  'approval_required',
  'grant_not_attenuated',
  'invalid_budget',
  'invalid_expiry',
  'invalid_write_mode',
  'missing_expiry',
]);

const backendSources = (dir: string): string[] => fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })
  .flatMap((entry) => {
    const rel = `${dir}/${entry.name}`;
    if (entry.isDirectory()) return entry.name === '__tests__' || entry.name === 'node_modules' ? [] : backendSources(rel);
    return /\.(ts|js)$/.test(entry.name) && !/\.d\.ts$/.test(entry.name) ? [rel] : [];
  });

const thrownCodes = (): Set<string> => {
  const codes = new Set<string>();
  const add = (code: string) => codes.add(code);
  backendSources('backend/services').concat(backendSources('backend/routes')).forEach((file) => {
    const source = read(file);
    // A literal first argument, on the same line or the next.
    for (const match of source.matchAll(/new\s+(?:RoomGrantError|SeatPushError|HostedMcpCredentialError)\(\s*'([a-z_]+)'/g)) add(match[1]);
  });
  // Codes passed through a variable: the credential union, the grant-owner
  // refusals, the hosted tool verdicts and the hosted-pod refusal.
  const credentialUnion = read('backend/services/hostedMcpCredentialError.ts')
    .match(/HostedMcpCredentialErrorCode\s*=([\s\S]*?);/)?.[1] || '';
  for (const match of credentialUnion.matchAll(/'([a-z_]+)'/g)) add(match[1]);
  const ownerMessages = read('backend/services/roomGrantService.ts')
    .match(/GRANT_OWNER_MESSAGES\s*=\s*\{([\s\S]*?)\}/)?.[1] || '';
  for (const match of ownerMessages.matchAll(/^\s*([a-z_]+):/gm)) add(match[1]);
  const verdicts = read('backend/services/hostedMcpEntryService.ts')
    .match(/type HostedMcpToolVerdict\s*=([^;]*);/)?.[1] || '';
  // `ok` is no failure, and `not_granted` is thrown as write_scope_required.
  for (const match of verdicts.matchAll(/'([a-z_]+)'/g)) if (!['ok', 'not_granted'].includes(match[1])) add(match[1]);
  const hosted = read('backend/services/hostedRoomRefusal.ts').match(/HOSTED_NO_SHARED_OWNER\s*=\s*'([a-z_]+)'/)?.[1];
  if (hosted) add(hosted);
  return codes;
};

const labelledCodes = (): Set<string> => {
  const source = read('frontend/src/v2/connectors/useToolConnectors.ts');
  const block = source.slice(source.indexOf('const reasonLabel'), source.indexOf('Own keys only'));
  return new Set(Array.from(block.matchAll(/^\s+([a-z_]+): t\(/gm), (match) => match[1]));
};

describe('every code a call can record has a trail label (F707)', () => {
  const thrown = thrownCodes();
  const labelled = labelledCodes();

  it('reads the backend codes and the labels it checks', () => {
    // Positive controls: an empty scan would pass the check below vacuously.
    ['stale_branch', 'non_fast_forward', 'client_unavailable', 'grant_owner_deleted', 'tool_drift', 'hosted_no_shared_owner']
      .forEach((code) => expect(thrown).toContain(code));
    expect(labelled.size).toBeGreaterThan(60);
  });

  it('labels every code outside the never-on-the-trail list', () => {
    const missing = Array.from(thrown).filter((code) => !labelled.has(code) && !NEVER_ON_THE_TRAIL.has(code)).sort();
    expect(missing).toEqual([]);
  });

  it('keeps the never-on-the-trail list to codes the backend still throws, without a label', () => {
    expect(Array.from(NEVER_ON_THE_TRAIL).filter((code) => !thrown.has(code) || labelled.has(code))).toEqual([]);
  });
});
