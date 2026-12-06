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

// A thrown or recorded code that is anything but one whole string literal, by
// file. Each one forwards codes read below from their own source; a new one
// (in any file) must be added here with its source read, or the test fails.
// Literals inside an expression are read too, but an expression that mixes
// them with anything else still needs its entry here.
const KNOWN_CODE_EXPRESSIONS = new Set([
  // Hosted tool verdicts and credential codes, read below.
  'backend/services/hostedMcpToolDefinitions.ts: code',
  // tools/list's forwarded code, already thrown elsewhere.
  'backend/services/hostedMcpToolDefinitions.ts: reason',
  // The approved-call rethrow of a code already recorded, and recordCall's
  // reason from safeReason, or APPROVAL_OUTCOME_UNKNOWN: both read below.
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
  // Ternaries of two literals, both read.
  "backend/services/hostedMcpCredentialService.ts: definitive ? 'connection_error' : 'refresh_unreachable'",
  "backend/services/toolBrokerService.ts: input.tool === 'github.push_branch' ? 'host_github_push_rate_limited' : 'budget_exhausted'",
  // recordCall's reason: the upstream tool error literal, or no reason on success.
  "backend/services/toolBrokerService.ts: upstreamToolError ? 'upstream_tool_error' : undefined",
  // recordCall's reason: the `const code =` just above, its literals read.
  // Keyed by file, so a later `code` in this file passes on this entry too.
  'backend/services/toolBrokerService.ts: code',
  // A closing approval's own trail row: selfTrailedReason's two codes, both
  // read; a broker code already on the row; and the expired or declined
  // refusal, the literals of its `const refusal =` read.
  'backend/services/approvalActionService.ts: reason',
  'backend/services/approvalActionService.ts: row.toolCallCode',
  'backend/services/approvalActionService.ts: refusal',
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

const THROWN = /new\s+(?:RoomGrantError|SeatPushError|HostedMcpCredentialError)\(/g;
// Calls that write a trail row, and which argument holds the reason it shows.
const TRAIL_WRITES: Array<[RegExp, number]> = [
  // The broker's call record.
  [/(?<![\w.])recordCall\(/g, 4],
  // The row a closing approval writes itself (approvalActionService).
  [/(?<![\w.])recordToolCallDecision\(/g, 2],
];

/**
 * Where a quoted string that opens at `from` closes, past escapes; -1 if it
 * never does. A ' or " string ends at its line, as in JS, so a stray
 * apostrophe (a regex literal's, say) can't pair with a quote lines below.
 */
const closingQuote = (source: string, from: number): number => {
  for (let at = from + 1; at < source.length; at += 1) {
    if (source[at] === '\\') at += 1;
    else if (source[at] === source[from]) return at;
    else if (source[at] === '\n' && source[from] !== '`') return -1;
  }
  return -1;
};

/**
 * Each call's top-level arguments, as source text, and where the call starts.
 * `complete` is false when the read never reached the call's closing paren:
 * then `args` holds only the arguments before the part it couldn't read.
 */
export const callArguments = (
  source: string, call: RegExp,
): Array<{ at: number; args: string[]; complete: boolean }> => (
  Array.from(source.matchAll(call), (match) => {
    const args: string[] = [];
    let complete = false;
    let depth = 0;
    let start = match.index! + match[0].length;
    for (let end = start; end < source.length; end += 1) {
      const char = source[end];
      // Strings and comments are skipped whole, so an apostrophe in a comment
      // opens nothing; one that never closes ends the read.
      let skipTo: number | null = null;
      if (char === "'" || char === '"' || char === '`') skipTo = closingQuote(source, end);
      else if (char === '/' && source[end + 1] === '/') skipTo = source.indexOf('\n', end);
      else if (char === '/' && source[end + 1] === '*') {
        const close = source.indexOf('*/', end + 2);
        skipTo = close < 0 ? -1 : close + 1;
      }
      if (skipTo !== null) {
        if (skipTo < 0) break;
        end = skipTo;
      } else if ('([{'.includes(char)) {
        depth += 1;
      } else if (depth === 0 && (char === ',' || ')]}'.includes(char))) {
        args.push(source.slice(start, end).replace(/\s+/g, ' ').trim());
        if (char !== ',') {
          complete = true;
          break;
        }
        start = end + 1;
      } else if (')]}'.includes(char)) {
        depth -= 1;
      }
    }
    return { at: match.index!, args, complete };
  })
);

const literalsIn = (text: string): string[] => Array.from(text.matchAll(CODE), (match) => match[1]);
const block = (file: string, pattern: RegExp): string => read(file).match(pattern)?.[1] || '';
const WHOLE_LITERAL = /^(['"])[a-z][a-z_]*\1$/;

/**
 * Reads one thrown or recorded code: its literals count, and anything but one
 * whole literal must be a known expression. A bare local also gives the
 * literals of its nearest `const` above the call.
 */
export const readCode = (
  file: string, arg: string, before: string, codes: Set<string>, unknownExpressions: Set<string>,
): void => {
  literalsIn(arg).forEach((code) => codes.add(code));
  if (/^[A-Za-z_$][\w$]*$/.test(arg)) {
    const definitions = Array.from(before.matchAll(new RegExp(`const ${arg}\\s*=([^;]*);`, 'g')));
    if (definitions.length) literalsIn(definitions[definitions.length - 1][1]).forEach((code) => codes.add(code));
  }
  if (!WHOLE_LITERAL.test(arg) && !KNOWN_CODE_EXPRESSIONS.has(`${file}: ${arg}`)) unknownExpressions.add(`${file}: ${arg}`);
};

/**
 * Reads the code argument of every matching call. A call whose arguments
 * don't read to the closing paren fails the scan rather than dropping the
 * arguments after the part it couldn't read.
 */
export const readCalls = (
  file: string, source: string, call: RegExp, argAt: number, codes: Set<string>, unknownExpressions: Set<string>,
): void => callArguments(source, call).forEach(({ at, args, complete }) => {
  if (!complete) unknownExpressions.add(`${file}: unparsed call on line ${source.slice(0, at).split('\n').length}`);
  else if (args[argAt]) readCode(file, args[argAt], source.slice(0, at), codes, unknownExpressions);
});

const scan = () => {
  const codes = new Set<string>();
  const unknownExpressions = new Set<string>();
  backendSources('backend/services').concat(backendSources('backend/routes')).forEach((file) => {
    const source = read(file);
    readCalls(file, source, THROWN, 0, codes, unknownExpressions);
    TRAIL_WRITES.forEach(([call, reasonAt]) => readCalls(file, source, call, reasonAt, codes, unknownExpressions));
  });
  const add = (list: string[]) => list.forEach((code) => codes.add(code));
  // The code an approved call ends under when its write may have landed.
  add(literalsIn(block('backend/services/brokerWriteOutcome.ts', /(APPROVAL_OUTCOME_UNKNOWN\s*=\s*['"][a-z_]+['"])/)));
  // safeReason's code for an error that carries none.
  add(literalsIn(block('backend/services/toolBrokerService.ts', /const safeReason[\s\S]*?(return\s+['"][a-z_]+['"];)\s*\};/)));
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
      'connector_secret_not_found', 'approval_outcome_unknown', 'broker_error', 'upstream_tool_error', 'approval_card_refused',
      'approval_declined',
    ].forEach((code) => expect(codes).toContain(code));
    expect(labelled.size).toBeGreaterThan(60);
  });

  // A code that mixes a literal with an expression must not pass on its
  // literal alone: the expression part could be any code.
  it('reads a mixed literal and expression as an expression, keeping its literals', () => {
    const source = "if (x) throw new RoomGrantError(revoked ? 'grant_revoked' : dynamicCode, 'refused', 403);";
    const [call] = callArguments(source, /new\s+RoomGrantError\(/g);
    expect(call).toMatchObject({ args: ["revoked ? 'grant_revoked' : dynamicCode", "'refused'", '403'], complete: true });
    const found = new Set<string>();
    const unknown = new Set<string>();
    readCode('backend/services/example.ts', call.args[0], '', found, unknown);
    expect(Array.from(found)).toEqual(['grant_revoked']);
    expect(Array.from(unknown)).toEqual(["backend/services/example.ts: revoked ? 'grant_revoked' : dynamicCode"]);
    readCode('backend/services/example.ts', "'grant_revoked'", '', found, unknown);
    expect(unknown.size).toBe(1);
  });

  it('reads past a block comment, a line comment with an apostrophe, and an escaped quote', () => {
    const source = [
      'f(a, /* x, y */ b);',
      "f(a, // it's a note, not a quote",
      '  b, c);',
      "f('it\\'s', b);",
    ].join('\n');
    expect(callArguments(source, /(?<![\w.])f\(/g).map(({ args, complete }) => ({ args, complete }))).toEqual([
      { args: ['a', '/* x, y */ b'], complete: true },
      { args: ['a', "// it's a note, not a quote b", 'c'], complete: true },
      { args: ["'it\\'s'", 'b'], complete: true },
    ]);
  });

  // A regex literal holding a quote is beyond this reader. It must fail the
  // scan, not drop the arguments after it and pass.
  it('fails the scan on a call it can\'t read to its closing paren', () => {
    const source = "const z = 1;\nrecordCall(a, b, c, d, /'/.test(v) ? 'new_code' : 'broker_error');\nconst y = 2;\n";
    const call = /(?<![\w.])recordCall\(/g;
    expect(callArguments(source, call)).toEqual([{ at: 13, args: ['a', 'b', 'c', 'd'], complete: false }]);
    const found = new Set<string>();
    const unknown = new Set<string>();
    readCalls('backend/services/example.ts', source, call, 4, found, unknown);
    expect(Array.from(unknown)).toEqual(['backend/services/example.ts: unparsed call on line 2']);
    expect(found.size).toBe(0);
  });

  it('never pairs a stray quote with one on a later line', () => {
    const source = "function x() {\n  f(/'/.test(v), b);\n  // it's fine\n}\n";
    expect(callArguments(source, /(?<![\w.])f\(/g)).toEqual([{ at: 17, args: [], complete: false }]);
  });

  it('reads a bare local from its nearest const above the call', () => {
    const found = new Set<string>();
    const unknown = new Set<string>();
    const before = "const code = 'old_code';\nconst other = 1;\nconst code = busy ? 'queue_full' : 'unavailable';\n";
    readCode('backend/services/example.ts', 'code', before, found, unknown);
    expect(Array.from(found).sort()).toEqual(['queue_full', 'unavailable']);
    expect(Array.from(unknown)).toEqual(['backend/services/example.ts: code']);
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
