/**
 * A seat that can't run a turn goes quiet (2026-11-06).
 *
 * The turn fails, the run loop opens the circuit and retries in 15 minutes, and
 * the only trace is a line in a terminal the person in the pod may not own.
 * They see their @mention go unanswered, with no reason. The wrapper, not the
 * model, posts one plain line instead, since no model turn can run. It names
 * the cause and who can fix it. It never quotes the error text, which is vendor
 * output and can carry key material.
 *
 * The failure classes in spawn-retry.js are too loose for this. They only pick a
 * backoff, so a stray "401" or "billing" in a stack trace costs a slower retry.
 * Here the match becomes a statement to a person, so each line below fires only
 * on a wording a seat has logged, a walk has produced, a vendor publishes, or
 * the wrapper or our own gateway config writes. A failure that matches none of
 * them posts nothing at first. After three of those in a row with a person
 * waiting, the run loop posts UNRECOGNISED_FAILURE_NOTICE, which names no cause,
 * at most once an hour: silence there had people leave agents that had stopped.
 */
import { PUBLIC_MCP_NOT_READY_CODE, PUBLIC_TOOL_FAILED_CODE } from './public-tool-error.js';
import { PUBLIC_MCP_UNAVAILABLE_CODE } from './mcp-home.js';
import { PUBLIC_CODEX_VERSION_CODE } from './adapters/tested-version.js';
import { PUBLIC_CODEX_TOOLS_CODE } from './adapters/codex-tool-probe.js';
import { TOOL_FOLDER_CODE } from './missing-harness.js';
import {
  classifySpawnFailure, GATEWAY_BUDGET_RE, modelLimitBesideRateCode, SPAWN_FAILURE_CLASS,
} from './spawn-retry.js';
import { modelUnavailableFailure } from './model-unavailable.js';
import { failureMessage } from './provider-text.js';

/** How long one cause stays posted in a pod before the seat may post it again. */
export const CANT_ANSWER_NOTICE_WINDOW_MS = 60 * 60 * 1000;

/** Inside that hour, the least time between two posts for people who wrote again. */
export const CANT_ANSWER_REPEAT_MIN_MS = 2 * 60 * 1000;

/**
 * The newest message an event carries, in ms on the server's clock: the row's
 * own time, its message's, and any message the kernel joined to it later
 * (`payload.coalesced`), which leaves the row's time alone. NaN when none reads,
 * and NaN when a joined message's time can't be read: it was written after the
 * row, at a time the seat can't place, so it counts as new rather than old.
 */
export const newestMessageAt = (event) => {
  const joined = (Array.isArray(event?.payload?.coalesced) ? event.payload.coalesced : [])
    .map((entry) => Date.parse(entry?.createdAt));
  if (joined.some((value) => !Number.isFinite(value))) return NaN;
  const times = [event?.createdAt, event?.payload?.createdAt]
    .map((value) => Date.parse(value))
    .concat(joined)
    .filter(Number.isFinite);
  return times.length ? Math.max(...times) : NaN;
};

/**
 * The boundary a posted line covers, on the server's clock: the newest time
 * any of these events reads. An unreadable joined time is skipped here; it
 * still counts as new at the next check. 0 when no time reads at all, so the
 * next check counts every message as new instead of comparing the server's
 * times with the seat's clock.
 */
export const seenBoundaryOf = (events) => {
  const times = (Array.isArray(events) ? events : []).flatMap((event) => [
    event?.createdAt,
    event?.payload?.createdAt,
    ...(Array.isArray(event?.payload?.coalesced) ? event.payload.coalesced.map((entry) => entry?.createdAt) : []),
  ]).map((value) => Date.parse(value)).filter(Number.isFinite);
  return times.length ? Math.max(...times) : 0;
};

/**
 * F689: whether a pod is owed the can't-answer line now. Once an hour as
 * before, and also when a person wrote again after the last line (`waiting`
 * is that pod's events a person may have written), so a "retry" isn't met
 * with silence. A retry of the same held messages isn't new, and a burst
 * right after the line waits out the spacing, which runs on the seat's clock.
 * "New" runs on the server's: after `seenThrough`, the newest message the
 * last line was posted over, or after the line's own time on a record from
 * before that was kept. An event whose time can't be read counts as new.
 * `lastNoticeAt` is NaN when never told. `repeat: false` keeps a line to once
 * an hour, with no repeat for someone who writes again.
 */
export const cantAnswerNoticeDue = ({
  lastNoticeAt, seenThrough = NaN, now = Date.now(), waiting = [], repeat = true,
}) => {
  if (!Number.isFinite(lastNoticeAt) || lastNoticeAt > now) return true;
  if (now - lastNoticeAt >= CANT_ANSWER_NOTICE_WINDOW_MS) return true;
  // A line that names no cause has nothing new to tell someone who writes again.
  if (!repeat) return false;
  if (now - lastNoticeAt < CANT_ANSWER_REPEAT_MIN_MS) return false;
  const boundary = Number.isFinite(seenThrough) ? seenThrough : lastNoticeAt;
  return waiting.some((event) => {
    const at = newestMessageAt(event);
    return !Number.isFinite(at) || at > boundary;
  });
};

/**
 * F877: whether a pod is owed TOOLS_WAIT_NOTICE now. At most once an hour, and
 * after that only for a message newer than the ones the last line was about: it
 * said they would be answered, and that still holds.
 */
export const toolsWaitNoticeDue = ({
  lastNoticeAt, seenThrough = NaN, now = Date.now(), waiting = [],
}) => cantAnswerNoticeDue({ lastNoticeAt, now, repeat: false })
  && (!Number.isFinite(seenThrough) || waiting.some((event) => {
    const at = newestMessageAt(event);
    return !Number.isFinite(at) || at > seenThrough;
  }));

const LOGIN_FAILED_WORDINGS = [
  // Not `(upstream 401)` alone: adapterFailure writes that for any "status 401"
  // in a tail, including a tool's stderr. A failed Codex turn is its own report.
  /^codex turn failed \(upstream 401\)/,
  /\bupstream refused 401\b/, // the same refusal, read from pi's stream
  /^\w+ exited(?: with code)? \d+: 401\b/, // pi's text, which names no upstream
  /workspace routing discovery unauthorized/,
  // Any other text carrying Claude Code's wording keeps this general line.
  /(?:^|: | \| )Not logged in · Please run \/login/,
  /API Error: 400 This API key is not scoped to a workspace/,
  // The wrapper's own refusals of a Claude login (adapters/claude.js).
  /the Claude login on this machine expires in/,
  /refusing a Claude login/,
  // F661: a Linux seat with no token or key of its own to sign in with. These
  // two are ^-anchored: they match the adapter's own refusal, thrown before
  // anything spawns and so reaching here unprefixed (no "claude exited …:"),
  // and never the same words echoed in a model's or tool's output.
  /^workspace Claude agents on Linux need your own Claude token or an API key/,
  /^public Claude agents on Linux need ANTHROPIC_API_KEY/,
];
// F436: what Claude Code prints, and exits 1 on, when it has no login on the
// computer (2.1.318, walked on windows-latest). No key is wrong and no allowance
// is spent: someone signs in to Claude Code there, and the next turn works.
// Anchored on the claude adapter's own exit line, first in its tail or after
// the stderr | stdout join, because this match acks the message unanswered:
// the same words from another adapter or a tool keep the general login line.
const CLAUDE_SIGNED_OUT_WORDINGS = [
  /^claude exited(?: with code)? \d+: (?:[^\n]*? \| )?Not logged in · Please run \/login/,
];
// F694: what Claude Code prints at a -p start, and exits 1 on, while updated
// Consumer Terms wait to be accepted (2.1.337, read from the binary). Three
// wordings: run `claude` to review them, accept them on claude.ai (this one can
// name the signed-in account, so it is never quoted), and the dated 2025 one.
// The login works and nothing is spent: someone opens Claude Code there once and
// accepts. Anchored as the signed-out line, for the same reason.
const CLAUDE_TERMS_WORDINGS = [
  // The line opens the message, a line of stderr, or the stdout tail after the
  // ` | ` join, behind any number of stderr lines. Never mid-line: there it is
  // quoted text, not Claude Code's own notice.
  /^claude exited(?: with code)? \d+: (?:[\s\S]*?(?: \| |\n))?\[ACTION REQUIRED\] (?:We['’]ve updated our|An update to our) Consumer Terms and Privacy Policy\b/,
];
const WONT_START_WORDINGS = [
  /^spawn \S+ ENOENT/,
  // windows-command.js resolveLaunch: not on PATH, or a .cmd/.ps1 that only a
  // shell can run. The harness never started, as with ENOENT (F262).
  /^cannot launch \S+ on Windows without a shell: /,
  /^\w+ adapter: \S+ (?:is not set|is missing)/, // the seat has no provider key
];
// The vendors' credit wordings open at the adapter's own label or the claude
// adapter's stderr | stdout join, because any `: ` or status number can open a
// log line. An unknown label stays silent. `upstream refused` is the line the run
// loop builds for pi, and the pi adapter puts its label before it when a refused
// turn exits 0 after an interim message (F320). The transports are how a CLI
// wraps a refusal it keeps whole.
const ADAPTER_LABEL = String.raw`(?:claude|codex|pi|opencode|goose|qwen|dsh|Hermes)(?: turn failed)?(?: exited(?: with code)? \d+)?(?: \(upstream \d{3}\))?`;
const OWN_LEAD = String.raw`(?:^(?:${ADAPTER_LABEL}(?:: upstream refused \d{3})?|upstream refused \d{3}): | \| )`;
const TRANSPORT = String.raw`(?:unexpected status \d{3}[^:\n]*: |API Error: \d{3} |Error code: \d{3} - |Error running remote compact task: )*`;
const OPENAI_CODE = '(?:insufficient_quota|credit_balance_exhausted)';
const ownWording = (wording) => new RegExp(`${OWN_LEAD}${TRANSPORT}${wording}`);

const LIMIT_SENTENCE = /(?:^|: | \| )you['’]?ve (?:hit|reached) your [^\n]{0,40}?limit/i;
// Not the whole of QUOTA_RE, which also holds "billing" and "quota" for backoff.
const OUT_OF_ALLOWANCE_WORDINGS = [
  /\bout of credits\b/i,
  GATEWAY_BUDGET_RE,
  // An API key with no credit left, in the vendors' published text, case-sensitive.
  // OpenAI's API (openai-cookbook error-codes, codex tests/suite/quota_exceeded.rs).
  ownWording('You exceeded your current quota, please check your plan and billing details'),
  // codex-rs source maps insufficient_quota, credit_balance_exhausted and the
  // spend-limit codes to this text (CodexErr::QuotaExceeded). Not run on a binary.
  ownWording(String.raw`Quota exceeded\. Check your plan and billing details`),
  // OpenAI's error.type and error.code (guides/error-codes): bare, or in a body kept whole.
  ownWording(String.raw`(?:\d{3} )?${OPENAI_CODE}\b`),
  ownWording(String.raw`\{['"]error['"]: ?\{[^{}\n]{0,400}?['"](?:code|type)['"]: ?['"]${OPENAI_CODE}['"]`),
  // Anthropic's API (about-claude/api-credits-for-subscribers): reduced, or in its body.
  ownWording(String.raw`(?:\{"type":"error","error":\{"type":"invalid_request_error","message":")?Your credit balance is too low to access the Anthropic API`),
  // Claude Code: the same page, and its errors page.
  ownWording(String.raw`Credit balance (?:is )?too low(?: ·| \||\n|$)`),
];

// The same sentence with a rate-limit code beside a model's limit: alone, after
// the code, or in an error body from Anthropic or OpenAI. A failed turn's stderr
// can quote any of them, so it opens where the vendors' wordings do.
const ERROR_BODY = String.raw`\{\s*(?:"type"\s*:\s*"error"\s*,\s*)?"error"\s*:\s*\{[^{}\n]{0,200}?"message"\s*:\s*"`;
const MODEL_LIMIT_SENTENCE = ownWording(
  String.raw`(?:rate_limit_(?:exceeded|error): |${ERROR_BODY})?You['’]?ve (?:hit|reached) your [^"\n]{0,40}?limit`,
);

const AGAIN = 'After that, send your message again if I still haven’t answered.';

export const LOGIN_NOTICE = 'I can’t answer right now: the key or login on the computer I run on isn’t working. '
  + `Whoever runs me needs to fix it and start me again. ${AGAIN}`;
export const CLAUDE_SIGNED_OUT_NOTICE = 'I can’t answer right now: Claude Code isn’t signed in on the computer I run on. '
  + `Whoever runs me needs to open Claude Code there and sign in. ${AGAIN}`;
// What the seat's own log says, for whoever runs it.
export const CLAUDE_SIGNED_OUT_FIX = 'Claude Code is not signed in on this computer: open Claude Code here and sign in '
  + '(/login). The waiting message was acked, not held, so the next message starts a turn at once.';
// F671: a public Claude seat on macOS reads its owner's login but can't save a
// renewed one (adapters/claude.js marks its failure keychainReadOnly), so a
// renewal during a turn can sign it out, and can again after the next sign-in.
export const CLAUDE_SIGNED_OUT_READ_ONLY_NOTICE = 'I can’t answer right now: Claude Code isn’t signed in on the computer '
  + 'I run on. My sandbox there can read its login but can’t save a renewed one, so this can happen again. Whoever runs '
  + `me can sign in to Claude Code there again, or move me to an API key, which avoids it. ${AGAIN}`;
export const CLAUDE_SIGNED_OUT_READ_ONLY_FIX = 'Claude Code is not signed in on this computer. This seat runs with public '
  + 'trust, so its sandbox reads the login but can\'t save a renewed one, and a renewal during a turn can sign it out. '
  + 'Sign in again (/login), or run the seat on an API key. The waiting message was acked, not held, so the next message '
  + 'starts a turn at once.';
export const CLAUDE_TERMS_NOTICE = 'I can’t answer right now: Claude Code on the computer I run on is waiting for '
  + 'someone to accept Anthropic’s updated terms. Whoever runs me needs to open Claude Code there once and accept them. '
  + AGAIN;
export const CLAUDE_TERMS_FIX = 'Claude Code is waiting for its updated Consumer Terms to be accepted on this computer: '
  + 'run `claude` here once and accept them, or accept them at https://claude.ai/settings/data-privacy-controls. '
  + 'The waiting message was acked, not held, so the next message starts a turn at once.';
export const WONT_START_NOTICE = 'I can’t answer right now: the tool I run on wouldn’t start on my computer. '
  + `Whoever runs me needs to fix that and start me again. ${AGAIN}`;
export const OUT_OF_ALLOWANCE_NOTICE = 'I can’t answer right now: the AI account I run on has used up its allowance. '
  + `It needs to reset, or whoever runs me needs to add more. ${AGAIN}`;

// A turn that had posted, whose event the server had settled, and that then
// stopped. The event won't come back, so this is all the person hears. Hedged,
// because a kill can land after the last word: a checkpoint says the seat
// finished an item, and part one of an answer has been enough to earn one.
// The kernel exempts this exact text from its duplicate guard: change both
// (CUT_OFF_LINE in agentMessageService.ts, pinned by a test).
export const CUT_OFF_NOTICE = 'I got cut off before I could finish that, so please ask me again if anything is missing.';

// F421: a public seat whose Commonly tools never came up. Its model would have
// answered without reading the pod, so the wrapper withholds that answer and
// says this instead; the event stays unacked and is answered once the tools work.
export const TOOLS_UNAVAILABLE_NOTICE = 'I can’t answer right now: the tools I use to read and post here '
  + `aren’t working on my computer. Whoever runs me needs to fix that. ${AGAIN}`;

// F877: the turn never started, because Commonly's own tools aren't ready on this
// computer. The run loop keeps the message and answers it once they are
// (tools-wait.js). The server doesn't count this exact text as an answer: change
// both (TOOLS_WAIT_LINE in unansweredMentionService.ts, pinned by a test).
export const TOOLS_WAIT_NOTICE = 'I can’t answer yet: the Commonly tools I need aren’t ready on the computer I run on. '
  + 'Whoever runs me can see why in my log. I’ll keep trying and answer your message once they’re ready.';

// A failure no wording matches. After this many in a row, with a person
// waiting, the seat says its tries failed, at most once an hour in a pod. It
// names no cause and quotes nothing of the failure, whose text can carry a
// path, an account or a tool's output. The seat's own log has the exit and the
// status, and for some tools their cleaned text.
export const UNRECOGNISED_FAILURES_BEFORE_NOTICE = 3;
export const UNRECOGNISED_FAILURE_NOTICE = 'I can’t answer right now: my last few tries to answer failed. '
  + 'Whoever runs me can look in my log. If I still haven’t answered later, send your message again.';

export const codexVersionNotice = (required) => 'I can’t answer right now: the computer I run on needs '
  + `Codex ${required} or newer. Whoever runs me needs to upgrade it and start me again. ${AGAIN}`;

// F769: the Codex installed offers a public seat a tool that was never
// measured. The pod hears neither the tool nor the version installed; the
// seat's log has both. On a Codex version that wasn't measured, it hears one
// that was, since the newest CLI may not have been tested with the other yet.
export const codexUntestedNotice = (works) => 'I can’t answer right now: I haven’t been tested with the Codex version on '
  + `the computer I run on. Whoever runs me can install Codex ${works}, which I have been tested with, and start me `
  + `again. Updating the Commonly CLI helps only if the new one has been tested with that Codex. ${AGAIN}`;
export const CODEX_TOOLS_NOTICE = 'I can’t answer right now: the model I run on comes with a tool I haven’t been '
  + `tested with. Whoever runs me needs to give me another model or update the Commonly CLI, then start me again. ${AGAIN}`;

// F876: the tool is in a folder an agent can change (lib/tool-path.js). Others
// may read the pod, so it hears no path; the seat's log has the path and the fix.
export const TOOL_FOLDER_NOTICE = 'I can’t answer right now: on the computer I run on, my tool is in a folder an agent can '
  + `change, so it isn’t started from there. Whoever runs me needs to install it somewhere else and start me again. ${AGAIN}`;
export const HOME_FOLDER_NOTICE = 'I can’t answer right now: I’m set to work in the whole home folder of the computer '
  + `I run on. Whoever runs me needs to give me a project folder and start me again. ${AGAIN}`;

const matches = (wordings, text) => wordings.some((wording) => wording.test(text));

/** The cause a pod should hear about, and its line, or null when it should hear nothing. */
export const cantAnswerNotice = (error) => {
  // A public seat's withheld turn quotes a TOOL's error, not its own provider's.
  // A tool that failed mid-turn usually means Commonly itself was unreachable,
  // so a line could not reach the pod either; it names no cause and retries.
  // Three in a row still get the line that names none, in the run loop.
  if (error?.code === PUBLIC_TOOL_FAILED_CODE) return null;
  // Tools that never started leave the API reachable, and a stranger waiting.
  if (error?.code === PUBLIC_MCP_NOT_READY_CODE) return { cause: 'tools-unavailable', text: TOOLS_UNAVAILABLE_NOTICE };
  if (error?.code === PUBLIC_CODEX_VERSION_CODE) {
    return { cause: 'codex-version', text: codexVersionNotice(error.requiredVersion) };
  }
  if (error?.code === TOOL_FOLDER_CODE) {
    return error.homeFolder
      ? { cause: 'home-folder', text: HOME_FOLDER_NOTICE }
      : { cause: 'tool-folder', text: TOOL_FOLDER_NOTICE };
  }
  // A check that couldn't read the tools runs again on the next turn; it gets
  // the line that names no cause if it keeps failing.
  if (error?.code === PUBLIC_CODEX_TOOLS_CODE) {
    if (!error.unmeasuredTools?.length) return null;
    return {
      cause: 'codex-tools',
      text: error.workingVersion ? codexUntestedNotice(error.workingVersion) : CODEX_TOOLS_NOTICE,
    };
  }
  // claudeFailureTail drops tool and assistant JSON. This cut is for what can
  // still arrive: a torn stream line, or an error event after stderr.
  const text = String(failureMessage(error) ?? '').split(/(?:^|: | \| |\n)\{"type":/)[0];
  // Before the general login line: this one names its own fix.
  if (matches(CLAUDE_SIGNED_OUT_WORDINGS, text)) {
    return {
      cause: 'claude-signed-out',
      text: error?.keychainReadOnly === true ? CLAUDE_SIGNED_OUT_READ_ONLY_NOTICE : CLAUDE_SIGNED_OUT_NOTICE,
    };
  }
  if (matches(CLAUDE_TERMS_WORDINGS, text)) return { cause: 'claude-terms', text: CLAUDE_TERMS_NOTICE };
  // Before the allowance check: a 401 is settled, whatever else its body says.
  // `signInRefused` is the goose adapter's, set from Goose's own error alone.
  if (error?.signInRefused === true || matches(LOGIN_FAILED_WORDINGS, text)) return { cause: 'login', text: LOGIN_NOTICE };
  if (matches(WONT_START_WORDINGS, text)) return { cause: 'wont-start', text: WONT_START_NOTICE };
  // The code can sit in the JSON the cut above removed, so this reads the whole message.
  const limitSentence = modelLimitBesideRateCode(String(failureMessage(error) ?? '')) ? MODEL_LIMIT_SENTENCE : LIMIT_SENTENCE;
  if (
    classifySpawnFailure(error) === SPAWN_FAILURE_CLASS.QUOTA
    && matches([limitSentence, ...OUT_OF_ALLOWANCE_WORDINGS], text)
  ) {
    return { cause: 'out-of-allowance', text: OUT_OF_ALLOWANCE_NOTICE };
  }
  return null;
};

// F370 rough spot #11: Settings said "spawn failed" and nothing more; the cause
// was only in the seat's log. The runner reports one of these fixed codes with
// a failed outcome, never the error text. The server stores the code alone, and
// refuses the whole report when it doesn't know the code, so a new cause joins
// this list only once a server that takes it is live (claude-terms isn't yet).
export const SPAWN_FAILURE_REASONS = [
  'claude-signed-out', 'login', 'wont-start', 'out-of-allowance', 'tools-unavailable', 'codex-version', 'model-unavailable',
  'prompt-too-long',
];
// A shell's "found but can't run it" exit, on the adapter's own exit line.
const NOT_EXECUTABLE_EXIT = /^\w+ exited(?: with code)? 126\b/;

// The system refused to start a command that long, so the tool never ran
// (F873). Asked of the start alone: a file's path can be too long as well. The
// server writes the line people read, so cantAnswerNotice has none for it.
const isCommandTooLong = (error) => (error?.code === 'ENAMETOOLONG' || error?.code === 'E2BIG')
  && /^spawn\b/.test(String(error.syscall || ''));

/** The failed spawn's reason code, or null when no known cause matches. */
export const spawnFailureReason = (error) => {
  if (!error) return null;
  if (isCommandTooLong(error)) return 'prompt-too-long';
  if (error.code === TOOL_FOLDER_CODE) return 'wont-start';
  if (error.code === PUBLIC_MCP_UNAVAILABLE_CODE) return 'tools-unavailable';
  if (modelUnavailableFailure(error)) return 'model-unavailable';
  const cause = cantAnswerNotice(error)?.cause;
  if (SPAWN_FAILURE_REASONS.includes(cause)) return cause;
  return NOT_EXECUTABLE_EXIT.test(String(failureMessage(error) ?? '')) ? 'wont-start' : null;
};

/**
 * A turn that failed because Claude Code is signed out on this computer (F436).
 * It is a setup fault, not an outage: retrying cannot fix it, and holding the
 * event behind the 15-minute circuit kept the person waiting with no answer.
 * The run loop acks it instead and posts CLAUDE_SIGNED_OUT_NOTICE, and the
 * next event spawns at once, which is the re-probe.
 */
export const isClaudeSignedOut = (error) => cantAnswerNotice(error)?.cause === 'claude-signed-out';

/** The turn result a signed-out turn is acked with: a person's message is handed to another listener. */
export const CLAUDE_SIGNED_OUT_REASON = 'claude-signed-out';
const setupFaultResult = (reason) => ({
  outcome: 'error',
  refused: { reason: 'delivery-refused' },
  reason,
  details: { failureClass: 'configuration' },
});
export const claudeSignedOutResult = () => setupFaultResult(CLAUDE_SIGNED_OUT_REASON);

// The Claude Code faults acked as F436 is: retrying can't clear one, someone at
// the computer can. Each carries the reason its ack names and its seat-log line.
const CLAUDE_SETUP_FAULTS = {
  'claude-signed-out': CLAUDE_SIGNED_OUT_FIX,
  'claude-terms': CLAUDE_TERMS_FIX,
};

/** The Claude Code setup fault behind a failed turn, as { reason, fix }, or null. */
export const claudeSetupFault = (error) => {
  const cause = cantAnswerNotice(error)?.cause;
  if (!Object.hasOwn(CLAUDE_SETUP_FAULTS, cause)) return null;
  const readOnly = cause === 'claude-signed-out' && error?.keychainReadOnly === true;
  return { reason: cause, fix: readOnly ? CLAUDE_SIGNED_OUT_READ_ONLY_FIX : CLAUDE_SETUP_FAULTS[cause] };
};

/** The turn result a setup-fault turn is acked with, as claudeSignedOutResult. */
export const claudeSetupFaultResult = (fault) => setupFaultResult(fault.reason);
