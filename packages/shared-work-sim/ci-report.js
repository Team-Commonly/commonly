/**
 * Writes the results of .github/workflows/shared-work-sim.yml as one page:
 *
 *   node ci-report.js <folder with the .ndjson results>
 *
 * A promise that the server breaks is a result. It fails only when a plant was
 * missed, when a promise has no plant that only it reports and isn't named as one
 * without, or when something that should have run has no result. A plant whose code
 * isn't in the checkout is counted apart: it was neither caught nor missed. But if
 * the bug it stands for is no longer seen either, its code has probably come under
 * another name, and that fails too. So does a shape that is still counted apart when
 * no run shows it: the code that rules it out has probably come.
 */
const fs = require('fs');
const path = require('path');

const cell = (text) => String(text).replace(/[\\|]/g, '\\$&').replace(/\s+/g, ' ');

function report(results) {
  const of = (type) => results.filter((one) => one.type === type);
  const [planned] = of('plants');
  const plants = [...of('plant'), ...of('standIn')];
  const absent = of('absent');
  const runs = of('run');
  const page = ['# Shared work, simulated', ''];
  const problems = [];

  const missing = (planned?.names || []).filter((name) => ![...plants, ...absent].some((one) => one.name === name));
  const missed = plants.filter((one) => !one.ok);
  if (!planned) problems.push('no planted bug was run');
  if (missing.length) problems.push(`no result for ${missing.join(', ')}`);
  if (missed.length) problems.push(`missed: ${missed.map((one) => one.name).join(', ')}`);
  const [expected] = of('runs');
  if (!expected) problems.push('no seed was run on the code as it is');
  else if (runs.length < expected.count) problems.push(`${expected.count - runs.length} of ${expected.count} runs have no result`);
  if (runs.some((one) => !one.ok)) problems.push('in a run hardly any call worked');
  const aloneFor = (rule) => plants.filter((one) => one.alone && one.rule === rule).map((one) => one.name);
  const unproven = (planned?.every ? planned.rules : []).filter((rule) => !aloneFor(rule).length && !(planned.unproven || []).includes(rule));
  if (unproven.length) problems.push(`no plant that only ${unproven.join(', ')} reported`);
  // Fewer seeds may simply not have come across it.
  const enough = runs.length >= 20;
  const arrived = absent.filter(({ until }) => enough && until && !runs.some((run) => run.broken.some((one) => (
    one.rule === until[0] && !one.apart && new RegExp(until[1]).test(one.text)))));
  for (const { name, until } of arrived) {
    problems.push(`${name} is not planted, yet ${until[0]} no longer reports what is there without its code: the code has probably come under another name, so say which in its \`needs\``);
  }
  // Only the random runs do enough to show one of these, and the rarest shows in few of
  // them, so fewer runs could miss it by chance.
  const random = runs.filter((one) => !one.loop);
  for (const kind of random.length >= 150 ? expected?.apart || [] : []) {
    if (!random.some((run) => run.broken.some((one) => one.apart && one.kind === kind))) {
      problems.push(`${kind} is counted apart, yet none of ${random.length} runs shows it: what rules it out has probably come, so take it off the list`);
    }
  }
  const verdict = page.push('', '') - 2;
  if (absent.length) page.push(`${absent.length} not planted: the code isn't here yet (${absent.map((one) => one.name).join(', ')}). That shows nothing about them.`, '');

  page.push('## The code as it is', '', 'A promise that no line names was not seen broken here. That is no proof that it is kept.', '',
    '| Seed | Calls | Rule | Round | What happened |', '|---|---|---|---|---|');
  for (const {
    seed, loop, restarts, calls, broken,
  } of runs) {
    const name = `${seed}${loop ? `, loop "${loop}"` : ''}${restarts ? ', restarts' : ''}`;
    // One line for each rule: a loop breaks the same one again and again.
    const rules = [...new Set(broken.map((one) => `${one.rule}${one.apart ? ' (counted apart)' : ''}`))];
    if (!rules.length) page.push(`| ${name} | ${calls} | | | nothing broken |`);
    for (const rule of rules) {
      const same = broken.filter((one) => `${one.rule}${one.apart ? ' (counted apart)' : ''}` === rule);
      page.push(`| ${name} | ${calls} | ${rule} | ${same[0].step} | ${cell(same[0].text)}${same.length > 1 ? ` (and ${same.length - 1} more)` : ''} |`);
    }
  }

  const [scenes] = of('scenes');
  const played = of('scene');
  if (scenes && played.length < scenes.count) problems.push(`${scenes.count - played.length} of ${scenes.count} scenes have no result`);
  if (scenes) {
    page.push('', '## Agents that wake each other (rule 13)', '');
    if (scenes.absent) page.push("Not tested: the code that limits it isn't here yet.");
    else {
      page.push(`${played.filter((one) => one.state === 'kept').length} of ${scenes.count} scenes were kept.`);
      const others = played.filter((one) => one.state !== 'kept');
      if (others.length) page.push('', '| Scene | Seed | Result | What happened |', '|---|---|---|---|');
      for (const one of others) page.push(`| ${cell(one.scene)} | ${one.seed} | ${one.state}${one.rule ? `, ${one.rule}` : ''} | ${cell(one.text)} |`);
    }
  }

  page.push('', '## Planted bugs', '', '| Plant | What it does | Result | Seed | Round |', '|---|---|---|---|---|');
  for (const one of plants) {
    const result = one.type === 'standIn'
      ? `${one.ok ? 'clean' : '**not clean**'}: ${one.rules.join(', ')} ${one.before} times without it, ${one.after} with it`
      : (one.ok && `${one.rule}${one.alone ? ', alone' : `, with ${one.others.join(', ')}`}`) || '**missed**';
    page.push(`| ${one.name} | ${cell(one.says)} | ${result} | ${one.seed ?? ''} | ${one.step ?? ''} |`);
  }
  for (const one of absent) page.push(`| ${one.name} | ${cell(one.says)} | not planted: the code isn't here yet | | |`);
  page.push('', '## Each promise', '', '| Promise | Plants that only it reported | Not tried: the code isn\'t here yet |', '|---|---|---|');
  for (const rule of planned?.rules || []) {
    const waiting = absent.filter((one) => one.rules.includes(rule)).map((one) => `${one.name} (${cell(one.says)})`);
    page.push(`| ${rule} | ${aloneFor(rule).join(', ') || 'none: not shown that the simulation can tell'} | ${waiting.join('; ')} |`);
  }
  page[verdict] = problems.length ? `**The test itself is at fault:** ${problems.join('; ')}.` : 'Every bug that was planted was noticed.';
  return { page: `${page.join('\n')}\n`, problems };
}

function read(folder) {
  return fs.readdirSync(folder, { recursive: true }).map(String).filter((name) => name.endsWith('.ndjson')).sort()
    .flatMap((name) => fs.readFileSync(path.join(folder, name), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)));
}

if (require.main === module) {
  const folder = process.argv[2];
  const { page, problems } = report(fs.existsSync(folder) ? read(folder) : []);
  process.stdout.write(page);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, page);
  if (problems.length) process.exitCode = 1;
}

module.exports = { report };
