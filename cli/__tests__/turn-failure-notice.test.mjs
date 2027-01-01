import { adapterFailure } from '../src/lib/upstream-refusal.js';
import { classifySpawnFailure, SPAWN_FAILURE_CLASS } from '../src/lib/spawn-retry.js';
import { PUBLIC_MCP_NOT_READY_CODE, PUBLIC_TOOL_FAILED_CODE } from '../src/lib/public-tool-error.js';
import { TOOL_FOLDER_CODE } from '../src/lib/missing-harness.js';
import { publicMcpUnavailableError } from '../src/lib/mcp-home.js';
import { publicCodexVersionError } from '../src/lib/adapters/tested-version.js';
import {
  MEASURED_CODEX_VERSIONS, PUBLIC_CODEX_TOOLS_CODE, publicCodexToolsError,
} from '../src/lib/adapters/codex-tool-probe.js';
import { claudeFailureTail } from '../src/lib/adapters/claude.js';
import { claimReleaseFor } from '../src/lib/claim-outcome.js';
import {
  CLAUDE_SIGNED_OUT_FIX,
  CLAUDE_SIGNED_OUT_NOTICE,
  CLAUDE_SIGNED_OUT_READ_ONLY_FIX,
  CLAUDE_SIGNED_OUT_READ_ONLY_NOTICE,
  CLAUDE_TERMS_FIX,
  CLAUDE_TERMS_NOTICE,
  CODEX_TOOLS_NOTICE,
  codexUntestedNotice,
  HOME_FOLDER_NOTICE,
  LOGIN_NOTICE,
  OUT_OF_ALLOWANCE_NOTICE,
  TOOL_FOLDER_NOTICE,
  TOOLS_UNAVAILABLE_NOTICE,
  UNRECOGNISED_FAILURE_NOTICE,
  UNRECOGNISED_FAILURES_BEFORE_NOTICE,
  WONT_START_NOTICE,
  CANT_ANSWER_NOTICE_WINDOW_MS,
  CANT_ANSWER_REPEAT_MIN_MS,
  cantAnswerNotice,
  cantAnswerNoticeDue,
  newestMessageAt,
  seenBoundaryOf,
  claudeSetupFault,
  claudeSignedOutResult,
  codexVersionNotice,
  isClaudeSignedOut,
  spawnFailureReason,
  toolsWaitNoticeDue,
} from '../src/lib/turn-failure-notice.js';

const causeOf = (error) => cantAnswerNotice(error)?.cause ?? null;

describe('cantAnswerNotice', () => {
  describe('a key or login that failed, in wordings seats have logged', () => {
    test.each([
      ['an expired gateway key, walked on prod', adapterFailure('codex turn failed', 'unexpected status 401 Unauthorized: Authentication Error - Expired Key. Key Expiry time 2026-11-06')],
      ['a missing bearer', adapterFailure('codex turn failed', 'Error running remote compact task: unexpected status 401 Unauthorized: Missing bearer or basic authentication in header')],
      ['a ChatGPT workspace', new Error('codex turn failed: workspace routing discovery unauthorized (401)')],
      ['an unscoped key', new Error('claude exited with code 1: x | API Error: 400 This API key is not scoped to a workspace')],
      ['pi with a status it printed', new Error('pi exited 1: 401 {"error":"unauthorized"}')],
      ['pi with a refused route', new Error('upstream refused 401: invalid key')],
      ['a login the wrapper refused', new Error('the Claude login on this machine expires in 3 min, before this turn could end.')],
      ['a Linux workspace seat with no token of its own (F661)', new Error('workspace Claude agents on Linux need your own Claude token or an API key: run `claude setup-token` in your own terminal on this machine and set CLAUDE_CODE_OAUTH_TOKEN to it in the agent\'s environment, or set ANTHROPIC_API_KEY.')],
      ['a Linux daemon workspace seat (F661)', new Error('workspace Claude agents on Linux need your own Claude token or an API key, and this agent runs under the background daemon, which carries neither.')],
      ['a Linux public seat with no key (F661)', new Error('public Claude agents on Linux need ANTHROPIC_API_KEY in the agent\'s environment.')],
    ])('%s', (_name, error) => {
      expect(cantAnswerNotice(error)?.text).toBe(LOGIN_NOTICE);
    });
  });

  // F436: Claude Code's own wording when no one is signed in on the computer.
  // The line names that fix, not "the key or login".
  describe('Claude Code signed out on the computer', () => {
    test.each([
      ['as Claude Code prints it', 'claude exited with code 1: Not logged in · Please run /login'],
      ['after a stderr line', 'claude exited with code 1: ⚠ connectors are disabled | Not logged in · Please run /login'],
      ['with the Seatbelt seat\'s own hint after it', 'claude exited with code 1: Not logged in · Please run /login. Sign in with `claude` in your own terminal on this Mac, or run the agent with ANTHROPIC_API_KEY set (`commonly agent run` from a shell that has it; the background daemon does not carry it)'],
    ])('%s', (_name, message) => {
      const error = new Error(message);
      expect(cantAnswerNotice(error)).toEqual({ cause: 'claude-signed-out', text: CLAUDE_SIGNED_OUT_NOTICE });
      expect(isClaudeSignedOut(error)).toBe(true);
    });

    test('the line names signing in to Claude Code on that computer', () => {
      expect(CLAUDE_SIGNED_OUT_NOTICE).toContain('Claude Code isn’t signed in on the computer I run on');
      expect(CLAUDE_SIGNED_OUT_NOTICE).toContain('sign in');
      expect(CLAUDE_SIGNED_OUT_NOTICE).not.toMatch(/\/login|key/);
    });

    // The signed-out match acks a message unanswered, so only the claude
    // adapter's own exit line counts. Elsewhere the words keep the login line.
    test.each([
      ['another adapter', 'codex turn failed: Not logged in · Please run /login'],
      ['a line that is not the exit line', 'inbox batch processing failed: tool said: Not logged in · Please run /login'],
      ['a later line of the tail', 'claude exited with code 1: boom\nNot logged in · Please run /login'],
    ])('%s quoting the words is not Claude Code signing out', (_name, message) => {
      expect(isClaudeSignedOut(new Error(message))).toBe(false);
    });

    test('a key or route refusal is not a sign-in', () => {
      expect(isClaudeSignedOut(adapterFailure('codex turn failed', 'unexpected status 401 Unauthorized'))).toBe(false);
      expect(isClaudeSignedOut(new Error('claude exited with code 1: You\'ve hit your weekly limit · resets Nov 3 at 5pm'))).toBe(false);
    });

    test('a tool quoting the wording on a public seat is not this seat signing out', () => {
      const message = 'public seat withheld this turn\'s reply: tool failed (x: Not logged in · Please run /login)';
      expect(isClaudeSignedOut(Object.assign(new Error(message), { code: PUBLIC_TOOL_FAILED_CODE }))).toBe(false);
    });

    test('the turn is acked as an error and handed on, not completed', () => {
      // A person's broadcast goes to another listener, a direct mention closes as refused.
      const broadcast = { type: 'message.posted', payload: { senderIsHuman: true } };
      expect(claimReleaseFor(broadcast, claudeSignedOutResult())).toEqual({ outcome: 'refused', reason: 'delivery-refused' });
      expect(claimReleaseFor({ type: 'chat.mention' }, claudeSignedOutResult()).outcome).toBe('refused');
      expect(claudeSignedOutResult()).toEqual({
        outcome: 'error',
        refused: { reason: 'delivery-refused' },
        reason: 'claude-signed-out',
        details: { failureClass: 'configuration' },
      });
    });
  });

  test.each([
    ['a seat with no CLI', new Error('spawn claude ENOENT')],
    // F262: resolveLaunch's refusal on Windows, for a missing CLI and for one only a shell can run.
    ['a Windows seat with no CLI', new Error('cannot launch codex on Windows without a shell: codex was not found on PATH (searched .COM, .EXE)')],
    ['a Windows seat whose CLI is a shell script', new Error('cannot launch codex on Windows without a shell: C:\\npm\\codex.ps1 is first on PATH, and a .ps1 file can only run through a shell')],
    ['a seat with no provider key', new Error('pi adapter: LITELLM_API_KEY is not set — the seat\'s environment must carry the provider key')],
  ])('%s says it would not start', (_name, error) => {
    expect(cantAnswerNotice(error)?.text).toBe(WONT_START_NOTICE);
  });

  describe('an allowance used up, in wordings seats have logged', () => {
    test.each([
      ['claude, session', "claude exited with code 1: You've hit your session limit · resets 3:00am (America/Los_Angeles)"],
      ['claude, weekly', "claude exited with code 1: You've hit your weekly limit · resets Nov 3 at 5pm (America/Los_Angeles)"],
      ['claude, a curly apostrophe', 'claude exited with code 1: You’ve hit your weekly limit · resets Nov 3 at 5pm'],
      ['claude, behind another message', "claude exited with code 1: Prompt is too long · automatic compaction failed: You've hit your weekly limit · resets Oct 3 at 5pm"],
      ['claude, a model', "claude exited with code 1: You've reached your Fable 5 limit"],
      ['codex, ChatGPT login', "codex turn failed: You've hit your usage limit. Visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at 3:01 PM."],
      ['codex, workspace', 'codex turn failed: Your workspace is out of credits. Add credits to continue.'],
      ['a gateway key, walked on prod', 'codex turn failed (upstream 422): unexpected status 422 Unprocessable Entity: Budget has been exceeded! Key=walk (sk-...abcd) Current cost: 0.0154, Max budget: 5e-05'],
      ['a gateway model group, as our config words it', 'codex turn failed (upstream 429): unexpected status 429: crossed budget'],
      ['pi, on a refused route', 'upstream refused 429: Budget has been exceeded! Current cost: 12.34, Max budget: 10.00'],
    ])('%s', (_name, message) => {
      expect(cantAnswerNotice(new Error(message))?.text).toBe(OUT_OF_ALLOWANCE_NOTICE);
    });
  });

  describe('a model\'s allowance used up, with a rate-limit code beside it', () => {
    const body = (message) => `API Error: 429 ${JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message } })}`;
    const claudeSaid = (text) => cantAnswerNotice(adapterFailure('claude', text, { exitCode: 1 }));

    test.each([
      ['in the body', body("You've reached your Fable 5 limit")],
      ['in a body broken off before its end', body("You've reached your Fable 5 limit").slice(0, -3)],
      ['in front of the sentence', "rate_limit_error: You've reached your Fable 5 limit"],
      ['after the sentence', "You've reached your Haiku 4.5 limit (rate_limit_error)"],
      ['in an OpenAI body', 'API Error: 429 {"error":{"message":"You\'ve hit your gpt-5.4 limit","code":"rate_limit_exceeded"}}'],
      ['in an OpenAI body with the code first', 'API Error: 429 {"error":{"code":"rate_limit_exceeded","message":"You\'ve reached your gpt-5 limit"}}'],
      ['in a body with spaces', 'API Error: 429 { "error": { "message": "You\'ve reached your gpt-5 limit", "code": "rate_limit_exceeded" } }'],
      ['after the vendor\'s credit wording', "Your workspace is out of credits. You've reached your gpt-5 limit (rate_limit_exceeded)"],
      ['after a stderr line', "a warning | You've reached your Fable 5 limit (rate_limit_error)"],
    ])('%s: the person hears that the allowance is used up', (_where, text) => {
      expect(claudeSaid(text)?.text).toBe(OUT_OF_ALLOWANCE_NOTICE);
    });

    test.each([
      ['an API limit', body("You've hit your API limit")],
      ['a rate limit', body("You've hit your rate limit")],
      ['a sentence after a test name', "FAIL a.js: You've reached your Fable 5 limit (rate_limit_error)"],
      ['a code and a sentence after a test name', "FAIL a.js: rate_limit_error: You've reached your Fable 5 limit"],
      ['a sentence after a test name, with the code in a separate event', `FAIL a.js: You've reached your Fable 5 limit | ${JSON.stringify({ type: 'error', error: { type: 'rate_limit_error' } })}`],
      ['a sentence outside the error object', `API Error: 429 {"error":{"message":"no","code":"rate_limit_exceeded"},"metadata":{"message":"You've reached your gpt-5 limit"}}`],
      ['a body after a test name', `FAIL a.js: ${body("You've reached your Fable 5 limit")}`],
    ])('%s posts nothing', (_name, text) => {
      expect(claudeSaid(text)).toBeNull();
    });
  });

  // The vendors' own text, not a guess at it (F235). Sources are in the comment
  // on OUT_OF_ALLOWANCE_WORDINGS. An API key's owner is whoever runs the seat, so
  // the allowance line's "whoever runs me needs to add more" is the right fix.
  describe('an API key out of credit, in the vendors\' published wordings', () => {
    const OPENAI_SENTENCE = 'You exceeded your current quota, please check your plan and billing details.';
    const ANTHROPIC_SENTENCE = 'Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.';
    const openaiBody = JSON.stringify({ error: { message: OPENAI_SENTENCE, type: 'insufficient_quota', param: null, code: 'insufficient_quota' } });
    const anthropicBody = JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: ANTHROPIC_SENTENCE }, request_id: 'req_1' });

    test.each([
      ['OpenAI\'s sentence, a body the reader reduced', adapterFailure('pi', `429: ${openaiBody}`, { exitCode: 1 })],
      ['OpenAI\'s sentence, on a refused route', new Error(`upstream refused 429: ${OPENAI_SENTENCE}`)],
      ['the Codex CLI\'s rewording, which every billing code becomes', adapterFailure('codex turn failed', 'Quota exceeded. Check your plan and billing details.')],
      ['the type in a body kept whole', new Error('codex turn failed (upstream 429): unexpected status 429: {"error":{"message":"no","type":"insufficient_quota"}}')],
      ['the code in a body kept whole', new Error('codex turn failed (upstream 429): unexpected status 429: {"error":{"message":"no","code":"credit_balance_exhausted"}}')],
      ['the type before a reason phrase', new Error('codex turn failed (upstream 429): unexpected status 429 Too Many Requests: {"error":{"type":"insufficient_quota"}}')],
      ['a compact task, as codex wraps one', new Error('codex turn failed: Error running remote compact task: Quota exceeded. Check your plan and billing details.')],
      ['the code after a status', new Error('codex exited with code 1: 429 insufficient_quota')],
      ['the code leading the text', new Error('opencode turn failed: credit_balance_exhausted: add credits')],
      ['the code in a Python client\'s repr', new Error("Hermes exited with code 1: Error code: 429 - {'error': {'message': 'no', 'code': 'insufficient_quota'}}")],
      ['a compact task that kept its status', new Error('codex turn failed: Error running remote compact task: unexpected status 429: Quota exceeded. Check your plan and billing details.')],
      ['goose', new Error('goose exited with code 1: Credit balance is too low')],
      ['qwen', new Error('qwen exited with code 1: insufficient_quota')],
      ['dsh', new Error('dsh exited with code 1: insufficient_quota')],
      ['pi, in its own exit line', new Error('pi exited 1: Your credit balance is too low to access the Anthropic API.')],
      ['Anthropic\'s sentence, a body the reader reduced', adapterFailure('claude', `400: ${anthropicBody}`, { exitCode: 1 })],
      ['Anthropic\'s sentence, a bare body', adapterFailure('claude', anthropicBody, { exitCode: 1 })],
      ['Anthropic\'s sentence, on a refused route', new Error(`upstream refused 400: ${ANTHROPIC_SENTENCE}`)],
      ['Anthropic\'s sentence, as claude prints a body', new Error(`claude exited with code 1: API Error: 400 ${anthropicBody}`)],
      ['Claude Code, the errors page', new Error('claude exited with code 1: Credit balance is too low')],
      ['Claude Code, the credits page', new Error('claude exited with code 1: Credit balance too low · Add funds: https://platform.claude.com/settings/billing')],
      ['Claude Code, after a stderr line', new Error('claude exited with code 1: ⚠ a warning | Credit balance is too low')],
      ['Claude Code, a failed turn at exit 0', adapterFailure('claude', 'Credit balance is too low')],
      ['Claude Code, before a stdout line', new Error('claude exited with code 1: Credit balance is too low | a stdout line')],
      ['Claude Code, before a second line', new Error('claude exited with code 1: Credit balance is too low\nsecond line')],
      ['Claude Code, before a crashed turn\'s tail', new Error('claude exited with code 1: Credit balance is too low\n{"type":"assistant","text":"hi"}')],
      ['Codex\'s rewording, after stderr', new Error('codex exited with code 1: a warning | Quota exceeded. Check your plan and billing details.')],
      ['the code after stderr', new Error('codex exited with code 1: a warning | insufficient_quota')],
      ['the code after a label', new Error('codex turn failed: insufficient_quota')],
      // F320: pi's refused turn at exit 0, as the adapter writes it.
      ['OpenAI\'s sentence, a refused pi turn that exited 0', adapterFailure('pi', `upstream refused 429: ${OPENAI_SENTENCE}`, { exitCode: 0 })],
      ['Anthropic\'s sentence, a refused pi turn that exited 0', new Error(`pi exited with code 0: upstream refused 400: ${ANTHROPIC_SENTENCE}`)],
    ])('%s', (_name, error) => {
      expect(classifySpawnFailure(error)).toBe(SPAWN_FAILURE_CLASS.QUOTA);
      expect(cantAnswerNotice(error)?.text).toBe(OUT_OF_ALLOWANCE_NOTICE);
    });

    // A failed turn's stderr is in the message, and it can hold anything a seat
    // working on billing code printed. Only the adapter's own label or the
    // stderr | stdout join opens a wording. Each stays QUOTA for its backoff.
    test.each([
      ['a code named in passing', 'claude exited with code 1: the test expects insufficient_quota here'],
      ['a code a test compared', 'claude exited with code 1: assert code == "insufficient_quota"'],
      ['a test name after a transport', 'codex turn failed: unexpected status 429: FAIL a.js: Credit balance is too low'],
      ['a longer identifier in a body', 'codex turn failed: unexpected status 429: {"error":{"code":"insufficient_quota_x"}}'],
      ['a code beside the error object', 'codex turn failed: unexpected status 429: {"error":{"message":"no"},"metadata":{"code":"insufficient_quota"}}'],
      ['a body that ended before the code', 'codex turn failed: unexpected status 429: {"error":{"code":"x"}}\n"code":"insufficient_quota"'],
      ['another key in a body shape', 'codex turn failed: unexpected status 429: {"error":{"name":"insufficient_quota"}}'],
      ['a longer identifier', 'claude exited with code 1: 429 insufficient_quota_handler failed'],
      ['the credit words in a sentence', 'claude exited with code 1: warn when the credit balance is too low'],
      ['the Claude Code words mid-sentence', 'claude exited with code 1: show Credit balance is too low in the banner'],
      ['the Claude Code words closing a sentence', 'claude exited with code 1: show Credit balance is too low'],
      ['the Claude Code words as another identifier', 'claude exited with code 1: Credit balance is too lowercase'],
      ['Anthropic\'s billing type, which names no empty balance', 'claude exited with code 1: API Error: 402 billing_error'],
      ['a bare quota word', 'codex turn failed: quota exceeded'],
      ['an assertion', 'claude exited with code 1: AssertionError: insufficient_quota'],
      ['a test comparing a status', 'claude exited with code 1: expected 429 insufficient_quota, got 200'],
      ['a test name', 'claude exited with code 1: FAIL billing.test.js: Credit balance is too low'],
      ['a fixture', 'claude exited with code 1: fixture {"error":{"code":"insufficient_quota"}}'],
      ['a body shape after a test name', 'claude exited with code 1: FAIL a.js: {"error":{"code":"insufficient_quota"}}'],
      ['a mock', 'claude exited with code 1: error: Quota exceeded. Check your plan and billing details (mock)'],
      ['the OpenAI sentence after a test name', 'claude exited with code 1: FAIL a.js: You exceeded your current quota, please check your plan and billing details.'],
      ['the Anthropic sentence after a test name', 'claude exited with code 1: FAIL a.js: Your credit balance is too low to access the Anthropic API.'],
      ['a model\'s words', 'claude exited with code 1: Here is the banner text: Credit balance is too low'],
      ['a line with no adapter label', 'AssertionError: insufficient_quota'],
      ['a label inside a line', 'claude exited with code 1: see claude: Credit balance is too low'],
      ['a body with the code outside its error object', 'claude exited with code 1: 429 {"code":"insufficient_quota"}'],
      ['the Codex sentence, lower case', 'codex turn failed: quota exceeded. check your plan and billing details.'],
      ['the Codex sentence mid-sentence', 'claude exited with code 1: print Quota exceeded. Check your plan and billing details.'],
      ['the OpenAI sentence, lower case', 'codex turn failed: you exceeded your current quota, please check your plan and billing details'],
      ['the Anthropic sentence, lower case', 'claude exited with code 1: your credit balance is too low to access the anthropic api'],
      ['the Claude Code words, lower case', 'claude exited with code 1: credit balance is too low'],
      ['a code in capitals', 'codex turn failed: INSUFFICIENT_QUOTA'],
      ['a test name after a refused pi turn', 'pi exited with code 0: upstream refused 429: FAIL a.js: You exceeded your current quota, please check your plan and billing details.'],
    ])('%s posts nothing and keeps its backoff', (_name, message) => {
      expect(classifySpawnFailure(new Error(message))).toBe(SPAWN_FAILURE_CLASS.QUOTA);
      expect(cantAnswerNotice(new Error(message))).toBeNull();
    });

    describe.each([
      ['insufficient_quota', '429 insufficient_quota'],
      ['credit_balance_exhausted', '429 credit_balance_exhausted'],
      ['the OpenAI sentence', OPENAI_SENTENCE],
      ['the Codex sentence', 'Quota exceeded. Check your plan and billing details.'],
      ['the Anthropic sentence', ANTHROPIC_SENTENCE],
      ['the Claude Code wording', 'Credit balance is too low'],
    ])('a tool result quoting %s', (_name, words) => {
      const toolResult = JSON.stringify({
        type: 'user',
        message: { content: [{ type: 'tool_result', content: `HTTP 429: ${words}` }] },
      });

      test.each([
        ['with nothing on stderr', `claude exited with code 1: ${toolResult}`],
        ['after a plain first line', `claude exited with code 1: warn\n${toolResult}`],
        ['after stderr', `claude exited with code 1: warn | ${toolResult}`],
      ])('posts nothing %s', (_where, message) => {
        expect(cantAnswerNotice(new Error(message))).toBeNull();
      });

      test('posts nothing from a public seat, whose withheld turn quotes the tool', () => {
        const error = Object.assign(new Error(`public seat withheld this turn's reply: ${words}`), { code: PUBLIC_TOOL_FAILED_CODE });
        expect(cantAnswerNotice(error)).toBeNull();
      });
    });
  });

  // F235: a crashed turn's stream goes through the real tail and the real
  // adapterFailure. A tool result can carry `| 429: ` inside its JSON, and the
  // status scan used to cut the body there, past the `{"type":` the notice cuts on.
  describe('a crashed claude turn whose tool output carries the words', () => {
    const toolLine = (content) => JSON.stringify({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 't1', content }] },
    });
    const assistantLine = (text) => JSON.stringify({
      type: 'assistant',
      message: { content: [{ type: 'text', text }] },
    });
    const crashed = ({ stderr = '', stdout }) => adapterFailure(
      'claude',
      [stderr, claudeFailureTail(stdout)].filter(Boolean).join(' | '),
      { exitCode: 1 },
    );

    describe.each([
      ['the OpenAI sentence', 'req_1 | 429: You exceeded your current quota, please check your plan and billing details.'],
      ['the Anthropic sentence', 'req_1 | 400: Your credit balance is too low to access the Anthropic API'],
      ['the code', 'req_1 | 429: insufficient_quota'],
      ['a 402', 'req_1 | 402: Credit balance is too low'],
      ['the older out of credits', 'req_1 | 429: Your workspace is out of credits.'],
      ['the gateway budget', 'req_1 | 422: Budget has been exceeded!'],
      ['the possessive limit', "req_1 | 429: You've hit your weekly limit"],
    ])('%s', (_name, words) => {
      test.each([
        ['with no result event', () => ({ stdout: toolLine(words) })],
        ['after an assistant line', () => ({ stdout: [assistantLine('checking'), toolLine(words)].join('\n') })],
        ['in the assistant line', () => ({ stdout: assistantLine(words) })],
        ['with an error_max_turns result and no text', () => ({
          stdout: [toolLine(words), '{"type":"result","subtype":"error_max_turns","is_error":true}'].join('\n'),
        })],
        ['after stderr', () => ({ stderr: 'a warning', stdout: toolLine(words) })],
        ['on a line the crash tore', () => ({ stdout: toolLine(words).slice(0, -6) })],
        ['in a result that was not an error', () => ({
          stdout: JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: words }),
        })],
      ])('posts nothing and names no status %s', (_where, shape) => {
        const error = crashed(shape());
        expect(error.status).toBeUndefined();
        expect(cantAnswerNotice(error)).toBeNull();
      });
    });

    test('a result flagged is_error at a non-zero exit is the CLI\'s own text, and posts', () => {
      const stdout = '{"type":"result","subtype":"success","is_error":true,"result":"Credit balance is too low"}';
      expect(cantAnswerNotice(crashed({ stdout }))?.text).toBe(OUT_OF_ALLOWANCE_NOTICE);
    });

    test('a finished answer that opens with the words, at a non-zero exit, posts nothing', () => {
      const stdout = '{"type":"result","subtype":"success","is_error":false,"result":"Credit balance is too low"}';
      expect(cantAnswerNotice(crashed({ stdout }))).toBeNull();
    });
  });

  // A code only the keep-list saw. providerCode can come from a tool's JSON, so
  // neither the class nor the line reads it.
  test('credit_balance_exhausted in a reduced body stays a throttle, with no line', () => {
    const error = adapterFailure('codex turn failed', '429: {"error":{"message":"x","code":"credit_balance_exhausted"}}');
    expect(error.providerCode).toBe('credit_balance_exhausted');
    expect(classifySpawnFailure(error)).toBe(SPAWN_FAILURE_CLASS.RATE_LIMIT);
    expect(cantAnswerNotice(error)).toBeNull();
  });

  // Each of these once read as a key or install problem, or could have. Before
  // this line existed a wrong match cost a slower retry. Now it tells a person
  // something untrue.
  test.each([
    ['a panic at line 401', 'codex exited with code 101: thread panicked at src/client.rs:401:12'],
    ['a stack frame at line 401', 'claude exited with code 1: at run (/app/dist/a.js:401:9)'],
    ['a process id', 'codex exited with code 137: killed process 401'],
    ['a server error that mentions one', 'codex turn failed (upstream 503): last status 401'],
    ['a route that wants a login', 'request failed with status 403: Authentication required for this route'],
    ['a tool that is missing', 'claude exited with code 1: gh: command not found'],
    ['a file that is missing', "claude exited with code 1: ENOENT: no such file or directory, open '/x/y/config.toml'"],
    ['the model saying it', 'claude exited with code 1: The upstream returned 401 Unauthorized earlier'],
    ['a rate limit', 'unexpected status 429 Too Many Requests'],
    ['a rate limit worded as possessive', "you've hit your rate limit"],
    ['a word that only sets a backoff', 'claude exited with code 1: see the billing module'],
    ['a prompt that is too long', 'claude exited with code 1: Prompt is too long'],
    ['a crash', 'codex exited with code 1:'],
    ['a bare 403', 'request failed with status 403'],
  ])('%s posts nothing', (_name, message) => {
    expect(cantAnswerNotice(new Error(message))).toBeNull();
  });

  // Through the real adapterFailure, which labels any "status 401" it finds.
  test.each([
    ['a tool the agent ran', 'codex', 'gh: HTTP 401: Bad credentials'],
    ['curl', 'codex', 'curl: request failed, status 401'],
    ['an MCP server', 'claude', '[mcp commonly] status: 401 on tools/list'],
    ['the model, on a crashed turn', 'claude', 'the request came back with status 401'],
    ['a diff stat', 'claude', '401 files changed'],
  ])('%s posts nothing', (_name, label, tail) => {
    expect(cantAnswerNotice(adapterFailure(label, tail, { exitCode: 1 }))).toBeNull();
  });

  test('the model quoting a failure in a crashed turn\'s tail posts nothing', () => {
    const tail = '{"type":"assistant","text":"Not logged in · Please run /login, and You\'ve hit your weekly limit"}';
    expect(cantAnswerNotice(new Error(`claude exited with code 1: warning | ${tail}`))).toBeNull();
  });

  test.each([
    ['with nothing on stderr', 'claude exited with code 1: {"type":"assistant","text":"out of credits"}'],
    ['after a plain first line', 'claude exited with code 1: warn\n{"type":"assistant","text":"Budget has been exceeded!"}'],
    ['after stderr', 'claude exited with code 1: warn | {"type":"user","text":"refusing a Claude login"}'],
  ])('a crashed turn\'s JSON tail posts nothing %s', (_name, message) => {
    expect(cantAnswerNotice(new Error(message))).toBeNull();
  });

  test('a budget in another sense posts nothing and keeps its backoff', () => {
    expect(cantAnswerNotice(new Error('codex turn failed: thinking budget has been exceeded'))).toBeNull();
  });

  test('a 401 is a 401, whatever else its body says', () => {
    expect(causeOf(adapterFailure('codex turn failed', 'unexpected status 401: quota and billing are fine'))).toBe('login');
  });

  // The login wordings have no class gate, so the code check is all that stands
  // between a tool's quoted refusal and a statement about this seat's key.
  test('a public seat quoting a tool\'s error is not reporting its own key', () => {
    const message = 'public seat withheld this turn\'s reply: tool failed (x: Not logged in · Please run /login)';
    expect(cantAnswerNotice(new Error(message))?.cause).toBe('login');
    expect(cantAnswerNotice(Object.assign(new Error(message), { code: PUBLIC_TOOL_FAILED_CODE }))).toBeNull();
  });

  // F421: tools that never started leave a stranger waiting on an API that
  // still answers, so the pod hears why, whatever the error text quotes.
  test('a public seat whose Commonly tools never started says so, and only that', () => {
    const message = 'public seat withheld this turn\'s reply: Commonly MCP server commonly never reported ready (x: Not logged in · Please run /login)';
    const notice = cantAnswerNotice(Object.assign(new Error(message), { code: PUBLIC_MCP_NOT_READY_CODE }));
    expect(notice).toEqual({ cause: 'tools-unavailable', text: TOOLS_UNAVAILABLE_NOTICE });
    expect(notice.text).not.toMatch(/login|key|commonly/i);
  });

  test('the line never quotes the error, which can carry key material', () => {
    const { text } = cantAnswerNotice(adapterFailure('codex turn failed', 'unexpected status 401 Expired Key sk-walk-abc123'));
    expect(text).not.toContain('sk-');
    expect(text).not.toContain('401');
  });

  test('a budget refusal keeps its key, its alias and its numbers out of the pod', () => {
    const { text } = cantAnswerNotice(new Error('codex turn failed (upstream 422): Budget has been exceeded! Key=walk-budget (sk-...abcd) Current cost: 0.0154, Max budget: 5e-05'));
    ['sk-', 'walk-budget', '0.0154', 'Max budget'].forEach((leak) => expect(text).not.toContain(leak));
  });

  describe('a public seat refused for its Codex version', () => {
    test.each([
      ['an older version', '0.149.1'],
      ['a version it could not read', null],
    ])('%s tells the pod what whoever runs it should do', (_name, found) => {
      const notice = cantAnswerNotice(publicCodexVersionError({ found, required: '0.159.3' }));
      expect(notice.cause).toBe('codex-version');
      expect(notice.text).toBe(codexVersionNotice('0.159.3'));
      expect(notice.text).toContain('Codex 0.159.3 or newer');
      expect(notice.text).toContain('upgrade');
    });

    test('the pod is not told which version the host runs', () => {
      const { text } = cantAnswerNotice(publicCodexVersionError({ found: '0.149.1', required: '0.159.3' }));
      expect(text).not.toContain('0.149.1');
    });

    test('the code decides, so a look-alike error tells nobody', () => {
      expect(cantAnswerNotice(new Error('Upgrade Codex to at least 0.159.3'))).toBeNull();
    });
  });

  // F769: a Codex that offers a public seat a tool nobody measured.
  describe('a public seat refused for a tool its Codex offers', () => {
    test('the pod hears what whoever runs it should do, and not which tool or version', () => {
      const notice = cantAnswerNotice(publicCodexToolsError({ version: '0.190.0', model: 'gpt-5.5', tools: ['web_fetch'] }));
      const works = MEASURED_CODEX_VERSIONS.at(-1);
      expect(notice).toEqual({ cause: 'codex-tools', text: codexUntestedNotice(works) });
      expect(notice.text).toContain(`install Codex ${works}`);
      expect(notice.text).toContain('Updating the Commonly CLI helps only if');
      ['web_fetch', '0.190.0', 'gpt-5.5'].forEach((detail) => expect(notice.text).not.toContain(detail));
    });

    test.each([
      ['a Codex that was tested', { version: MEASURED_CODEX_VERSIONS.at(-1) }],
      ['a microVM, whose Codex comes with the CLI', { version: '0.172.0 (microVM guest)', guest: true }],
    ])('on %s, the pod hears about the model, not another Codex', (_label, fields) => {
      const notice = cantAnswerNotice(publicCodexToolsError({ model: 'gpt-9', tools: ['web_fetch'], ...fields }));
      expect(notice).toEqual({ cause: 'codex-tools', text: CODEX_TOOLS_NOTICE });
      expect(notice.text).toContain('give me another model');
      expect(notice.text).not.toContain('install Codex');
    });

    test('a check that could not read the tools gets no line of its own: it runs again', () => {
      const unread = Object.assign(new Error('could not read which tools Codex offers'), {
        code: PUBLIC_CODEX_TOOLS_CODE, unmeasuredTools: [],
      });
      expect(cantAnswerNotice(unread)).toBeNull();
    });
  });

  // F876: the tool is in a folder an agent can change, so it isn't started.
  describe('a tool that is not started from where it is', () => {
    const refused = (homeFolder) => Object.assign(new Error('Codex (/Users/maya/shop/bin/codex) is in /Users/maya/shop'), {
      code: TOOL_FOLDER_CODE, homeFolder,
    });

    test.each([
      ['in the agent\'s folder', false, 'tool-folder', TOOL_FOLDER_NOTICE, 'install it somewhere else'],
      ['with the whole home folder as the agent\'s', true, 'home-folder', HOME_FOLDER_NOTICE, 'give me a project folder'],
    ])('%s, the pod hears what to do, and no path', (_label, homeFolder, cause, text, fix) => {
      expect(cantAnswerNotice(refused(homeFolder))).toEqual({ cause, text });
      expect(text).toContain(fix);
      expect(text).not.toContain('/');
    });

    test('it waits for a person to change that, and Settings says the tool would not start', () => {
      expect(classifySpawnFailure(refused(false))).toBe(SPAWN_FAILURE_CLASS.CONFIGURATION);
      expect(spawnFailureReason(refused(false))).toBe('wont-start');
      expect(spawnFailureReason(refused(true))).toBe('wont-start');
    });
  });

  test('every line fits one chat message and says what to do', () => {
    [CLAUDE_SIGNED_OUT_NOTICE, CLAUDE_TERMS_NOTICE, LOGIN_NOTICE, WONT_START_NOTICE, OUT_OF_ALLOWANCE_NOTICE, TOOLS_UNAVAILABLE_NOTICE, UNRECOGNISED_FAILURE_NOTICE, codexVersionNotice('0.159.3'), CODEX_TOOLS_NOTICE, codexUntestedNotice('0.180.0'), TOOL_FOLDER_NOTICE, HOME_FOLDER_NOTICE].forEach((line) => {
      expect(line.length).toBeLessThanOrEqual(400);
      expect(line).toMatch(/^I can’t answer right now: /);
      expect(line).toContain('your message again');
    });
  });
});

// F370 rough spot #11: Settings shows why a spawn failed, from a fixed code the
// runner picks. The code is the whole report: no error text leaves the seat.
describe('spawnFailureReason', () => {
  test.each([
    ['Claude Code signed out', new Error('claude exited with code 1: Not logged in · Please run /login'), 'claude-signed-out'],
    ['a refused login', new Error('codex turn failed: workspace routing discovery unauthorized (401)'), 'login'],
    ['a missing binary', new Error('spawn claude ENOENT'), 'wont-start'],
    ['a missing binary on Windows', new Error('cannot launch codex on Windows without a shell: codex was not found on PATH (searched .COM, .EXE)'), 'wont-start'],
    ['a binary that cannot run', adapterFailure('codex', 'permission denied', { exitCode: 126 }), 'wont-start'],
    ['a model the provider will not run', adapterFailure('codex', 'HTTP 404: model is not found'), 'model-unavailable'],
    ['tools that never started', Object.assign(new Error('mcp not ready'), { code: PUBLIC_MCP_NOT_READY_CODE }), 'tools-unavailable'],
    ['tools that aren\'t ready on its computer', publicMcpUnavailableError(['commonly']), 'tools-unavailable'],
    // F873: Windows refuses the start itself; Linux does past 128 KiB in one argument.
    ['a command longer than Windows allows', Object.assign(new Error('spawn ENAMETOOLONG'), { code: 'ENAMETOOLONG', syscall: 'spawn' }), 'prompt-too-long'],
    ['a command longer than Linux allows', Object.assign(new Error('spawn E2BIG'), { code: 'E2BIG', syscall: 'spawn' }), 'prompt-too-long'],
  ])('names %s', (_label, error, reason) => {
    expect(spawnFailureReason(error)).toBe(reason);
  });

  test('a file whose path is too long is not a prompt that is too long', () => {
    const error = Object.assign(new Error('ENAMETOOLONG: name too long, open'), { code: 'ENAMETOOLONG', syscall: 'open' });
    expect(spawnFailureReason(error)).toBeNull();
  });

  // The server tells the person, so the wrapper adds no line of its own.
  test('a prompt that is too long has no line from the wrapper', () => {
    const error = Object.assign(new Error('spawn ENAMETOOLONG'), { code: 'ENAMETOOLONG', syscall: 'spawn' });
    expect(cantAnswerNotice(error)).toBeNull();
  });

  test('names nothing for a cause it does not know, or no error', () => {
    expect(spawnFailureReason(new Error('codex exited with code 1: something odd'))).toBeNull();
    // F694: the server refuses a whole report whose code it doesn't know, so
    // the terms cause stays out of the list until a server that takes it is live.
    expect(spawnFailureReason(new Error("claude exited with code 1: [ACTION REQUIRED] We've updated our Consumer Terms and Privacy Policy. You must run `claude` to review the updated terms."))).toBeNull();
    expect(spawnFailureReason(adapterFailure('codex', 'boom', { exitCode: 2 }))).toBeNull();
    expect(spawnFailureReason(null)).toBeNull();
  });
});

// F689: qq***12 was told once that the seat needed a newer Codex, then wrote
// "retry" and "hello" and heard nothing for the rest of the hour. A person who
// writes again after the line is told again; retries of the same held
// messages, and a burst of messages, are not.
describe('cantAnswerNoticeDue', () => {
  const at = Date.parse('2026-11-30T03:50:24Z');
  const asked = (iso) => ({ createdAt: iso });

  test('a pod never told is due', () => {
    expect(cantAnswerNoticeDue({ lastNoticeAt: NaN, now: at, waiting: [] })).toBe(true);
  });

  test('a person who writes again after the line is told again', () => {
    expect(cantAnswerNoticeDue({
      lastNoticeAt: at, now: Date.parse('2026-11-30T03:55:40Z'), waiting: [asked('2026-11-30T03:49:37Z'), asked('2026-11-30T03:55:38Z')],
    })).toBe(true);
  });

  test('the same held messages retried later are not told again inside the hour', () => {
    expect(cantAnswerNoticeDue({
      lastNoticeAt: at, now: at + 30 * 60 * 1000, waiting: [asked('2026-11-30T03:49:37Z')],
    })).toBe(false);
  });

  test('a burst right after the line waits for the spacing', () => {
    expect(cantAnswerNoticeDue({
      lastNoticeAt: at, now: at + CANT_ANSWER_REPEAT_MIN_MS - 1000, waiting: [asked('2026-11-30T03:50:50Z')],
    })).toBe(false);
  });

  test('past the hour it is due whatever is waiting', () => {
    expect(cantAnswerNoticeDue({ lastNoticeAt: at, now: at + CANT_ANSWER_NOTICE_WINDOW_MS, waiting: [] })).toBe(true);
  });

  test('a notice stamped in the future (a clock moved back) is due', () => {
    expect(cantAnswerNoticeDue({ lastNoticeAt: at + 60_000, now: at, waiting: [] })).toBe(true);
  });

  // A guard that can't read its input lets the line through: one line too many
  // beats a person met with silence. The spacing still holds.
  test('an event with no readable time counts as new once the spacing has passed', () => {
    expect(cantAnswerNoticeDue({ lastNoticeAt: at, now: at + 10 * 60 * 1000, waiting: [{}] })).toBe(true);
    expect(cantAnswerNoticeDue({ lastNoticeAt: at, now: at + 60 * 1000, waiting: [{}] })).toBe(false);
  });

  // The kernel joins a later message to an earlier unanswered mention without
  // changing the row's createdAt.
  test('a message joined to an older event after the line counts as new', () => {
    const joined = (iso) => ({ createdAt: '2026-11-30T03:49:37Z', payload: { coalesced: [{ createdAt: iso }] } });
    const now = at + 10 * 60 * 1000;
    expect(cantAnswerNoticeDue({ lastNoticeAt: at, now, waiting: [joined('2026-11-30T03:55:38Z')] })).toBe(true);
    expect(cantAnswerNoticeDue({ lastNoticeAt: at, now, waiting: [joined('2026-11-30T03:49:50Z')] })).toBe(false);
  });

  // `seenThrough` is the newest message the line was posted over, on the
  // server's clock, so "new" never compares the server's time to the seat's.
  describe('with the newest message the line was posted over', () => {
    const seenThrough = Date.parse('2026-11-30T03:49:37Z');
    const now = at + 10 * 60 * 1000;

    test('a message after it is new, even when the server clock runs behind the seat\'s', () => {
      expect(cantAnswerNoticeDue({ lastNoticeAt: at, seenThrough, now, waiting: [asked('2026-11-30T03:49:58Z')] })).toBe(true);
    });

    test('a reply written while the line was being posted is new', () => {
      expect(cantAnswerNoticeDue({ lastNoticeAt: at, seenThrough, now, waiting: [asked('2026-11-30T03:50:23Z')] })).toBe(true);
    });

    test('the messages the line was posted over are not', () => {
      expect(cantAnswerNoticeDue({
        lastNoticeAt: at, seenThrough, now, waiting: [asked('2026-11-30T03:41:02Z'), asked('2026-11-30T03:49:37Z')],
      })).toBe(false);
    });
  });
});

describe('newestMessageAt', () => {
  test('is the latest of the row, its message and the messages joined to it', () => {
    expect(newestMessageAt({
      createdAt: '2026-11-30T03:49:37Z',
      payload: { createdAt: '2026-11-30T03:49:36Z', coalesced: [{ createdAt: '2026-11-30T03:52:00Z' }, { createdAt: '2026-11-30T03:50:00Z' }] },
    })).toBe(Date.parse('2026-11-30T03:52:00Z'));
  });

  test('is NaN when no time can be read', () => {
    expect(newestMessageAt({ payload: { coalesced: [{}] } })).toBeNaN();
    expect(newestMessageAt(undefined)).toBeNaN();
  });

  // A joined message is one a person wrote after the row. The kernel copies its
  // time from the message's payload, which can lack one; dropping it read the
  // event as old, and the person who wrote again heard nothing.
  test('is NaN when a joined message\'s time can\'t be read, whatever the row says', () => {
    expect(newestMessageAt({ createdAt: '2026-11-30T03:49:37Z', payload: { coalesced: [{ createdAt: 'garbage' }] } })).toBeNaN();
    expect(newestMessageAt({ createdAt: '2026-11-30T03:49:37Z', payload: { coalesced: [{ messageId: 'm2' }] } })).toBeNaN();
  });

  test('so a held row with an unreadable joined message is due, while readable times keep their meaning', () => {
    const at = Date.parse('2026-11-30T03:50:24Z');
    const due = (event) => cantAnswerNoticeDue({
      lastNoticeAt: at, seenThrough: Date.parse('2026-11-30T03:49:37Z'), now: at + 3 * 60 * 1000, waiting: [event],
    });
    const row = (coalesced) => ({ createdAt: '2026-11-30T03:49:37Z', payload: { coalesced } });
    expect(due(row([{ createdAt: 'garbage' }]))).toBe(true);
    expect(due(row([{ createdAt: '2026-11-30T03:49:30Z' }]))).toBe(false);
    expect(due(row([{ createdAt: '2026-11-30T03:51:00Z' }]))).toBe(true);
  });
});

describe('seenBoundaryOf', () => {
  test('is the newest readable time across the events, an unreadable joined time skipped', () => {
    expect(seenBoundaryOf([
      { createdAt: '2026-11-30T03:49:37Z', payload: { coalesced: [{ messageId: 'm2' }, { createdAt: '2026-11-30T03:49:50Z' }] } },
      { createdAt: '2026-11-30T03:49:40Z', payload: { createdAt: '2026-11-30T03:49:41Z' } },
    ])).toBe(Date.parse('2026-11-30T03:49:50Z'));
    expect(seenBoundaryOf([{ createdAt: '2026-11-30T03:49:37Z', payload: { coalesced: [{ createdAt: 'garbage' }] } }]))
      .toBe(Date.parse('2026-11-30T03:49:37Z'));
  });

  // Never NaN: a missing boundary sent the next check to the line's own time,
  // which is on the seat's clock.
  test('is 0 when no time reads, so every message after it counts as new', () => {
    expect(seenBoundaryOf([{ payload: { coalesced: [{}] } }])).toBe(0);
    expect(seenBoundaryOf([])).toBe(0);
    expect(seenBoundaryOf(undefined)).toBe(0);
    const at = Date.parse('2026-11-30T04:00:00Z');
    expect(cantAnswerNoticeDue({
      lastNoticeAt: at, seenThrough: 0, now: at + 3 * 60 * 1000, waiting: [{ createdAt: '2026-11-30T03:50:05Z' }],
    })).toBe(true);
  });
});

// F694: the three wordings Claude Code 2.1.337 prints, and exits 1 on, at a -p
// start while its updated Consumer Terms wait to be accepted. The web one can
// carry the signed-in account, so the line never quotes the text.
describe('Claude Code waiting on its updated terms (F694)', () => {
  const IN_TERMINAL = "[ACTION REQUIRED] We've updated our Consumer Terms and Privacy Policy. You must run `claude` to review the updated terms.";
  const ON_WEB = "[ACTION REQUIRED] We've updated our Consumer Terms and Privacy Policy. You'll need to accept them at https://claude.ai/settings/data-privacy-controls as sam@example.test to continue.";
  const DATED = '[ACTION REQUIRED] An update to our Consumer Terms and Privacy Policy has taken effect on October 8, 2025. You must run `claude` to review the updated terms.';

  test.each([
    ['the in-terminal wording', `claude exited with code 1: ${IN_TERMINAL}`],
    ['the accept-on-the-web wording', `claude exited with code 1: ${ON_WEB}`],
    ['the dated wording', `claude exited 1: ${DATED}`],
    ['the wording after stderr, before the failed result', `claude exited with code 1: ${IN_TERMINAL} | ${IN_TERMINAL}`],
    ['the wording as the failed result, after other stderr', `claude exited with code 1: (node:123) a warning | ${ON_WEB}`],
    ['the wording as the failed result, after stderr of several lines', `claude exited with code 1: warning one\nwarning two | ${IN_TERMINAL}`],
    ['the wording on its own stderr line, after warnings', `claude exited with code 1: (node:123) a warning\n\n${IN_TERMINAL}`],
    ['a curly apostrophe', `claude exited with code 1: ${IN_TERMINAL.replaceAll("'", '’')}`],
  ])('is its own cause on %s, and the line names the fix without quoting it', (_label, message) => {
    const notice = cantAnswerNotice(new Error(message));
    expect(notice).toEqual({ cause: 'claude-terms', text: CLAUDE_TERMS_NOTICE });
    expect(notice.text).not.toContain('sam@example.test');
    expect(notice.text).not.toContain('ACTION REQUIRED');
    expect(claudeSetupFault(new Error(message))).toEqual({ reason: 'claude-terms', fix: CLAUDE_TERMS_FIX });
  });

  test('the same words from another harness, or inside a tool\'s output, are not this cause', () => {
    expect(causeOf(new Error(`codex exited with code 1: ${IN_TERMINAL}`))).not.toBe('claude-terms');
    expect(causeOf(new Error(`claude exited with code 1: the tool printed: ${IN_TERMINAL}`))).toBeNull();
    expect(causeOf(new Error(`claude exited with code 1: line one\nthe tool printed: ${IN_TERMINAL}`))).toBeNull();
    expect(claudeSetupFault(new Error(`codex exited with code 1: ${IN_TERMINAL}`))).toBeNull();
  });

  test('the line says to open Claude Code there once, and the log says how', () => {
    expect(CLAUDE_TERMS_NOTICE).toMatch(/open Claude Code there once/);
    expect(CLAUDE_TERMS_FIX).toMatch(/run `claude` here once/);
    expect(CLAUDE_TERMS_FIX).toMatch(/acked, not held/);
  });

  test('signed out stays its own cause and its own fix', () => {
    const error = new Error('claude exited with code 1: Not logged in · Please run /login');
    expect(claudeSetupFault(error)?.reason).toBe('claude-signed-out');
    expect(isClaudeSignedOut(new Error(`claude exited with code 1: ${IN_TERMINAL}`))).toBe(false);
  });
});

// A failure no wording matches used to post nothing, so a person waited on a
// seat that had quietly stopped answering. After a few in a row the seat says
// that much, once an hour, and never quotes the failure: its text can carry a
// path, an account or a tool's output.
describe('the line for failures no wording matches', () => {
  test('waits for three in a row', () => {
    expect(UNRECOGNISED_FAILURES_BEFORE_NOTICE).toBe(3);
  });

  test('says the tries failed and where to look, and nothing about why', () => {
    expect(UNRECOGNISED_FAILURE_NOTICE).toMatch(/my last few tries to answer failed\./);
    expect(UNRECOGNISED_FAILURE_NOTICE).toMatch(/can look in my log/);
    expect(UNRECOGNISED_FAILURE_NOTICE).not.toMatch(/exit|code \d|error/i);
  });

  test('comes at most once an hour, even for someone who writes again', () => {
    const at = Date.parse('2026-12-05T10:00:00Z');
    const later = { createdAt: '2026-12-05T10:05:00Z' };
    const due = (now) => cantAnswerNoticeDue({
      lastNoticeAt: at, seenThrough: at, now, waiting: [later], repeat: false,
    });
    expect(due(at + 10 * 60 * 1000)).toBe(false);
    expect(due(at + CANT_ANSWER_NOTICE_WINDOW_MS - 1)).toBe(false);
    expect(due(at + CANT_ANSWER_NOTICE_WINDOW_MS)).toBe(true);
    expect(cantAnswerNoticeDue({ lastNoticeAt: NaN, waiting: [later], repeat: false })).toBe(true);
    // The repeat other lines make for a person who writes again stays as it was.
    expect(cantAnswerNoticeDue({
      lastNoticeAt: at, seenThrough: at, now: at + 10 * 60 * 1000, waiting: [later],
    })).toBe(true);
  });
});

// F671: a public Claude seat on macOS reads its owner's login but can't save a
// renewed one. The adapter marks such a turn's failure, and its sign-out line
// says the sign-out can come back and what avoids it.
describe('a sign-out from a seat that can\'t save a renewed login (F671)', () => {
  const signedOut = (mark) => Object.assign(
    new Error('claude exited with code 1: Not logged in · Please run /login'),
    mark ? { keychainReadOnly: true } : {},
  );

  test('the marked failure keeps its cause, with the line that says why it can come back', () => {
    expect(cantAnswerNotice(signedOut(true))).toEqual({ cause: 'claude-signed-out', text: CLAUDE_SIGNED_OUT_READ_ONLY_NOTICE });
    expect(cantAnswerNotice(signedOut(false))).toEqual({ cause: 'claude-signed-out', text: CLAUDE_SIGNED_OUT_NOTICE });
    expect(isClaudeSignedOut(signedOut(true))).toBe(true);
  });

  test('its log line names the cause and the two ways out', () => {
    expect(claudeSetupFault(signedOut(true))).toEqual({ reason: 'claude-signed-out', fix: CLAUDE_SIGNED_OUT_READ_ONLY_FIX });
    expect(claudeSetupFault(signedOut(false))).toEqual({ reason: 'claude-signed-out', fix: CLAUDE_SIGNED_OUT_FIX });
    expect(CLAUDE_SIGNED_OUT_READ_ONLY_FIX).toMatch(/can't save a renewed one/);
    expect(CLAUDE_SIGNED_OUT_READ_ONLY_FIX).toMatch(/Sign in again \(\/login\), or run the seat on an API key/);
  });

  test('the line fits one chat message, says what to do, and names the API key', () => {
    expect(CLAUDE_SIGNED_OUT_READ_ONLY_NOTICE.length).toBeLessThanOrEqual(400);
    expect(CLAUDE_SIGNED_OUT_READ_ONLY_NOTICE).toMatch(/^I can’t answer right now: /);
    expect(CLAUDE_SIGNED_OUT_READ_ONLY_NOTICE).toMatch(/can’t save a renewed one, so this can happen again/);
    expect(CLAUDE_SIGNED_OUT_READ_ONLY_NOTICE).toMatch(/move me to an API key, which avoids it/);
  });

  test('the mark changes only the sign-out line', () => {
    const terms = Object.assign(new Error("claude exited with code 1: [ACTION REQUIRED] We've updated our Consumer Terms and Privacy Policy. You must run `claude` to review the updated terms."), { keychainReadOnly: true });
    expect(cantAnswerNotice(terms)).toEqual({ cause: 'claude-terms', text: CLAUDE_TERMS_NOTICE });
    expect(claudeSetupFault(terms)).toEqual({ reason: 'claude-terms', fix: CLAUDE_TERMS_FIX });
    const denied = Object.assign(new Error('claude exited with code 1: 401 Unauthorized'), { keychainReadOnly: true });
    expect(cantAnswerNotice(denied)?.text).not.toBe(CLAUDE_SIGNED_OUT_READ_ONLY_NOTICE);
  });
});

// F877: the line for an agent whose tools aren't ready yet. It says the message
// will be answered, so repeating it under another message soon after adds nothing.
describe('toolsWaitNoticeDue', () => {
  const at = Date.parse('2026-12-31T12:00:00Z');
  const seenThrough = Date.parse('2026-12-31T11:56:00Z');
  const asked = (iso) => ({ createdAt: iso });
  const before = [asked('2026-12-31T11:55:00Z')];
  const after = [...before, asked('2026-12-31T12:20:00Z')];

  test('a pod never told is due', () => {
    expect(toolsWaitNoticeDue({ lastNoticeAt: NaN, now: at, waiting: before })).toBe(true);
  });

  test('a message written after the line waits for the hour to pass', () => {
    const due = (now) => toolsWaitNoticeDue({ lastNoticeAt: at, seenThrough, now, waiting: after });
    expect(due(at + CANT_ANSWER_NOTICE_WINDOW_MS - 1000)).toBe(false);
    expect(due(at + CANT_ANSWER_NOTICE_WINDOW_MS)).toBe(true);
  });

  test('the messages the line was about never bring it again', () => {
    expect(toolsWaitNoticeDue({
      lastNoticeAt: at, seenThrough, now: at + 10 * CANT_ANSWER_NOTICE_WINDOW_MS, waiting: before,
    })).toBe(false);
  });
});
