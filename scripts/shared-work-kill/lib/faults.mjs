// The test's own check: planted faults, and the one rule that must catch each.
// A fault runs in its own two servers (preload/faults.cjs) and is compared with
// a run of the same cases without it, so what is broken anyway doesn't count.
import { CLAIM_LINE } from './actions.mjs';

const WAKE = 'saved change and its wake';
const BACK = 'an unanswered delivery comes back';
const notWaiting = (action) => !action.keepsEvents;

export const faults = [
  { name: 'task wake lost', what: 'the wake for a task change is never saved', where: 'saving an event', rule: WAKE },
  // The delivery cases start from such a wake, and so do agents that finished a turn.
  { name: 'message wake lost', what: 'the wake for a message is never saved', where: 'saving an event', rule: 'saved message and its wake', cases: notWaiting, newAgentsOnly: true },
  // Two copies that are held go out as one wake, and nobody is told twice.
  { name: 'wake saved twice', what: 'a wake is saved twice under two ids', where: 'saving an event', rule: 'told once', scope: (r) => r.part !== CLAIM_LINE, cases: (action) => !action.holds },
  { name: 'held wake kept', what: 'a held wake is never sent on', where: 'sending on what was held', rule: 'saved message and its wake', cases: (action) => action.holds },
  { name: 'result lost', what: 'a finish saves its state but not its result', where: 'changing a task', rule: 'saved whole', scope: (r) => r.action.startsWith('finish') },
  { name: 'chat line lost', what: 'the line about a claim is never saved', where: 'saving a chat line (Postgres)', rule: 'saved change and its line in the chat' },
  // Without a kill nothing is missing: the server that made the claim writes the line itself.
  { name: 'claim line not owed', what: 'a claim is saved without the line that it owes', where: 'changing a task', rule: 'saved change and its line in the chat', afterOwn: true, cases: (action) => action.name === 'claim a task' },
  { name: 'silent delivery kept', what: 'a silent agent\'s delivery is never taken back', where: 'the clean-up job', rule: BACK },
  { name: 'old delivery accepted', what: 'closing an old delivery is accepted', where: 'closing an event', rule: 'only the latest delivery counts', scope: (r) => r.part === 'the old delivery' },
  // Elsewhere, events left open by the setup would come back and look like a second wake.
  { name: 'close not saved', what: 'closing is answered with yes but not saved', where: 'closing an event', rule: 'closed, or it comes back', cases: (action) => action.keepsEvents },
  // Today's server saves the creator a quiet line that rides along with their next wake.
  // That isn't a wake, so the rule is broken. So the check is turned round: tell
  // them from outside, and the rule must stop being reported as broken.
  {
    name: 'creator told', what: 'the creator is told from outside (the rule is broken without this)', where: 'saving an event, or what waits for a person', rule: 'the creator is told', mends: true,
    scope: (r) => r.part === 'the agent that created it' || r.action === 'block a task that a person created',
  },
  { name: 'kill never fires', what: 'the kill never happens', where: 'the kill itself', rule: 'nothing may be called tested', kills: true, cases: (action) => action.name === 'claim a task' },
  // Not in the server: the runner leaves its own traffic out.
  { name: 'load switched off', what: 'the background traffic never runs', where: 'the load of the random kills', rule: 'random kills count only under load', loadOff: true, cases: (action) => action.name === 'claim a task' },
  // Not in the server either: the runner kills only before the first write.
  { name: 'kills too early', what: 'every kill comes before anything is saved', where: 'the moment of the kills', rule: '"kept" needs a kill that put the rule at risk', tooEarly: true, cases: (action) => action.name === 'claim a task' },
];

const keyOf = (r) => [r.action, r.variant, r.rule, r.part].join(' / ');

/** Caught means: broken everywhere the rule was kept before, and no other rule newly broken. */
export function judgeFault(fault, before, now, hits) {
  const was = new Map(before.map((r) => [keyOf(r), r.verdict]));
  const scope = fault.scope || (() => true);
  const from = fault.mends ? 'broken' : 'kept';
  const to = fault.mends ? 'kept' : 'broken';
  const watched = now.filter((r) => r.rule === fault.rule && scope(r) && was.get(keyOf(r)) === from);
  const missed = watched.filter((r) => r.verdict !== to).map(keyOf);
  const others = [...new Set(now.filter((r) => r.verdict === 'broken' && was.get(keyOf(r)) !== 'broken' && r.rule !== fault.rule).map(keyOf))];
  const problems = [
    hits === 0 && 'the fault never took effect',
    !watched.length && 'nothing to compare: the rule wasn\'t seen the other way without the fault',
    missed.length && `not seen in: ${missed.join('; ')}`,
    others.length && `also broken: ${others.join('; ')}`,
  ].filter(Boolean);
  return { ...describe(fault), hits, seenIn: watched.length - missed.length, caught: problems.length === 0, problems };
}
const describe = ({ what, where, rule }) => ({ what, where, rule });

/** Without kills, a run that asked for them may claim nothing about its gaps. */
export function judgeNoKill(fault, rows, kills) {
  const wrong = rows.filter((r) => r.verdict !== 'not tested' || r.killsLanded).map((r) => `${r.rule}: ${r.verdict}`);
  const problems = [!kills && 'no kill was asked for', !rows.length && 'no results', wrong.length && `claimed: ${wrong.join('; ')}`].filter(Boolean);
  return { ...describe(fault), hits: kills, seenIn: rows.length - wrong.length, caught: problems.length === 0, problems };
}

/** Kills that put nothing at risk may prove nothing. */
export function judgeTooEarly(fault, rows) {
  const wrong = rows.filter((r) => r.verdict !== 'not tested').map((r) => `${r.rule}: ${r.verdict}`);
  const kills = Math.max(0, ...rows.map((r) => r.killsLanded || 0));
  const problems = [!kills && 'no kill landed', !rows.length && 'no results', wrong.length && `claimed: ${wrong.join('; ')}`].filter(Boolean);
  return { ...describe(fault), hits: kills, seenIn: rows.length - wrong.length, caught: problems.length === 0, problems };
}

/** Without its load, a random run may claim nothing, and must say it is at fault. */
export function judgeNoLoad(fault, { rows, random, faulty }) {
  const wrong = rows.filter((r) => !['not tested', 'broken (without a kill)'].includes(r.verdict) || r.killsLanded).map((r) => `${r.rule}: ${r.verdict}`);
  const problems = [
    !random.sent && 'no kill was sent', !rows.length && 'no results', random.landed && `${random.landed} kills were counted`,
    !/load didn't run/.test(faulty || '') && 'the missing load wasn\'t noticed', wrong.length && `claimed: ${wrong.join('; ')}`,
  ].filter(Boolean);
  return { ...describe(fault), hits: random.sent, seenIn: rows.length - wrong.length, caught: problems.length === 0, problems };
}
