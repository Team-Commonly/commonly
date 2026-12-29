// The report as a short table.
const cell = (text) => String(text ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ');

/** Shards run different actions, so their rows only need putting together. */
export function merge(reports, expected) {
  const faults = reports.filter((r) => r.faulty).map((r) => `part ${r.shard}: ${r.faulty}`);
  if (reports.length < expected) faults.push(`${expected - reports.length} of ${expected} parts sent no report`);
  return { mode: reports[0]?.mode || 'unknown', faulty: faults.join('\n\n') || null, partly: faults.length > 0 && reports.some((r) => !r.faulty), rows: reports.filter((r) => !r.faulty).flatMap((r) => r.rows) };
}

export function toMarkdown(report) {
  const lines = [`## Kill test: ${report.mode}`, ''];
  if (report.faulty) lines.push(report.partly ? '**A part of the test itself failed. Only the other parts are listed.**' : '**The test itself failed. Nothing below counts.**', '', '```', report.faulty.slice(0, 1500), '```', '');
  const count = (start) => report.rows.filter((r) => r.verdict.startsWith(start)).length;
  lines.push(`${count('kept')} kept, ${count('broken')} broken, ${count('not tested')} not tested. A broken rule is a result about the server; it doesn't fail this job.`, '');
  lines.push('| rule | what is owed | action | agents | result | what was missing, and where | kills landed | reminders |', '|---|---|---|---|---|---|---|---|');
  for (const r of report.rows) {
    const where = [r.missing, r.brokenGaps && `at ${r.brokenGaps.join('; ')}`, r.gaps && `gaps: ${r.gaps}`,
      r.sometimesWritten && `write not always made: ${r.sometimesWritten.join('; ')}`].filter(Boolean).join('. ');
    lines.push(`| ${[r.rule, r.part, r.action, r.variant, `**${r.verdict}**`, where, r.killsLanded ?? 0, r.reminders].map(cell).join(' | ')} |`);
  }
  return `${lines.join('\n')}\n`;
}
