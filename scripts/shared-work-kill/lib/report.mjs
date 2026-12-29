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
    ...(randoms.length ? { random: { seed: randoms.map((r) => r.seed).join(', '), sent: sum('sent'), landed: sum('landed') } } : {}),
    // A missed fault is listed too: it's what the reader needs to see.
    ...(reports.some((r) => r.faults) ? { faults: reports.flatMap((r) => r.faults || []) } : {}),
  };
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
  if (report.random) lines.push(`${report.random.landed} random kills landed between a request's first and last write, of ${report.random.sent} sent. Seeds: ${report.random.seed}.`, '');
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
