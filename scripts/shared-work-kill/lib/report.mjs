// The report as a short table.
import { killsOf } from './judge.mjs';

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
    ...(randoms.length ? { random: { seed: randoms.map((r) => r.seed).join(', '), sent: sum('sent'), ...addTraffic(randoms) } } : {}),
    kills: addKills(good.map((r) => killsOf(r.results || []))),
    skipped: good.flatMap((r) => r.skipped || []),
    polls: addPolls(good.map((r) => r.polls).filter(Boolean)),
    held: addHeld(good.map((r) => r.held).filter(Boolean)),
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

/** All parts' polls in one count. */
export function addPolls(parts) {
  const failed = {};
  for (const [status, n] of parts.flatMap((p) => Object.entries(p.failed))) failed[status] = (failed[status] || 0) + n;
  return { sent: parts.reduce((n, p) => n + p.sent, 0), failed };
}
/** All parts' owed wakes to an agent for whom the server held one. */
export const addHeld = (parts) => ({ owed: parts.reduce((n, p) => n + p.owed, 0), came: parts.reduce((n, p) => n + p.came, 0) });
const countsOf = (byStatus) => Object.entries(byStatus).map(([status, n]) => `${n} with ${status}`).join(', ');

function loadLine({ open = [], tooQuiet = 0, slowestMs = 0, traffic = {} }) {
  const counts = [...open].sort((x, y) => x - y);
  const refused = countsOf(traffic.refused || {});
  return [
    counts.length ? `Load requests open in the killed server at those kills: lowest ${counts[0]}, middle ${counts[Math.floor(counts.length / 2)]}, highest ${counts.at(-1)}.` : 'No kill counted, so there is no number of open load requests.',
    `${tooQuiet} more kills had fewer than 3 open and don't count.`,
    `The load sent ${traffic.sent || 0} requests; the server refused ${refused || 'none'}.`,
    `The slowest owed wake that came took ${(slowestMs / 1000).toFixed(0)} s of the wait.`,
  ].join(' ');
}

/** The kills of all parts, per action. */
function addKills(parts) {
  const all = {};
  for (const [action, one] of parts.flatMap((part) => Object.entries(part))) {
    all[action] ||= { landed: 0, saved: 0, lost: 0 };
    for (const key of Object.keys(all[action])) all[action][key] += one[key];
  }
  return all;
}

const lostOf = ({ saved, lost }) => (saved ? `${lost} (${Math.round((100 * lost) / saved)}%)` : '0');

function killLines(kills) {
  const actions = Object.entries(kills).sort(([a], [b]) => a.localeCompare(b));
  if (!actions.length) return [];
  const total = Object.values(addKills(actions.map(([, one]) => ({ all: one }))))[0];
  return [
    `**${total.landed} kills landed. ${total.saved} of them came after something was saved, and ${lostOf(total)} of those lost something.**`,
    'A kill before the action\'s own change was saved has nothing to lose, so the rate leaves it out. Each kill counts once. Rules that are broken without a kill too, or that couldn\'t be told without one, are left out.', '',
    '| action | kills landed | after something was saved | lost something |', '|---|---|---|---|',
    ...actions.map(([action, one]) => `| ${cell(action)} | ${one.landed} | ${one.saved} | ${lostOf(one)} |`), '',
  ];
}

/** The report for each expected mode. One that sent nothing is said to have no result. */
export function allModes(reports, expected, modes) {
  const known = [...new Set([...modes, ...reports.map((r) => r.mode)])];
  return known.map((mode) => {
    const parts = reports.filter((r) => r.mode === mode);
    return parts.length ? toMarkdown(merge(parts, expected)) : `## Kill test: ${mode}\n\n**This mode has no result: none of its ${expected} parts sent a report.**\n`;
  }).join('\n');
}

/**
 * Every part of a random run draws from the same cases: one row per case, the worst verdict wins.
 * A part that saw something it can't tell isn't made up for by the others.
 */
function joinRandom(rows) {
  const worst = (r) => ['broken (without a kill)', 'broken', 'doubt', 'nothing lost', 'not tested'].indexOf(r.doubt ? 'doubt' : r.verdict);
  const joined = new Map();
  for (const row of rows) {
    const key = [row.rule, row.part, row.action, row.variant].join('/');
    const had = joined.get(key);
    if (!had) { joined.set(key, { ...row }); continue; }
    const sum = (key) => (had[key] || 0) + (row[key] || 0);
    const brokenGaps = [...(had.brokenGaps || []), ...(row.brokenGaps || [])];
    joined.set(key, {
      ...(worst(row) < worst(had) ? row : had), killsLanded: sum('killsLanded'), killsSaved: sum('killsSaved'), killsAtRisk: sum('killsAtRisk'), reminders: sum('reminders'), ...(brokenGaps.length ? { brokenGaps } : {}),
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
  lines.push(...killLines(report.kills || killsOf(report.results || [])));
  if (report.random) lines.push(`${report.random.sent} random kills were sent. Only those that land between a request's first and last write, under load, are counted above. Seeds: ${report.random.seed}.`, '', loadLine(report.random), '');
  const count = (start) => report.rows.filter((r) => r.verdict.startsWith(start)).length;
  const quiet = count('kept (no kill');
  const good = report.random ? `${count('nothing lost')} with nothing lost` : `${count('kept') - quiet} kept`;
  lines.push(`${good}, ${count('broken')} broken, ${count('not tested')} not tested${quiet ? `, ${quiet} kept without a kill (the case has none)` : ''}. A broken rule is a result about the server; it doesn't fail this job.${report.waitMs ? ` "Never came" means: not within ${report.waitMs / 1000} s, with both servers running and the server's own times shortened.` : ''}`, '');
  if (report.polls?.sent) lines.push(`The agents sent ${report.polls.sent} polls while waiting; ${countsOf(report.polls.failed) || 'none'} failed.`, '');
  if (report.held?.owed) lines.push(`${report.held.owed} owed wakes were for an agent for whom the server held one, because agents woke one another too often. ${report.held.came} of them came, some after a longer wait.`, '');
  else if (report.held) lines.push('The server held none of the owed wakes.', '');
  if (report.skipped?.length) lines.push(`No kill in: ${report.skipped.join('; ')}.`, '');
  lines.push('| rule | what is owed | action | agents | result | what was missing, and where | kills landed | after something was saved | kills that put it at risk | reminders |', '|---|---|---|---|---|---|---|---|---|---|');
  for (const r of report.rows) {
    const where = [r.missing, r.brokenGaps && `at ${r.brokenGaps.join('; ')}`, r.gaps && `gaps: ${r.gaps}`,
      r.sometimesWritten && `write not always made: ${r.sometimesWritten.join('; ')}`].filter(Boolean).join('. ');
    lines.push(`| ${[r.rule, r.part, r.action, r.variant, `**${r.verdict}**`, where, r.killsLanded ?? 0, r.killsSaved ?? 0, r.killsAtRisk ?? 0, r.reminders].map(cell).join(' | ')} |`);
  }
  return `${lines.join('\n')}\n`;
}
