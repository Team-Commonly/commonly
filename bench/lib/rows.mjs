// One line per run for the analysis. An empty cell means nobody knows. A lost
// run keeps its line, without a result.
import { orderOf } from './plan.mjs';

const COLUMNS = ['run', 'task', 'step', 'arm', 'order', 'extra', 'minutes', 'correct', 'regraded', 'own_broken', 'usd', 'usd_max', 'restarts', 'limit_reached', 'capped', 'cap_usd', 'lost', 'replaces'];

const flag = (yes) => (yes ? 1 : '');
// Nothing known and nothing spent are different: a run whose agents never
// started cost 0, and one that lost its records did not.
function dollars({ usd, usd_max: most }) {
  if (usd === null || most === null) return { usd: '', usd_max: '' };
  return { usd: usd === 0 && most > 0 ? '' : usd, usd_max: most };
}

export function rowOf(record) {
  const { run, lost } = record;
  if (record.error) throw new Error(`run ${run} broke in the runner itself, so it has no result yet: ${record.error}`);
  const about = {
    run, task: record.task, step: parseInt(record.step, 10), arm: record.arm, order: orderOf(record), extra: flag(record.extra), cap_usd: record.cap_usd, lost: lost ?? '', replaces: record.replaces ?? '',
  };
  if (!(record.cap_usd > 0)) throw new Error(`run ${run} has no dollar cap on record`);
  if (Number.isNaN(about.step)) throw new Error(`run ${run} belongs to step ${record.step}, which is not counted`);
  const news = record.agents.map((a) => a.restart_limit_reached);
  const counts = { restarts: record.restarts, limit_reached: news.reduce((a, b) => a + b, 0) };
  if (lost) return { ...about, ...counts, minutes: '', correct: '', regraded: '', own_broken: '', usd: '', usd_max: '', capped: '' };
  if (record.result.pass === null) throw new Error(`run ${run}: the grader broke, so nobody knows whether it is correct`);
  return { ...about, ...counts, minutes: record.minutes, correct: Number(record.result.pass), regraded: flag(record.result.regraded), own_broken: flag(record.result.own_tests_compile === false), ...dollars(record), capped: flag(record.cap_reached) };
}

export const toCsv = (rows) => `${[COLUMNS, ...rows.map((row) => COLUMNS.map((key) => row[key]))].map((cells) => cells.join(',')).join('\n')}\n`;
