// What the Windows Bring-your-own walk (cli/scripts/windows-byo-smoke.mjs)
// fails on. On a pull request the published leg is mostly reported, because a
// CLI fix reaches npm only after it merges. But this tree's leg replaces the
// page's package spec, so it cannot stand in for the page's own command: a
// page that names a package npx cannot fetch must fail the PR, not warn.

import { execFileSync } from 'child_process';
import { dirname, resolve } from 'path';
import { fileURLToPath } from 'url';

import {
  cliHintsFrom, COMMAND_GUARD, commandExitFrom, describeCause, parseRecorderLog,
  pasteScript, prodInputs, prodOutcome, publishedOutcome, readTogether, redact, strangersOn, unconfinedNoticeFrom, withCliSpec,
} from '../scripts/windows-byo-verdict.mjs';

const CLI_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const PAGE = [
  '$env:COMMONLY_API_URL="http://127.0.0.1:1"',
  '$env:COMMONLY_AGENT_TOKEN="cm_agent_x"',
  'npx.cmd -y @commonlyai/cli@latest agent run win-byo --adapter claude --unsandboxed',
];

// What PowerShell prints when the page's run line names a missing package and
// the guard after it trips (npm's own E404 lines, then the guard's).
const BROKEN_COMMAND_OUT = 'npm error code E404\n'
  + 'npm error 404 Not Found - GET https://registry.npmjs.org/@commonlyai%2fclii - Not found\n'
  + "windows-byo-smoke: the page's command exited 1\n";

describe('the pasted script', () => {
  test('the guard follows the run line, the page\'s whole command', () => {
    const script = pasteScript(PAGE);
    expect(script).toHaveLength(4);
    expect(script.slice(0, 3)).toEqual(PAGE);
    expect(script[3]).toBe(COMMAND_GUARD);
    expect(COMMAND_GUARD).toMatch(/\$LASTEXITCODE/);
    expect(COMMAND_GUARD).toMatch(/exit 97/);
  });

  test('the guard\'s line is read back as the page\'s command exit code', () => {
    expect(commandExitFrom(BROKEN_COMMAND_OUT)).toBe(1);
    expect(commandExitFrom('polling http://127.0.0.1:1 for events\n')).toBeNull();
  });

  // A path in npx's first position is run as a command, not installed: on the
  // Windows runner the .tgz went to its file association and PowerShell exited
  // 0 with nothing polled. So the tarball goes in --package, and the bin is named.
  test('this tree\'s leg swaps only the package spec in the run line, as --package with the bin named', () => {
    expect(withCliSpec(PAGE[2], 'D:\\a\\_temp\\commonlyai-cli-0.1.9.tgz'))
      .toBe('npx.cmd -y --package D:\\a\\_temp\\commonlyai-cli-0.1.9.tgz commonly agent run win-byo --adapter claude --unsandboxed');
    // The bare leg's `npx` keeps the swap too.
    expect(withCliSpec(PAGE[2].replace(/^npx\.cmd /, 'npx '), 'C:\\t.tgz'))
      .toBe('npx -y --package C:\\t.tgz commonly agent run win-byo --adapter claude --unsandboxed');
    // A `$` in the spec is taken literally, not as a replacement pattern.
    expect(withCliSpec(PAGE[2], 'C:\\$&.tgz')).toMatch(/^npx\.cmd -y --package C:\\\$&\.tgz commonly agent run /);
    expect(() => withCliSpec('commonly.cmd agent run x', 'C:\\t.tgz')).toThrow(/not an npx run line/);
  });
});

describe('ten long messages waiting together (F873)', () => {
  const says = Array.from({ length: 10 }, (_, i) => `@win-byo message ${i + 1}: ${'please read all of this 你好 '.repeat(160)}`);
  // As Claude Code sends a conversation: each turn's prompt is a text of its own.
  const request = (...prompts) => ({ system: 'x', messages: prompts.map((text) => ({ role: 'user', content: [{ type: 'text', text }] })) });
  const together = `[Inbox batch: 10 new events]\n\n${says.map((text, i) => `Event ${i + 1}/10\n${text.trim()}`).join('\n\n')}`;

  test('one turn with all ten complete and one reply passes, and says how long it was', () => {
    expect(readTogether({ says, requests: [{}, request(together)], replies: 1 })).toEqual({ problems: [], characters: together.length });
    expect(together.length).toBeGreaterThan(32_767);
  });

  test('ten turns of one message each fail, though the last request carries all ten', () => {
    const requests = says.map((_, i) => request(...says.slice(0, i + 1)));
    expect(readTogether({ says, requests, replies: 10 }).problems)
      .toEqual(['no turn held all 10 messages complete; the most in one was 1', '10 replies came back, not one']);
  });

  test('one message cut short fails', () => {
    const cut = together.replace(says[6].trim(), says[6].slice(0, 4000));
    expect(readTogether({ says, requests: [request(cut)], replies: 1 }).problems)
      .toEqual(['no turn held all 10 messages complete; the most in one was 9']);
  });

  test('messages that fit one command prove nothing, and no request at all fails', () => {
    const short = ['one', 'two'];
    expect(readTogether({ says: short, requests: [request('one two')], replies: 1 }).problems)
      .toEqual([expect.stringMatching(/^the turn's 7 characters fit one Windows command/)]);
    expect(readTogether({ says, requests: [], replies: 0 }).problems).toHaveLength(2);
  });
});

describe('who may open the instructions file (F873)', () => {
  const PERSON = 'S-1-5-21-1111-2222-3333-500';
  const own = [PERSON, 'Allow S-1-5-18', 'Allow S-1-5-32-544', `Allow ${PERSON}`];

  test('the person, Administrators and SYSTEM are nobody else', () => {
    expect(strangersOn(`${own.join('\r\n')}\r\n`)).toEqual([]);
  });

  test.each([
    ['Guests', 'S-1-5-32-546'], ['Users', 'S-1-5-32-545'], ['Everyone', 'S-1-1-0'], ['another person', 'S-1-5-21-1111-2222-3333-1001'],
  ])('%s may not', (_, sid) => {
    expect(strangersOn([...own, `Allow ${sid}`].join('\n'))).toEqual([sid]);
    expect(strangersOn([...own, `Deny ${sid}`].join('\n'))).toEqual([]);
  });

  test('rights that could not be read are not a pass', () => {
    ['', undefined, PERSON, 'Allow S-1-5-18', `${PERSON}\nsomething else`]
      .forEach((rights) => expect(() => strangersOn(rights)).toThrow(/not a list of rights/));
  });
});

describe('the published leg on a pull request', () => {
  const reportOnly = true;

  test('a page command npx cannot fetch fails, it is not a warning', () => {
    const out = publishedOutcome({
      problems: ['the agent never polled for its @mention', 'PowerShell exited 97 before the walk finished'],
      commandExit: commandExitFrom(BROKEN_COMMAND_OUT),
      delivered: false,
    }, { reportOnly });
    expect(out.warn).toEqual([]);
    expect(out.fail[0]).toBe("the page's command exited 1");
  });

  test('a published CLI that never picks up its @mention fails', () => {
    const out = publishedOutcome({
      problems: ['the agent never polled for its @mention'], commandExit: null, delivered: false,
    }, { reportOnly });
    expect(out.warn).toEqual([]);
    expect(out.fail).toEqual(['the agent never polled for its @mention']);
  });

  test('a CLI that got the @mention but did not answer it is reported (the fix ships on merge)', () => {
    const problems = ['Claude Code never reached the model', 'no reply came back to the pod within 41 s'];
    const out = publishedOutcome({ problems, commandExit: null, delivered: true }, { reportOnly });
    expect(out).toEqual({ fail: [], warn: problems });
  });

  // The guard now follows the run line, so it also trips when a CLI that held
  // its @mention later exits: that is the CLI's behaviour, reported like the rest.
  test('a CLI that exits after its @mention was delivered is reported, not failed', () => {
    const problems = ['no reply came back to the pod within 41 s'];
    const out = publishedOutcome({ problems, commandExit: 1, delivered: true }, { reportOnly });
    expect(out).toEqual({ fail: [], warn: ["the page's command exited 1", ...problems] });
  });
});

describe('dispatched, or this tree\'s leg', () => {
  test('every problem fails', () => {
    const problems = ['no reply came back to the pod within 41 s'];
    expect(publishedOutcome({ problems, commandExit: null, delivered: true }, { reportOnly: false }))
      .toEqual({ fail: problems, warn: [] });
    expect(publishedOutcome({ problems, commandExit: 3, delivered: true }, { reportOnly: false }).fail)
      .toEqual(["the page's command exited 3", ...problems]);
  });

  test("a failed page command names its exit code first, not 'never polled'", () => {
    const out = publishedOutcome({ problems: ['the agent never polled for its @mention'], commandExit: 1, delivered: false });
    expect(out.fail[0]).toBe("the page's command exited 1");
  });
});

// The prod mode (target=prod): the page's lines against the live API with a
// real model, and a person in the pod posts the @mention. The walk reads the
// pod with the agent's token and the CLI's own acks, and nothing it logs may
// carry either secret.
describe('the prod walk', () => {
  const READY = Date.parse('2026-11-04T23:00:00Z');
  const at = (s) => new Date(READY + s * 1000).toISOString();
  const mention = { id: '200', self: false, username: 'lily-shen', createdAt: at(20), content: '@win-walk-1104 reply with the word windows-ok' };
  const reply = { id: '201', self: true, username: 'win-walk-1104', createdAt: at(45), content: 'windows-ok' };
  const event = { kind: 'event', eventId: 'e1', type: 'chat.mention', podId: 'p1', messageId: '200' };
  const ack = { kind: 'ack', eventId: 'e1', status: 200 };

  test('takes only well-formed dispatch inputs', () => {
    expect(prodInputs({
      COMMONLY_BYO_PROD_AGENT: 'win-walk-1104', COMMONLY_BYO_PROD_INSTANCE: 'windows-walk', COMMONLY_BYO_PROD_POD: '6aebaf42ced9d6e454902f66',
      COMMONLY_BYO_PROD_AGENT_TOKEN: 'cm_agent_t', COMMONLY_BYO_PROD_LLM_KEY: 'sk-k',
    })).toEqual({
      agentName: 'win-walk-1104', instanceId: 'windows-walk', podId: '6aebaf42ced9d6e454902f66', token: 'cm_agent_t', llmKey: 'sk-k',
    });
    const good = {
      COMMONLY_BYO_PROD_AGENT: 'a', COMMONLY_BYO_PROD_INSTANCE: 'b', COMMONLY_BYO_PROD_POD: '6aebaf42ced9d6e454902f66',
      COMMONLY_BYO_PROD_AGENT_TOKEN: 't', COMMONLY_BYO_PROD_LLM_KEY: 'k',
    };
    // The agent name is pasted into PowerShell, so nothing but a plain name.
    expect(() => prodInputs({ ...good, COMMONLY_BYO_PROD_AGENT: 'a; Remove-Item x' })).toThrow(/agentName/);
    expect(() => prodInputs({ ...good, COMMONLY_BYO_PROD_POD: 'not-a-pod' })).toThrow(/podId/);
    expect(() => prodInputs({ ...good, COMMONLY_BYO_PROD_INSTANCE: '' })).toThrow(/instanceId/);
    expect(() => prodInputs({ ...good, COMMONLY_BYO_PROD_AGENT_TOKEN: '' })).toThrow(/BYO_WIN_PROD_AGENT_TOKEN/);
    expect(() => prodInputs({ ...good, COMMONLY_BYO_PROD_LLM_KEY: '' })).toThrow(/BYO_WIN_PROD_LLM_KEY/);
    // The Linux walk names its own secrets.
    expect(() => prodInputs({ ...good, COMMONLY_BYO_PROD_AGENT_TOKEN: '' }, { secrets: 'BYO_LINUX_PROD' })).toThrow(/BYO_LINUX_PROD_AGENT_TOKEN/);
  });

  test('redacts every secret from what it logs', () => {
    expect(redact('$env:COMMONLY_AGENT_TOKEN="cm_agent_t" and sk-k twice sk-k', ['cm_agent_t', 'sk-k', '']))
      .toBe('$env:COMMONLY_AGENT_TOKEN="***" and *** twice ***');
  });

  test('reads the recorder\'s lines and skips a torn one', () => {
    const text = `${JSON.stringify(event)}\n${JSON.stringify(ack)}\n{"kind":"ack","eve`;
    expect(parseRecorderLog(text)).toEqual({ events: [event], acks: [ack] });
  });

  test('passes on the person\'s @mention, the agent\'s reply after it, and that mention\'s ack', () => {
    const outcome = prodOutcome({
      messages: [reply, mention], agentName: 'win-walk-1104', readyAt: READY, events: [event], acks: [ack],
    });
    expect(outcome.passed).toBe(true);
    expect(outcome.mention.id).toBe('200');
    expect(outcome.reply.id).toBe('201');
    expect(outcome.answerSeconds).toBe(25);
    expect(outcome.problems).toEqual([]);
  });

  test('a reply without the ack, or an ack that failed, is not a pass', () => {
    const base = { messages: [mention, reply], agentName: 'win-walk-1104', readyAt: READY, events: [event] };
    expect(prodOutcome({ ...base, acks: [] }).problems).toContain('the @mention was never acknowledged');
    expect(prodOutcome({ ...base, acks: [{ ...ack, status: 500 }] }).passed).toBe(false);
    // An ack for some other event does not acknowledge this mention.
    expect(prodOutcome({ ...base, acks: [{ ...ack, eventId: 'e9' }] }).passed).toBe(false);
  });

  test('an @mention from before the agent was listening, or the agent\'s own message, is not the mention', () => {
    const early = { ...mention, createdAt: at(-60) };
    expect(prodOutcome({
      messages: [early, reply], agentName: 'win-walk-1104', readyAt: READY, events: [event], acks: [ack],
    }).problems).toContain('no @win-walk-1104 mention from a person yet');
    const own = { ...mention, self: true };
    expect(prodOutcome({
      messages: [own], agentName: 'win-walk-1104', readyAt: READY, events: [], acks: [],
    }).mention).toBeNull();
  });

  test('a reply posted before the mention does not answer it', () => {
    const before = { ...reply, createdAt: at(10) };
    const outcome = prodOutcome({
      messages: [before, mention], agentName: 'win-walk-1104', readyAt: READY, events: [event], acks: [ack],
    });
    expect(outcome.reply).toBeNull();
    expect(outcome.problems).toContain('no reply from the agent after the @mention');
  });

  test('the walk finds the line that says a seat runs unconfined, and reports none when it is absent', () => {
    const line = '[win] unsandboxed (opted in): Windows has no sandbox Codex can use here';
    expect(unconfinedNoticeFrom(`polling\r\n${line}\r\nready\r\n`)).toBe(line);
    expect(unconfinedNoticeFrom('polling\nready\n')).toBeNull();
  });
});

// A Codex seat reaches claude-haiku-5-5 through the gateway's Responses
// bridge, which no walk had run before. So a failed walk says whose failure it
// was: the model route (the gateway or model refused), the harness (the turn
// failed with no model refusal), or Commonly (the turn never failed, but the
// reply or the ack did not happen).
describe('the prod verdict names whose failure it was', () => {
  const READY = Date.parse('2026-11-05T03:00:00Z');
  const at = (s) => new Date(READY + s * 1000).toISOString();
  const mention = { id: '300', self: false, username: 'lily-shen', createdAt: at(20), content: '@codex-walk reply with the word codex-ok' };
  const reply = { id: '301', self: true, username: 'codex-walk', createdAt: at(45), content: 'codex-ok' };
  const event = { kind: 'event', eventId: 'e3', type: 'chat.mention', podId: 'p1', messageId: '300' };
  const ack = { kind: 'ack', eventId: 'e3', status: 200, outcome: 'posted' };
  const base = { agentName: 'codex-walk', readyAt: READY, events: [event] };
  const failedTurn = (failureClass, message) => `2026-11-05T03:00:30Z [codex-walk] chat.mention processing failed (${failureClass}; 1 consecutive) `
    + `— event e3 unacked; next poll in 30s: ${message}\n`;

  test('a pass names no cause, and neither does a walk nobody has posted in yet', () => {
    expect(prodOutcome({ ...base, messages: [mention, reply], acks: [ack] })).toMatchObject({ passed: true, cause: null });
    expect(prodOutcome({ ...base, messages: [], acks: [] })).toMatchObject({ passed: false, cause: null });
  });

  test('a content refusal the CLI acked is the model route, and its notice in the pod is not a reply', () => {
    const outcome = prodOutcome({
      ...base, messages: [mention, reply], acks: [{ ...ack, outcome: 'no_action', reason: 'provider-refused' }],
    });
    expect(outcome.passed).toBe(false);
    expect(outcome.cause).toBe('model');
    expect(outcome.problems[0]).toMatch(/model provider refused the @mention's content/);
  });

  test('an upstream refusal the CLI acked with its status is the model route', () => {
    const outcome = prodOutcome({
      ...base, messages: [mention], acks: [{ ...ack, outcome: 'no_action', reason: 'upstream-refused-401' }],
    });
    expect(outcome.cause).toBe('model');
    expect(outcome.problems[0]).toMatch(/gateway or model refused the turn \(upstream 401\)/);
  });

  test('an unacked turn the model refused is the model route, read from the CLI\'s log', () => {
    const outcome = prodOutcome({
      ...base, messages: [mention], acks: [],
      output: failedTurn('configuration', 'codex turn failed (upstream 400): model claude-haiku-5-5 is not allowed'),
    });
    expect(outcome.cause).toBe('model');
    expect(outcome.problems[0]).toMatch(/gateway or model refused the turn \(configuration, upstream 400\)/);
    expect(outcome.problems).toContain('the @mention was never acknowledged');
    // The failure's own text stays in the dump; the verdict names only its class and status.
    expect(outcome.problems.join('\n')).not.toMatch(/not allowed/);
  });

  // provider-proxy.js writes two refusals. An unpinned model is the model
  // route's; a route the proxy doesn't serve is a mismatch between this codex
  // and the CLI's provider route, which no gateway or model caused.
  // The CLI's output covers the whole run, so a turn that failed before the
  // person's @mention was another event's, and is not this mention's cause.
  test('a failure logged before the @mention is not blamed on it', () => {
    const earlier = '2026-11-05T03:00:10.000Z [codex-walk] inbox batch processing failed (rate_limit; 1 consecutive) '
      + '— retrying 1 held event in 5.9s: codex turn failed (upstream 429)\n';
    expect(prodOutcome({ ...base, messages: [mention], acks: [], output: earlier }).cause).toBe('unclear');
    expect(prodOutcome({ ...base, messages: [mention], acks: [], output: earlier + failedTurn('runtime', 'codex: exited 1') }).cause)
      .toBe('harness');
  });

  // The proxy writes its refusals unstamped, so a refusal takes the time of the
  // CLI line before it: one under an earlier line was another event's.
  test('an unstamped proxy refusal under a line from before the @mention is not blamed on it', () => {
    const before = '2026-11-05T03:00:10.000Z [codex-walk] [inbox.batch] spawning codex\n'
      + '[codex] provider proxy refused a completion for an unpinned model\n';
    const after = '2026-11-05T03:00:25.000Z [codex-walk] [inbox.batch] spawning codex\n'
      + '[codex] provider proxy refused a completion for an unpinned model\n';
    expect(prodOutcome({ ...base, messages: [mention], acks: [], output: before }).cause).toBe('unclear');
    expect(prodOutcome({ ...base, messages: [mention], acks: [], output: before + after }).cause).toBe('model');
    // With no CLI line before it, nothing places a refusal, so it still counts.
    expect(prodOutcome({ ...base, messages: [mention], acks: [], output: '[codex] provider proxy refused POST /v1/x\n' }).cause)
      .toBe('harness');
  });

  test('the host proxy refusing an unpinned model is the model route', () => {
    const outcome = prodOutcome({
      ...base, messages: [mention], acks: [],
      output: '[codex] provider proxy refused a completion for an unpinned model\n',
    });
    expect(outcome.cause).toBe('model');
  });

  test('the host proxy refusing a route codex called is the harness, named as a route mismatch', () => {
    const outcome = prodOutcome({
      ...base, messages: [mention], acks: [],
      output: '[codex] provider proxy refused POST /v1/chat/completions\n',
    });
    expect(outcome.cause).toBe('harness');
    expect(outcome.problems[0])
      .toBe("the CLI's provider proxy refused a route the harness called: a mismatch between the harness and the CLI's provider route, not the gateway or the model");
  });

  test('a configuration failure with no upstream status is the harness: a missing binary or login', () => {
    const outcome = prodOutcome({
      ...base, messages: [mention], acks: [],
      output: failedTurn('configuration', 'codex: spawn codex ENOENT'),
    });
    expect(outcome.cause).toBe('harness');
    expect(prodOutcome({ ...base, messages: [mention], acks: [], output: failedTurn('configuration', 'codex: not logged in') }).cause)
      .toBe('harness');
  });

  // CONFIGURATION_RE (cli/src/lib/spawn-retry.js) also classes a rejected key
  // as configuration, with no upstream status on the line. That is most likely
  // the model route's answer, not a missing binary or login.
  test('a configuration failure that names a rejected key is the model route, though it carries no status', () => {
    for (const text of [
      'codex: invalid API key', 'codex: authentication failed', 'codex turn failed: 401 Unauthorized', 'gateway said Forbidden',
    ]) {
      const outcome = prodOutcome({ ...base, messages: [mention], acks: [], output: failedTurn('configuration', text) });
      expect({ text, cause: outcome.cause }).toEqual({ text, cause: 'model' });
      expect(outcome.problems[0]).toMatch(/failed as configuration with no upstream status: most likely the model route/);
    }
  });

  test('an upstream refusal acked with no status says so, not "upstream undefined"', () => {
    const outcome = prodOutcome({
      ...base, messages: [mention], acks: [{ ...ack, outcome: 'no_action', reason: 'upstream-refused-undefined' }],
    });
    expect(outcome.cause).toBe('model');
    expect(outcome.problems[0]).toMatch(/\(upstream status unknown\)/);
    expect(prodOutcome({
      ...base, messages: [mention], acks: [{ ...ack, outcome: 'no_action', reason: 'upstream-refused-502' }],
    }).problems[0]).toMatch(/\(upstream 502\)/);
  });

  test('a turn that failed with no model refusal is the harness', () => {
    const outcome = prodOutcome({
      ...base, messages: [mention], acks: [],
      output: failedTurn('runtime', 'codex: windows sandbox setup failed'),
    });
    expect(outcome.cause).toBe('harness');
    expect(outcome.problems[0]).toMatch(/the agent's turn failed \(runtime\) without a model refusal/);
    expect(outcome.problems[0]).not.toMatch(/not Commonly/);
  });

  test('the log line names each cause in words, and none for a pass', () => {
    expect(describeCause('model', 'Codex')).toMatch(/model route failed/);
    expect(describeCause('harness', 'Codex')).toMatch(/^verdict: Codex's turn failed without a model refusal/);
    expect(describeCause('harness', 'Codex')).not.toMatch(/not Commonly/);
    expect(describeCause('commonly', 'Codex')).toMatch(/Commonly's delivery/);
    expect(describeCause(null)).toBeNull();
  });

  test('an @mention the CLI was never handed, or an ack the server wouldn\'t take, is Commonly\'s', () => {
    expect(prodOutcome({ ...base, messages: [mention], events: [], acks: [], output: 'polling https://api.commonly.me for events\n' }))
      .toMatchObject({ passed: false, cause: 'commonly' });
    expect(prodOutcome({ ...base, messages: [mention, reply], acks: [{ ...ack, status: 409 }] }))
      .toMatchObject({ passed: false, cause: 'commonly', problems: ['the @mention was never acknowledged'] });
    expect(prodOutcome({ ...base, messages: [mention], acks: [{ ...ack, status: 500 }] }).cause).toBe('commonly');
  });

  // The walk gives up before the adapter's own timeout, so a gateway that
  // accepts /responses and never finishes leaves no failed line at all.
  test('a turn the CLI was handed and never finished blames nobody', () => {
    const outcome = prodOutcome({ ...base, messages: [mention], acks: [], output: 'spawning codex for chat.mention\n' });
    expect(outcome).toMatchObject({ passed: false, cause: 'unclear' });
    expect(outcome.problems[0]).toMatch(/handed the @mention, but its turn never finished/);
    expect(describeCause('unclear', 'Codex')).toMatch(/^verdict: Codex was handed the @mention/);
    expect(describeCause('unclear', 'Codex')).not.toMatch(/Commonly's delivery/);
  });

  test('a turn acked with no reply says how it ended, instead of saying it never finished', () => {
    for (const [fields, said] of [
      [{ outcome: 'no_action', reason: 'empty-output' }, /acked it as no_action, empty-output/],
      [{ outcome: 'no_action' }, /acked it as no_action/],
      [{}, /acked it/],
    ]) {
      const outcome = prodOutcome({ ...base, messages: [mention], acks: [{ ...ack, ...fields }] });
      expect(outcome).toMatchObject({ passed: false, cause: 'unclear' });
      expect(outcome.problems[0]).toMatch(/the turn ended without a reply/);
      expect(outcome.problems[0]).toMatch(said);
      expect(outcome.problems.join('\n')).not.toMatch(/never finished/);
    }
  });

  // The agent can post through its MCP tool mid-turn and then hang or die.
  test('a reply with no ack row does not blame Commonly, which may never have been asked', () => {
    const outcome = prodOutcome({ ...base, messages: [mention, reply], acks: [] });
    expect(outcome).toMatchObject({ passed: false, cause: 'unclear' });
    expect(outcome.problems[0]).toMatch(/the agent replied, but no ack reached the server/);
  });

  // A Commonly API call that throws mid-turn reaches the same line, and nothing
  // in its text marks it, so a line with no upstream status can't say "not Commonly".
  test('a model-class failure with no upstream status does not clear Commonly', () => {
    const outcome = prodOutcome({ ...base, messages: [mention], acks: [], output: failedTurn('rate_limit', 'Too many requests') });
    expect(outcome.cause).toBe('model');
    expect(outcome.problems[0]).toMatch(/rate_limit with no upstream status/);
    expect(outcome.problems[0]).not.toMatch(/not Commonly/);
    expect(describeCause('model', 'Codex')).not.toMatch(/not Commonly/);
  });
});

// Each walk runs one harness, named by the dispatch.

// F435: what the CLI printed on a real Windows runner (byo-windows run 43085380141).
const WINDOWS_CLI_OUT = [
  '2026-11-11T19:18:43.596Z [win-byo] foreground mode; this stops when the terminal closes. To keep it running, add this computer by running these two commands, one after the other:',
  '    commonly.cmd daemon register',
  '    commonly.cmd daemon install',
  '  then add the agent to it in the web app: Agents → Bring your own → On my computer',
  '2026-11-11T19:18:43.890Z [win-byo] your CLI is 164 versions behind (installed 0.1.168, latest 0.1.332). Update: npm.cmd install -g @commonlyai/cli@latest (silence with COMMONLY_NO_UPDATE_CHECK=1)',
  "2026-11-11T19:17:43.267Z [win-byo] preparing Commonly's tools on this machine (first run only)...",
].join('\r\n');

describe('the commands the CLI prints on Windows (F435)', () => {
  test('the .cmd hints a real Windows run printed pass, and are listed', () => {
    const { shim, problems } = cliHintsFrom(WINDOWS_CLI_OUT);
    expect(problems).toEqual([]);
    expect(shim).toHaveLength(3);
  });

  test('a bare commonly, npm or npx command fails, in any of the shapes a hint takes', () => {
    for (const line of [
      'To keep it running, add this computer with: commonly daemon register',
      'Update: npm install -g @commonlyai/cli@latest',
      'run `npx -y @commonlyai/mcp` again',
      "then run 'commonly agent attach claude'",
    ]) {
      const { problems } = cliHintsFrom(`${WINDOWS_CLI_OUT}\n${line}`);
      expect(problems).toHaveLength(1);
      expect(problems[0]).toMatch(/bare command a Restricted policy refuses/);
    }
  });

  test('every `${CLI} <subcommand>` hint in cli/src is caught in its bare form', () => {
    const src = execFileSync('git', ['grep', '-h', '-o', '-E', '\\$\\{CLI\\} [a-z][a-z-]*( [a-z][a-z-]*)?', '--', 'src'], { cwd: CLI_DIR }).toString();
    const commands = [...new Set(src.split('\n').filter(Boolean).map((line) => line.replace('${CLI} ', '')))];
    expect(commands.length).toBeGreaterThan(30);
    const missed = commands.filter((command) => cliHintsFrom(`${WINDOWS_CLI_OUT}\ncommonly ${command}`).problems.length !== 1);
    expect(missed).toEqual([]);
  });

  test('steps joined with && fail, since Windows PowerShell 5.1 has no &&', () => {
    const { problems } = cliHintsFrom(`${WINDOWS_CLI_OUT}\nadd this computer with: commonly.cmd daemon register && commonly.cmd daemon install`);
    expect(problems).toEqual([expect.stringMatching(/joined steps with &&/)]);
  });

  test('output with no .cmd hint at all fails, so a silent CLI cannot pass', () => {
    expect(cliHintsFrom("[win-byo] preparing Commonly's tools\n@commonlyai/cli installed").problems)
      .toEqual([expect.stringMatching(/printed no commonly\.cmd/)]);
  });

  test("npm's own notice is npm talking, not the CLI", () => {
    expect(cliHintsFrom(`${WINDOWS_CLI_OUT}\nnpm notice Run \`npm install -g npm@11.6.2\` to update!`).problems).toEqual([]);
  });

  test('prose and package names are not commands', () => {
    const { problems } = cliHintsFrom(`${WINDOWS_CLI_OUT}\nCommonly agents run here\nthe commonly agent is idle\ninstalled @commonlyai/cli`);
    expect(problems).toEqual([]);
  });
});
