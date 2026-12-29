const { makePlan, runPlan } = require('./world');
const { check, RULES, STATES } = require('./rules');
const { shrink } = require('./shrink');
const { createReference } = require('./reference');
const { makeFailingPlan, runFailingPlan } = require('./failing');
const { checkFailing, FAILING_RULES } = require('./failing-rules');
const { createFailingReference } = require('./failing-reference');
const { WAKING_RULES, WAKING_SCENES, playScene } = require('./waking');

/** Runs one plan against a fresh server and returns what broke, if anything. */
async function simulate(plan, createAdapter) {
  const adapter = await createAdapter();
  const history = await runPlan(plan, adapter);
  return { history, broken: check(history, adapter.limits) };
}

/** The same for rule 23, which has a small world of its own. */
async function simulateFailing(plan, createAdapter) {
  const adapter = await createAdapter();
  const history = await runFailingPlan(plan, adapter);
  return { history, broken: checkFailing(history, plan, adapter.limits) };
}

module.exports = {
  makePlan, runPlan, check, RULES, STATES, shrink, simulate, createReference,
  makeFailingPlan, runFailingPlan, checkFailing, FAILING_RULES, simulateFailing, createFailingReference,
  WAKING_RULES, WAKING_SCENES, playScene,
};
