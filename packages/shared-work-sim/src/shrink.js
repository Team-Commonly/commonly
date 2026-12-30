/**
 * Cuts a failing plan down to a short one that still breaks the same rule:
 * drop ever smaller runs of steps, then single acts, until nothing more goes.
 */
async function shrink(plan, stillBroken) {
  let best = plan;
  const attempt = async (steps) => {
    const next = { ...best, steps };
    if (!await stillBroken(next)) return false;
    best = next;
    return true;
  };
  let before;
  do {
    before = JSON.stringify(best);
    for (let size = Math.ceil(best.steps.length / 2); size >= 1; size = size === 1 ? 0 : Math.ceil(size / 2)) {
      for (let at = best.steps.length - size; at >= 0; at -= size) {
        const cut = best.steps.slice(at, at + size);
        // Keep the time that passed: often it is the time that breaks things.
        const wait = cut.reduce((sum, step) => sum + step.wait, 0);
        const rest = [...best.steps.slice(0, at), ...best.steps.slice(at + size)];
        if (await attempt(rest)) continue;
        if (at < rest.length && wait) {
          const moved = rest.map((step, n) => (n === at ? { ...step, wait: step.wait + wait } : step));
          await attempt(moved);
        }
      }
    }
    for (let n = best.steps.length - 1; n >= 0; n -= 1) {
      for (let k = best.steps[n].acts.length - 1; k >= 0; k -= 1) {
        // The last one may go too: sometimes only the time that the step takes matters.
        await attempt(best.steps.map((step, i) => (i === n ? { ...step, acts: step.acts.filter((_, j) => j !== k) } : step)));
      }
    }
  } while (JSON.stringify(best) !== before);
  return best;
}

module.exports = { shrink };
