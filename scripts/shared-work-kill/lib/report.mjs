// The report as a short table.
const cell = (text) => String(text ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ');

export function toMarkdown(report) {
  const lines = [`## Kill test: ${report.mode}`, ''];
  if (report.faulty) lines.push('**The test itself failed. Nothing below counts.**', '', '```', report.faulty.slice(0, 1500), '```', '');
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
