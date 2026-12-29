/**
 * F853: the back-off's history and notices, kept in memory, for the tests that
 * drive its decisions without a database. Production reads the same answers
 * from AgentRun and AttentionItem (agentRunBackoffService).
 *
 * Every run gets a moment of its own, a hair after the one before, so two runs
 * in one tick keep their order.
 */
const { createRunBackoff } = require('../../services/agentRunBackoff');

const createMemoryBackoff = ({ sharedCause, ownerOf }) => {
  const runs = [];
  const said = [];
  const toldAgents = new Map();
  const toldOutages = new Map();
  let now = 0;
  let moments = 0;
  const moment = () => { moments += 1; return now + moments * 1e-4; };
  const oks = (service) => runs.filter((one) => one.ok && one.service === service).map((one) => one.at);
  const lastOf = (agent) => runs.filter((one) => one.agent === agent && one.ok).pop() || null;

  const history = {
    failedSince: async (since, agents) => runs.filter((one) => !one.ok && one.at >= since && (!agents || agents.includes(one.agent))),
    streak: async (agent) => {
      const from = lastOf(agent)?.at ?? -1;
      const failed = runs.filter((one) => one.agent === agent && !one.ok && one.at > from);
      return { count: failed.length, runs: failed };
    },
    lastWorked: async (agent) => lastOf(agent)?.at ?? null,
    lastOk: async (service, before) => oks(service).filter((at) => at < before).pop() ?? null,
    firstOk: async (service, after) => oks(service).find((at) => at > after) ?? null,
    failures: async (cause, service, after, before) => runs
      .filter((one) => !one.ok && one.cause === cause && one.service === service && one.at > after && one.at < before),
    lastTry: async (service) => runs.filter((one) => one.service === service).pop()?.at ?? null,
    // Its run starts at once here, so there is nothing to remember.
    trying: () => undefined,
  };
  const notices = {
    toldAgents: async () => [...toldAgents.values()],
    toldOutages: async () => [...toldOutages.values()],
    ownerOf: async (agent) => ownerOf(agent),
    ownerHears: async (owner, agents, says) => {
      said.push({ to: 'owner', owner, agents: agents.map((one) => one.agent), says });
      for (const { agent } of agents) {
        if (says === 'failing') toldAgents.set(agent, { agent, owner, at: moment() });
        else toldAgents.delete(agent);
      }
    },
    adminsHear: async ({ cause, service, since }, says) => {
      said.push({ to: 'admins', cause, service, says });
      if (says === 'failing') toldOutages.set(`${cause} ${service}`, { cause, service, since });
      else toldOutages.delete(`${cause} ${service}`);
    },
  };
  const backoff = createRunBackoff({ history, notices, sharedCause });
  return {
    said,
    runs,
    now: () => now,
    advance: (ms) => { now += ms; },
    ran: (run) => { runs.push({ service: 'm1', scheduled: true, cause: '', ...run, at: moment() }); },
    waiting: (agents) => backoff.waiting(agents, now + moments * 1e-4),
    pass: () => backoff.pass(now + moments * 1e-4),
  };
};

module.exports = { createMemoryBackoff };
