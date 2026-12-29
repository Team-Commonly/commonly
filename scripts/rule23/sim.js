// Research's rule 23 checker against F853's decisions. SEEDS=n node sim.js
const path = require('path');
const R = path.resolve(__dirname, '../..');
const B = `${R}/backend`;
require(`${B}/node_modules/ts-node`).register({ transpileOnly: true, compilerOptions: { module: 'commonjs' } });
if (process.env.FAULT) {
  const M = require('module'); const old = M._resolveFilename;
  M._resolveFilename = function f(req, ...rest) { return old.call(this, req.endsWith('services/agentRunBackoff') ? `${B}/services/zzFault` : req, ...rest); };
}
const { makeFailingPlan, simulateFailing } = require(`${R}/packages/shared-work-sim/src`);
const { createMemoryBackoff } = require(`${B}/__tests__/utils/runBackoffMemory`);
const { BACKOFF, ADMINS } = require(`${B}/services/agentRunBackoff`);
const adapter = () => {
  let mem; let run; let ids = 0; const agents = new Map(); const said = [];
  let heard = 0;
  const sync = () => { for (const { owner, ...one } of mem.said.slice(heard)) said.push(owner === ADMINS ? { ...one, to: 'admins' } : { ...one, ...(owner ? { owner } : {}) }); heard = mem.said.length; };
  const start = async (a, scheduled, wrote) => {
    const failed = a.failed.splice(0);
    const r = await run(a.id, { scheduled, wrote: wrote.map((w) => w.id), failed });
    if (scheduled) a.last = mem.now();
    if (!r.ok) a.failed.unshift(...failed);
    if (r.silent) return;
    mem.ran({ agent: a.id, ok: Boolean(r.ok), cause: r.cause, service: a.service, scheduled });
    if (r.ok) return;
    for (const w of wrote) {
      if (w.kind === 'task') said.push({ to: 'task', id: w.id });
      else if (w.from === 'person') said.push({ to: 'person', id: w.id });
      if (w.from !== 'person') agents.get(w.from).failed.push(w.id);
    }
  };
  return {
    limits: { ...BACKOFF, soonMs: 1800000, skipsQuiet: false },
    start: async (s) => {
      run = s.run;
      s.agents.forEach((a) => agents.set(a.id, { ...a, last: 0, failed: [] }));
      mem = createMemoryBackoff({ sharedCause: (c) => ['down', 'timeout'].includes(c), ownerOf: (id) => agents.get(id).owner ?? ADMINS });
    },
    advanceTime: async (ms) => mem.advance(ms),
    tick: async () => {
      const due = [...agents.values()].filter((a) => a.everyMs && mem.now() - a.last >= a.everyMs);
      const held = await mem.waiting(due.map((a) => a.id));
      for (const a of due) if (!held.has(a.id)) await start(a, true, []);
      await mem.pass(); sync();
    },
    write: async ({ from, to, kind }) => { ids += 1; const w = { id: `${kind[0]}${ids}`, from, kind }; await start(agents.get(to), false, [w]); return w.id; },
    told: async () => said,
  };
};
(async () => {
  const n = Number(process.env.SEEDS) || 100; let bad = 0; let crashed = 0; let unexplained = 0; const seen = {};
  for (let seed = Number(process.env.ONE)||1; seed <= (Number(process.env.ONE)||n); seed += 1) {
    const plan = makeFailingPlan({ seed });
    let result;
    try { result = await simulateFailing(plan, adapter); } catch (error) {
      crashed += 1;
      const nobody = plan.steps.flatMap((one) => one.writes).filter((one) => !plan.agents.some((agent) => agent.id === one.to)).length;
      if (crashed <= 40) console.log('CRASH seed', seed, error.message, 'writes to nobody:', nobody, 'agents in the first trouble:', plan.trouble[0].agents.length);
      if (!nobody) unexplained += 1;
      continue;
    }
    const { broken, history } = result;
    history.filter((o) => o.op === 'told').forEach((o) => { const k = `${o.to} ${o.says || ''}`; seen[k] = (seen[k] || 0) + 1; });
    seen.checks = (seen.checks || 0) + history.filter((o) => o.op === 'check').length;
    if (broken.length) { bad += 1; if (bad <= (Number(process.env.SHOW) || 40)) console.log('seed', seed, JSON.stringify(broken.slice(0, 3))); }
  }
  console.log({ seeds: n, bad, crashed, unexplained, seen });
})();
