// The report as a short table.
const cell = (text) => String(text ?? '').replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\n/g, ' ');

/** Shards run different cases, kills or faults, so their results only need putting together. */
export function merge(reports, expected) {
  const problems = reports.filter((r) => r.faulty).map((r) => `part ${r.shard}: ${r.faulty}`);
  if (reports.length < expected) problems.push(`${expected - reports.length} of ${expected} parts sent no report`);
  const good = reports.filter((r) => !r.faulty);
  const randoms = good.map((r) => r.random).filter(Boolean);
  const sum = (key) => randoms.reduce((total, r) => total + r[key], 0);
  return {
    mode: reports[0]?.mode || 'unknown',
    waitMs: reports[0]?.waitMs,
    faulty: problems.join('\n\n') || null,
    partly: problems.length > 0 && good.length > 0,
    rows: randoms.length ? joinRandom(good.flatMap((r) => r.rows)) : good.flatMap((r) => r.rows),
    ...(randoms.length ? { random: { seed: randoms.map((r) => r.seed).join(', '), sent: sum('sent'), landed: sum('landed'), losses: addLosses(randoms.map((r) => r.losses)), ...addTraffic(randoms) } } : {}),
    // A missed fault is listed too: it's what the reader needs to see.
    ...(reports.some((r) => r.faults) ? { faults: reports.flatMap((r) => r.faults || []) } : {}),
  };
}

function addTraffic(parts) {
  const refused = {};
  for (const [status, n] of parts.flatMap((r) => Object.entries(r.traffic?.refused || {}))) refused[status] = (refused[status] || 0) + n;
  return {
    open: parts.flatMap((r) => r.open || []),
    tooQuiet: parts.reduce((n, r) => n + (r.tooQuiet || 0), 0),
    slowestMs: Math.max(0, ...parts.map((r) => r.slowestMs || 0)),
    traffic: { sent: parts.reduce((n, r) => n + (r.traffic?.sent || 0), 0), refused },
  };
}

function loadLine({ open = [], tooQuiet = 0, slowestMs = 0, traffic = {} }) {
  const counts = [...open].sort((x, y) => x - y);
  const refused = Object.entries(traffic.refused || {}).map(([status, n]) => `${n} with ${status}`).join(', ');
  return [
    counts.length ? `Load requests open in the killed server at those kills: lowest ${counts[0]}, middle ${counts[Math.floor(counts.length / 2)]}, highest ${counts.at(-1)}.` : 'No kill counted, so there is no number of open load requests.',
    `${tooQuiet} more kills had fewer than 3 open and don't count.`,
    `The load sent ${traffic.sent || 0} requests; the server refused ${refused || 'none'}.`,
    `The slowest owed wake that came took ${(slowestMs / 1000).toFixed(0)} s of the wait.`,
  ].join(' ');
}

function addLosses(parts) {
  const all = {};
  for (const [action, { lost, landed }] of parts.flatMap((part) => Object.entries(part || {}))) {
    all[action] ||= { lost: 0, landed: 0 };
    all[action].lost += lost;
    all[action].landed += landed;
  }
  return all;
}

/** The report for each expected mode. One that sent nothing is said to have no result. */
export function allModes(reports, expected, modes) {
  const known = [...new Set([...modes, ...reports.map((r) => r.mode)])];
  return known.map((mode) => {
    const parts = reports.filter((r) => r.mode === mode);
    return parts.length ? toMarkdown(merge(parts, expected)) : `## Kill test: ${mode}\n\n**This mode has no result: none of its ${expected} parts sent a report.**\n`;
  }).join('\n');
}

/** Every part of a random run draws from the same cases: one row per case, the worst verdict wins. */
function joinRandom(rows) {
  const worst = (r) => ['broken (without a kill)', 'broken', 'kept', 'not tested'].indexOf(r.verdict);
  const joined = new Map();
  for (const row of rows) {
    const key = [row.rule, row.part, row.action, row.variant].join('/');
    const had = joined.get(key);
    if (!had) { joined.set(key, { ...row }); continue; }
    const kills = (had.killsLanded || 0) + (row.killsLanded || 0);
    const brokenGaps = [...(had.brokenGaps || []), ...(row.brokenGaps || [])];
    joined.set(key, {
      ...(worst(row) < worst(had) ? row : had), killsLanded: kills, reminders: had.reminders + row.reminders, ...(brokenGaps.length ? { brokenGaps } : {}),
    });
  }
  return [...joined.values()];
}

export function toMarkdown(report) {
  const lines = [`## Kill test: ${report.mode}`, ''];
  if (report.faulty) lines.push(report.partly ? '**A part of the test itself failed. Only the other parts are listed.**' : '**The test itself failed. Nothing below counts.**', '', '```', report.faulty.slice(0, 3000), '```', '');
  if (report.faults) {
    lines.push('Each planted fault must be caught by its own rule and by no other.', '', '| planted fault | where it goes | the rule that must catch it | caught | what went wrong |', '|---|---|---|---|---|');
    for (const f of report.faults) lines.push(`| ${[f.what, f.where, f.rule, f.caught ? `**yes** (${f.seenIn} results)` : '**NO**', f.problems.join('. ')].map(cell).join(' | ')} |`);
    return `${lines.join('\n')}\n`;
  }
  if (report.random) {
    const actions = Object.entries(report.random.losses || {}).sort(([a], [b]) => a.localeCompare(b));
    const total = (key) => actions.reduce((n, [, one]) => n + one[key], 0);
    lines.push(`**${total('lost')} of ${total('landed')} landed kills lost something.** Each kill counts once. Rules that are broken without a kill too are left out.`, '');
    if (actions.length) lines.push('| action | kills that lost something | landed kills |', '|---|---|---|', ...actions.map(([action, one]) => `| ${cell(action)} | ${one.lost} | ${one.landed} |`), '');
  }
  if (report.random) lines.push(`${report.random.landed} random kills landed between a request's first and last write, of ${report.random.sent} sent. Seeds: ${report.random.seed}.`, '', loadLine(report.random), '');
  const count = (start) => report.rows.filter((r) => r.verdict.startsWith(start)).length;
  lines.push(`${count('kept')} kept, ${count('broken')} broken, ${count('not tested')} not tested. A broken rule is a result about the server; it doesn't fail this job.${report.waitMs ? ` "Never came" means: not within ${report.waitMs / 1000} s, with both servers running and the server's own times shortened.` : ''}`, '');
  lines.push('| rule | what is owed | action | agents | result | what was missing, and where | kills landed | reminders |', '|---|---|---|---|---|---|---|---|');
  for (const r of report.rows) {
    const where = [r.missing, r.brokenGaps && `at ${r.brokenGaps.join('; ')}`, r.gaps && `gaps: ${r.gaps}`,
      r.sometimesWritten && `write not always made: ${r.sometimesWritten.join('; ')}`].filter(Boolean).join('. ');
    lines.push(`| ${[r.rule, r.part, r.action, r.variant, `**${r.verdict}**`, where, r.killsLanded ?? 0, r.reminders].map(cell).join(' | ')} |`);
  }
  return `${lines.join('\n')}\n`;
}
