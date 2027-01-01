/**
 * F877: an agent whose Commonly tools aren't ready on this computer keeps its
 * messages and answers them once they are.
 *
 * Its adapter refuses such a turn before any model runs (mcp-home.js
 * PUBLIC_MCP_UNAVAILABLE_CODE), so nothing about the messages failed. Counted as
 * a failed turn, three of those in a row handed them back to the server, and
 * after three hand-backs the server gave up on them. The run loop waits instead:
 * no turn starts, what it holds is renewed, and the tools are prepared again in
 * the background. This file keeps what the wait has to remember, also from one
 * wait to the next; the loop does the polling and the posting.
 */
import { COMMONLY_MCP_SERVER_NAME } from './default-environment.js';
import {
  PUBLIC_MCP_UNAVAILABLE_CODE, STALE_LOCK_MS, WARM_RESULTS, kickWarm, planMcpSpawn, resolveHomeDir, runsFromHome,
} from './mcp-home.js';

/** Between two tries to prepare the tools. */
export const TOOLS_PREPARE_EVERY_MS = 5 * 60 * 1000;
/** How long a person's message waits before its pod is told why. */
export const TOOLS_WAIT_NOTICE_AFTER_MS = 3 * 60 * 1000;
/**
 * How long the loop claims nothing new after it gave a message back, so another
 * agent can be asked first. The server asks the next one within two minutes.
 */
export const TOOLS_WAIT_QUIET_MS = 3 * 60 * 1000;

/**
 * The command of the tools a refused turn is waiting for, or null when waiting
 * can't bring them: another failure, a server of the owner's own, or ours at a
 * version the owner pinned. Only our own server is prepared here.
 */
export const toolsToWaitFor = (error, environment) => {
  if (error?.code !== PUBLIC_MCP_UNAVAILABLE_CODE) return null;
  const missing = Array.isArray(error.servers) ? error.servers : [];
  if (!missing.length || missing.some((name) => name !== COMMONLY_MCP_SERVER_NAME)) return null;
  const servers = Array.isArray(environment?.mcp) ? environment.mcp : [];
  const command = servers.find((server) => server?.name === COMMONLY_MCP_SERVER_NAME)?.command;
  return runsFromHome(command) ? command : null;
};

/**
 * A message that names nobody and that this agent was only asked first. Someone
 * else may answer it while this one can't. One another agent passed on
 * ('handoff') has nobody left to go to.
 */
export const canGoToAnother = (event) => event?.type === 'message.posted'
  && Boolean(event.payload?.unnamed) && event.payload.unnamed !== 'handoff';

/**
 * The scheduled check-ins that a later one in the same pod repeats word for word.
 * One says all that the others would, and they'd take places that messages need.
 */
export const repeatedCheckIns = (events) => {
  const said = (event) => JSON.stringify([event.podId, event.payload?.trigger, event.payload?.content]);
  const checkIns = events.filter((event) => event.type === 'heartbeat');
  const newest = new Map(checkIns.map((event) => [said(event), event]));
  return checkIns.filter((event) => newest.get(said(event)) !== event);
};

const REASONS = {
  [WARM_RESULTS.REGISTRY_UNAVAILABLE]: 'npm couldn\'t look up their newest version. Check that npm works on this computer and can reach its registry',
  [WARM_RESULTS.INSTALL_FAILED]: 'npm couldn\'t install them',
  [WARM_RESULTS.PROBE_FAILED]: 'npm installed them, but they didn\'t start',
};
const reasonFor = (result) => {
  const folder = resolveHomeDir();
  if (REASONS[result]) return REASONS[result];
  if (result === WARM_RESULTS.LOCKED) {
    return `${folder} can't be written to, or something else has been preparing them there for a long time`;
  }
  // The newest version is noted as installed, yet there is nothing to start.
  if (result === WARM_RESULTS.CURRENT) return `the copy in ${folder} is incomplete. Delete that folder, and they are fetched again`;
  return 'the step that prepares them didn\'t finish';
};

/** Prepare them in a child of its own, so neither the loop nor a stop waits for npm. */
export const prepareInBackground = ({ apiUrl } = {}) => new Promise((resolve) => {
  if (!kickWarm({ apiUrl, onResult: resolve })) resolve(null);
});

const isReady = (command) => planMcpSpawn(command).source === 'home';

/**
 * Whether a failed request says nothing yet, so the same one is worth sending
 * again: no connection, a server error, a limit, a rejected key (three of those
 * stop the run). Any other refusal is an answer, as from an older server that
 * doesn't know the request.
 */
export const mayAnswerLater = (error) => {
  const status = error?.status;
  return !(status >= 400 && status < 500) || [401, 403, 408, 429].includes(status);
};

export const createToolsWait = ({
  log = () => {}, apiUrl = null, ready = isReady, prepare = prepareInBackground, now = () => Date.now(), onReady = () => {},
} = {}) => {
  let command = null;
  // The refused turn found a copy it couldn't use, so "ready" says nothing yet.
  let refusedWithACopy = false;
  let said = null;
  // The last way preparing them ended: undefined before the first, null when it never said.
  let reason;
  let preparing = false;
  let preparedAt = -Infinity;
  let lockedSince = null;
  let quietUntil = -Infinity;
  // Event id to when this wait first held it, on this computer's clock.
  const heldSince = new Map();
  const givenBack = new Set();
  const idOf = (event) => String(event._id);

  const say = (what, line) => {
    if (said !== what) log(`[inbox.batch] ${line}`);
    said = what;
  };
  const prepared = (result) => {
    preparing = false;
    lockedSince = result === WARM_RESULTS.LOCKED ? lockedSince ?? now() : null;
    if (!command) return;
    if (ready(command)) {
      onReady();
      return;
    }
    // Something else is preparing them, most often the refused turn's own try.
    // It is looked at again at the next check, and named once it can't be that.
    if (result === WARM_RESULTS.LOCKED) {
      preparedAt = -Infinity;
      if (now() - lockedSince <= STALE_LOCK_MS) return;
    }
    if (result !== reason) log(`[inbox.batch] Commonly's tools aren't ready yet: ${reasonFor(result)}.`);
    reason = result;
  };

  return {
    get waiting() { return command !== null; },
    /** A turn was refused over `tools`, and `events` wait with this loop. */
    start(tools, events) {
      command = tools;
      refusedWithACopy = ready(command);
      const ids = new Set(events.map(idOf));
      for (const id of heldSince.keys()) if (!ids.has(id)) heldSince.delete(id);
      for (const id of givenBack) if (!ids.has(id)) givenBack.delete(id);
      if (refusedWithACopy) {
        say('unusable', 'Commonly\'s tools are on this computer, but this agent couldn\'t use them, so its turn '
          + 'didn\'t start. Its messages wait, and it keeps trying.');
      } else {
        say('missing', 'Commonly\'s tools aren\'t ready on this computer, so no turn can start. Messages wait and are '
          + 'answered once they are; preparing them now, then every 5 minutes.');
      }
      this.prepare();
    },
    /**
     * Whether a turn can start now. The first look after a refusal comes a full
     * step later, and tools that were there but refused also wait until another
     * agent had time to be asked: a turn would claim what just went back.
     */
    get ready() { return ready(command) && !(refusedWithACopy && this.quiet); },
    delayMs(stepMs) { return !refusedWithACopy && ready(command) ? 0 : stepMs; },
    end() {
      command = null;
      reason = undefined;
      preparedAt = -Infinity;
      quietUntil = -Infinity;
      if (said !== 'unusable') say('ready', 'Commonly\'s tools are ready; answering what waited.');
    },
    /** A model turn ran: the next wait is a new one, and says so. */
    turnRan() { said = null; },
    prepare() {
      if (preparing || ready(command) || now() - preparedAt < TOOLS_PREPARE_EVERY_MS) return;
      preparing = true;
      preparedAt = now();
      Promise.resolve(prepare({ apiUrl })).catch(() => null).then(prepared);
    },
    /** The messages to give back now. */
    toGiveBack(events) { return events.filter((event) => canGoToAnother(event) && !givenBack.has(idOf(event))); },
    /** The server answered about these. Each only once: one that returns was taken by nobody. */
    offered(events) { for (const event of events) givenBack.add(idOf(event)); },
    gaveBack() { quietUntil = now() + TOOLS_WAIT_QUIET_MS; },
    get quiet() { return now() < quietUntil; },
    hold(events) {
      for (const event of events) if (!heldSince.has(idOf(event))) heldSince.set(idOf(event), now());
    },
    longHeld(event) { return now() - (heldSince.get(idOf(event)) ?? now()) >= TOOLS_WAIT_NOTICE_AFTER_MS; },
  };
};
