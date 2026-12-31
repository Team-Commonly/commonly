/**
 * D164: what the Windows Bring-your-own walk fails on. Pure, so it is tested
 * off Windows (cli/__tests__/windows-byo-verdict.test.mjs); the walk itself is
 * windows-byo-smoke.mjs.
 */

// Pasted right after the run line, which is the page's whole command: npx
// fetches the CLI and runs it. A walk that works is stopped while that line
// still runs, so the guard speaks only when npx or the CLI exits early (npx
// could not fetch the package, or the CLI quit before or during its poll
// loop), and the walk can name that exit rather than "never polled".
// `$LASTEXITCODE`, not `$?`: Windows PowerShell can clear `$?` when a native
// command only warns on stderr. A missing `npx` leaves it unset, and the CLI
// then never polls, which fails the leg anyway.
export const COMMAND_GUARD = 'if ($LASTEXITCODE) { Write-Output "windows-byo-smoke: the page\'s command exited $LASTEXITCODE"; exit 97 }';

/** The page's lines as pasted: the lines, then the guard. */
export const pasteScript = (lines) => [...lines, COMMAND_GUARD];

/**
 * The run line with another package spec in place of the page's
 * `@commonlyai/cli@latest` (this checkout's packed tarball), so the rest of
 * the line, and the shim it names (npx.cmd), stand as the page has them.
 *
 * The spec goes in `--package`, with the bin named after it. A path in npx's
 * first position is run as a command, not installed as a package: on Windows
 * cmd hands the .tgz to its file association and exits 0, so the walk saw
 * PowerShell exit 0 with nothing polled.
 */
export const withCliSpec = (runLine, spec) => {
  if (!/^\S+ -y \S+ /.test(String(runLine))) throw new Error(`not an npx run line: ${runLine}`);
  return String(runLine).replace(/^(\S+ -y )\S+/, (_, head) => `${head}--package ${spec} commonly`);
};

// The CLI's own line saying this seat runs with nothing confining it, or null.
// The walk logs it on a pass, because PowerShell's output is dumped only on a failure.
export const unconfinedNoticeFrom = (out) => String(out).split(/\r?\n/)
  .find((line) => line.includes('unsandboxed (opted in)')) || null;

// F435: on Windows every command the CLI prints for a person to type names the
// .cmd shim (commonly.cmd, npm.cmd, npx.cmd), because a Restricted script policy
// refuses the bare name's .ps1 shim, and dependent steps print one per line,
// because Windows PowerShell 5.1 has no `&&`. Reads the CLI's own output only.
const SHIM_HINT = /(?:^|[\s`'"(:])(?:commonly|npm|npx)\.cmd\s+[a-z@-]/;
// The subcommands the CLI prints hints for (cli/src, `${CLI} <subcommand>`; a test keeps the
// list in step with cli/src), so prose like
// "the commonly agent is idle" is not read as a command.
const BARE_HINT = new RegExp("(?:^|[\\s`'\"(:])(?:commonly\\s+(?:login|doctor|dev\\s+(?:up|down|logs|status|clawdbot)|mcp\\s+config"
  + "|agent\\s+(?:attach|run|detach|config|list|init|connect|import-memory|logs|wake)|daemon\\s+(?:install|register|status|uninstall|restart|logs|heartbeat|start|stop|setup|unregister)"
  + "|inbox\\s+(?:list|choose|ack)|task\\s+(?:list|claim|close|update|create)|pod\\s+(?:tail|send|list))\\b"
  + "|npm\\s+(?:i|install|uninstall|update)\\s|npx\\s+(?:-y\\s|@))");
export const cliHintsFrom = (out) => {
  // npm's own notices ("npm notice Run `npm install -g npm@11`") are npm talking, not this CLI.
  const lines = String(out || '').split(/\r?\n/).filter((line) => !/^\s*npm (notice|warn|error)\b/i.test(line));
  const shim = lines.filter((line) => SHIM_HINT.test(line));
  const bare = lines.filter((line) => BARE_HINT.test(line));
  const joined = shim.filter((line) => /\s&&\s/.test(line));
  const problems = [
    ...bare.map((line) => `the CLI printed a bare command a Restricted policy refuses: ${line.trim()}`),
    ...joined.map((line) => `the CLI joined steps with &&, which Windows PowerShell 5.1 lacks: ${line.trim()}`),
  ];
  if (!shim.length) problems.push('the CLI printed no commonly.cmd/npm.cmd/npx.cmd hint, so there was nothing to check');
  return { shim, problems };
};

/** The page's command's exit code when the guard after it tripped, else null. */
export const commandExitFrom = (out) => {
  const m = /windows-byo-smoke: the page's command exited (-?\d+)/.exec(String(out || ''));
  return m ? Number(m[1]) : null;
};

/**
 * Which of a leg's problems fail the check and which are only reported.
 *
 * `reportOnly` is the published leg on a pull request. A CLI fix reaches npm
 * only after it merges, so what the published CLI does once it holds an
 * @mention is reported there and this tree's leg decides. That leg replaces
 * the page's package spec, though, so it cannot stand in for the page's
 * command reaching the CLI: a published command that fails before the CLI
 * ever polled (npx could not fetch it, or the CLI quit on start) fails the
 * pull request even under reportOnly. Once the CLI was handed its @mention,
 * the command exiting is just another problem, reported like the rest.
 *
 * @returns {{ fail: string[], warn: string[] }}
 */
export const publishedOutcome = ({ problems = [], commandExit = null, delivered = false } = {}, { reportOnly = false } = {}) => {
  const all = commandExit === null
    ? [...problems]
    : [`the page's command exited ${commandExit}`, ...problems];
  if (!all.length) return { fail: [], warn: [] };
  if (reportOnly && delivered) return { fail: [], warn: all };
  return { fail: all, warn: [] };
};

// ── a lot to read at once (F873) ───────────────────────────────────────────
/** The most characters one Windows command line can hold. */
const WINDOWS_COMMAND_LIMIT = 32_767;

// Every text in a model request, however the tool nests its content.
const textsIn = (value) => {
  if (typeof value === 'string') return [value.replace(/\r\n/g, '\n')];
  return value && typeof value === 'object' ? Object.values(value).flatMap(textsIn) : [];
};

/**
 * Whether the messages that waited together were read in one turn, all of them
 * complete, with one reply. One text has to hold them all: after ten separate
 * turns the last request carries all ten as well, but each in its own text.
 *
 * @returns {{ problems: string[], characters: number }} the turn's length, 0 without one
 */
export const readTogether = ({ says, requests, replies }) => {
  const messages = says.map((text) => text.trim());
  const texts = requests.flatMap(textsIn);
  const heldBy = (text) => messages.filter((message) => text.includes(message)).length;
  const characters = Math.max(0, ...texts.filter((text) => heldBy(text) === messages.length).map((text) => text.length));
  const problems = [];
  if (!characters) {
    problems.push(`no turn held all ${messages.length} messages complete; the most in one was ${Math.max(0, ...texts.map(heldBy))}`);
  } else if (characters <= WINDOWS_COMMAND_LIMIT) {
    problems.push(`the turn's ${characters} characters fit one Windows command, so it proves nothing`);
  }
  if (replies !== 1) problems.push(`${replies} replies came back, not one`);
  return { problems, characters };
};

const ADMINISTRATORS = 'S-1-5-32-544';
const SYSTEM = 'S-1-5-18';

/**
 * Who may open a file besides the person, Administrators and SYSTEM. Reads the
 * person's SID on the first line, then `Allow <SID>` or `Deny <SID>` a line: by
 * SID, because Windows translates the names. Throws when it can't tell.
 */
export const strangersOn = (rights) => {
  const [person, ...rules] = String(rights || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (!/^S-1-5-21-/.test(person) || !rules.length || rules.some((rule) => !/^(Allow|Deny) S-1-[\d-]+$/.test(rule))) {
    throw new Error(`not a list of rights: ${JSON.stringify(rights)}`);
  }
  return rules.filter((rule) => rule.startsWith('Allow ')).map((rule) => rule.slice('Allow '.length))
    .filter((sid) => ![person, ADMINISTRATORS, SYSTEM].includes(sid));
};

// ── the prod walk (target=prod) ───────────────────────────────────────────
// The page's lines against the live API with a real model. A person in the
// pod posts the @mention; the walk reads the pod with the agent's own token
// and the acks the CLI itself sent (windows-byo-ack-recorder.mjs), because
// the server has no read of an event's state that does not also claim it.

const NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/**
 * The dispatch inputs and the two secrets, from the step env. The agent name
 * is pasted into a shell, so each name must be a plain name. `secrets` names
 * the repo secrets in the refusal (the Linux walk reads BYO_LINUX_PROD_*).
 */
export const prodInputs = (env = {}, { secrets = 'BYO_WIN_PROD' } = {}) => {
  const agentName = String(env.COMMONLY_BYO_PROD_AGENT || '');
  const instanceId = String(env.COMMONLY_BYO_PROD_INSTANCE || '');
  const podId = String(env.COMMONLY_BYO_PROD_POD || '');
  const token = String(env.COMMONLY_BYO_PROD_AGENT_TOKEN || '');
  const llmKey = String(env.COMMONLY_BYO_PROD_LLM_KEY || '');
  if (!NAME.test(agentName)) throw new Error('agentName must be a plain agent name');
  if (!NAME.test(instanceId)) throw new Error('instanceId must be a plain instance id');
  if (!/^[a-f0-9]{24}$/.test(podId)) throw new Error('podId must be a 24-character pod id');
  if (!token) throw new Error(`secret ${secrets}_AGENT_TOKEN is empty`);
  if (!llmKey) throw new Error(`secret ${secrets}_LLM_KEY is empty`);
  return { agentName, instanceId, podId, token, llmKey };
};

/** Every non-empty secret in `text`, replaced with ***. */
export const redact = (text, secrets = []) => secrets
  .filter(Boolean)
  .reduce((out, secret) => out.split(secret).join('***'), String(text ?? ''));

/** The recorder's JSON lines. A line still being written is skipped. */
export const parseRecorderLog = (text) => {
  const events = [];
  const acks = [];
  String(text || '').split('\n').forEach((line) => {
    if (!line.trim()) return;
    let row;
    try { row = JSON.parse(line); } catch { return; }
    if (row?.kind === 'event') events.push(row);
    else if (row?.kind === 'ack') acks.push(row);
  });
  return { events, acks };
};

const timeOf = (m) => Date.parse(m?.createdAt);
const idOf = (m) => String(m?.id ?? m?._id ?? '');

// The model route refused: the gateway, the model, or the host proxy in front
// of them. Read from the CLI's own words, so a walk on a route no walk has run
// before (Codex through the gateway's Responses bridge, D250) says whose
// failure it was. These are the run loop's lines (cli/src/commands/agent.js):
// a turn left unacked names its failure class, a turn acked as refused names
// its reason, and the host proxy names a route it refused.
// `configuration` is not among them: it also covers a missing binary or login
// (CONFIGURATION_RE in cli/src/lib/spawn-retry.js), so it counts as the model
// route only when the line names an upstream status or a rejected key (the
// key and auth words of CONFIGURATION_RE, which name no binary or login).
const MODEL_FAILURE_CLASSES = new Set(['content_refused', 'quota', 'rate_limit']);
const REJECTED_KEY = /invalid api key|authentication failed|unauthori[sz]ed|forbidden|\b40[13]\b/i;
const isRefusalReason = (reason) => reason === 'provider-refused' || /^upstream-refused/.test(String(reason || ''));

// The CLI stamps its own lines with an ISO time; the proxy's refusals and
// codex's continuation lines carry none. An unstamped line takes the time of
// the stamped line before it, since the walk reads both streams into one
// buffer in arrival order. One with no stamped line before it is kept,
// because nothing places it.
const LINE_STAMP = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)\s/;
const linesSince = (text, since) => {
  if (!Number.isFinite(since)) return text;
  let lastStamp = null;
  return text.split('\n').filter((line) => {
    const stamp = LINE_STAMP.exec(line);
    if (stamp) lastStamp = Date.parse(stamp[1]);
    return lastStamp === null || lastStamp >= since;
  }).join('\n');
};

/**
 * The turns the CLI's log says failed, with the class and upstream status each
 * named. With `since` (epoch ms), a stamped line from before it is skipped: the
 * output covers the whole run, and an earlier failure was another event's.
 */
export const failedTurnsFrom = (output, { since } = {}) => {
  const text = linesSince(String(output || ''), since);
  const turns = [];
  const failed = /processing failed \(([a-z_]+);[^\n]*/g;
  let m;
  // eslint-disable-next-line no-cond-assign
  while ((m = failed.exec(text)) !== null) {
    const upstream = /\(upstream (\d{3})\)|upstream refused (\d{3})/.exec(m[0]);
    turns.push({
      failureClass: m[1],
      upstreamStatus: upstream ? Number(upstream[1] || upstream[2]) : null,
      rejectedKey: REJECTED_KEY.test(m[0]),
    });
  }
  if (/the model provider refused the content of event/.test(text)) turns.push({ failureClass: 'content_refused', upstreamStatus: null });
  // The host proxy's two refusals (packages/provider-proxy/src/index.js):
  // a completion for a model the turn didn't pin is the model route's; any
  // other refusal names a method and a path the proxy doesn't serve, which
  // is the harness calling a route the CLI's provider spec lacks.
  if (/provider proxy refused a completion for an unpinned model/.test(text)) {
    turns.push({ failureClass: 'proxy_refused', upstreamStatus: null });
  }
  if (/provider proxy refused (?!a completion for an unpinned model)\S/.test(text)) {
    turns.push({ failureClass: 'proxy_route_refused', upstreamStatus: null });
  }
  return turns;
};

/**
 * Whether the prod walk has passed: a person's @mention of the agent posted
 * after the agent was listening, the agent's own message after it (`self`
 * is the server's mark for the token's own posts), and a 2xx ack for the
 * chat.mention event that carried that message, acked as anything but a
 * refusal (a content refusal's notice in the pod is the CLI's, not a reply).
 *
 * `cause` says whose failure a failed walk was: `model` (the gateway or the
 * model refused, or the host proxy refused an unpinned model), `harness` (the
 * turn failed with no model refusal, including a route the host proxy doesn't
 * serve), `commonly` (the CLI was never handed the event, or the server would
 * not take its ack), or `unclear` (the CLI was handed the event and nothing
 * names a party: the turn hung, outlasted the walk, whose limit is shorter than
 * the adapter's, or the CLI died; or it was acked with no reply; or the agent
 * replied and the CLI never tried to ack). Null on a pass, and before anyone
 * has posted the @mention.
 *
 * A Commonly API call that throws mid-turn reaches the same failed line, and
 * nothing in its text marks it. So those two causes say what a failed line most
 * likely was, and don't clear Commonly, unless it names an upstream status.
 */
export const prodOutcome = ({
  messages = [], agentName, readyAt, events = [], acks = [], output = '',
} = {}) => {
  const handle = `@${agentName}`.toLowerCase();
  const sorted = messages
    .filter((m) => m && Number.isFinite(timeOf(m)))
    .sort((a, b) => timeOf(a) - timeOf(b));
  const mention = sorted.find((m) => m.self !== true && timeOf(m) >= readyAt
    && String(m.content || '').toLowerCase().includes(handle)) || null;
  const reply = mention
    ? sorted.find((m) => m.self === true && timeOf(m) >= timeOf(mention) && idOf(m) !== idOf(mention)) || null
    : null;
  const mentionEvents = mention
    ? events.filter((e) => e.type === 'chat.mention' && String(e.messageId ?? '') === idOf(mention))
    : [];
  const ack = acks.find((a) => a.status >= 200 && a.status < 300
    && mentionEvents.some((e) => e.eventId === a.eventId)) || null;
  const refusedAck = ack && isRefusalReason(ack.reason) ? ack : null;
  const failed = failedTurnsFrom(output, { since: mention ? timeOf(mention) : undefined });
  const modelFailure = failed.find((t) => MODEL_FAILURE_CLASSES.has(t.failureClass)
    || t.failureClass === 'proxy_refused' || t.upstreamStatus !== null
    || (t.failureClass === 'configuration' && t.rejectedKey)) || null;

  const problems = [];
  let cause = null;
  if (mention && refusedAck) {
    cause = 'model';
    // The run loop writes `upstream-refused-undefined` when it saw no status.
    const status = /^upstream-refused-(\d{3})$/.exec(refusedAck.reason)?.[1] ?? 'status unknown';
    problems.push(refusedAck.reason === 'provider-refused'
      ? 'the model provider refused the @mention\'s content, and the CLI acked it as refused: the gateway or model, not Commonly'
      : `the gateway or model refused the turn (upstream ${status}), and the CLI acked it as refused: the model route, not Commonly`);
  } else if (mention && (!reply || !ack) && modelFailure) {
    cause = 'model';
    const { failureClass, upstreamStatus } = modelFailure;
    const certain = upstreamStatus !== null || failureClass === 'proxy_refused' || failureClass === 'content_refused';
    problems.push(certain
      ? `the gateway or model refused the turn (${[failureClass, upstreamStatus !== null ? `upstream ${upstreamStatus}` : null]
        .filter(Boolean).join(', ')}): the model route, not Commonly`
      : `the turn failed as ${failureClass} with no upstream status: most likely the model route, though a failed `
        + 'Commonly API call reads the same, so check the failed line in the log');
  } else if (mention && (!reply || !ack) && failed.length) {
    cause = 'harness';
    problems.push(failed.some((t) => t.failureClass === 'proxy_route_refused')
      ? "the CLI's provider proxy refused a route the harness called: a mismatch between the harness and the CLI's provider route, not the gateway or the model"
      : `the agent's turn failed (${failed[0].failureClass}) without a model refusal: most likely the harness`);
  } else if (mention && (!reply || !ack)) {
    // Commonly's only when it was asked and didn't deliver: an event never
    // handed over, or an ack the server answered with an error. An ack that
    // threw on the network leaves no row, so no row means none reached the server.
    const ackRefused = !ack && acks.some((a) => mentionEvents.some((e) => e.eventId === a.eventId));
    cause = !mentionEvents.length || ackRefused ? 'commonly' : 'unclear';
    if (cause === 'unclear' && ack) {
      const how = [ack.outcome, ack.reason].filter(Boolean).join(', ');
      problems.push(`the turn ended without a reply, and the CLI acked it${how ? ` as ${how}` : ''}`);
    } else if (cause === 'unclear' && reply) {
      problems.push('the agent replied, but no ack reached the server: the CLI hung, exited, or logged "Ack failed"');
    } else if (cause === 'unclear') {
      problems.push('the CLI was handed the @mention, but its turn never finished and it logged no failure: '
        + 'it hung, outlasted the walk, or the CLI exited');
    }
  }
  if (!mention) problems.push(`no ${handle} mention from a person yet`);
  else if (!reply) problems.push('no reply from the agent after the @mention');
  if (!ack) problems.push('the @mention was never acknowledged');
  return {
    passed: problems.length === 0,
    cause,
    mention,
    reply,
    ack,
    answerSeconds: mention && reply ? Math.round((timeOf(reply) - timeOf(mention)) / 1000) : null,
    problems,
  };
};

/** One line naming a failed walk's cause, for the log. */
export const describeCause = (cause, harnessLabel = 'the harness') => ({
  model: 'verdict: the model route failed (the gateway, the model, or the CLI\'s proxy in front of them)',
  harness: `verdict: ${harnessLabel}'s turn failed without a model refusal`,
  commonly: 'verdict: no turn failed, so the missing reply or ack is Commonly\'s delivery',
  unclear: `verdict: ${harnessLabel} was handed the @mention, and nothing names whose failure this was; read the lines above`,
}[cause] || null);
