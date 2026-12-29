const { makePlan, runPlan } = require('./world');
const { check, RULES, STATES } = require('./rules');
const { shrink } = require('./shrink');
const { createReference } = require('./reference');

/** Runs one plan against a fresh server and returns what broke, if anything. */
async function simulate(plan, createAdapter) {
  const adapter = await createAdapter();
  const history = await runPlan(plan, adapter);
  return { history, broken: check(history, adapter.limits) };
}

module.exports = {
  makePlan, runPlan, check, RULES, STATES, shrink, simulate, createReference,
};
