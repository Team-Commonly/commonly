// What a case showed. Pure functions: no network, no clock.

export const isReminder = (event) => event?.payload?.assignedTaskWake === true;
export const isDigest = (event) => event?.deliveryMode === 'digest' || event?.payload?.boardDigest === true;
const textOf = (event) => String(event?.payload?.content || '');

/** Does this wake tell the agent about one of these tasks? */
export const aboutTask = (taskIds) => (event) => !isDigest(event)
  && taskIds.some((id) => event?.payload?.taskId === id || new RegExp(`\\b${id}\\b`).test(textOf(event)));
export const aboutMessage = (messageId) => (event) => !isDigest(event)
  && String(event?.payload?.messageId ?? '') === String(messageId);

/**
 * A wake owed to an agent: told, and told once.
 * The same event again is allowed. Two events for one change are not. The
 * server's reminder about open work is neither: it's counted apart.
 */
export function judgeWake(received, matches) {
  const all = [...received.values()].map((entry) => entry.event).filter(matches);
  const wakes = all.filter((event) => !isReminder(event));
  const reminders = all.length - wakes.length;
  const base = { wakes: wakes.length, reminders };
  if (wakes.length === 0) {
    return { ...base, verdict: 'broken', part: 'told', missing: reminders ? 'the wake never came; a reminder came later' : 'the wake never came' };
  }
  if (wakes.length > 1) return { ...base, verdict: 'broken', part: 'once', missing: `${wakes.length} different wakes for one change` };
  return { ...base, verdict: 'kept' };
}

/** The same as two answers: was the agent told, and was it told only once? */
export function toldAndOnce(received, matches, { killed }) {
  const seen = judgeWake(received, matches);
  const counts = { wakes: seen.wakes, reminders: seen.reminders };
  const told = seen.part === 'told' ? { ...counts, verdict: 'broken', missing: seen.missing } : { ...counts, verdict: 'kept' };
  if (seen.part === 'once') return { told, once: { ...counts, verdict: 'broken', missing: seen.missing } };
  // Without any wake a run says nothing about "once", unless a kill explains it.
  if (seen.wakes === 0 && !killed) return { told, once: { ...counts, verdict: null, missing: 'no wake came, so "once" was not seen' } };
  return { told, once: { ...counts, verdict: 'kept' } };
}

/** Every field a saved change must carry; an empty list means it was saved whole. */
export function judgeWhole(checks) {
  const wrong = Object.entries(checks).filter(([, fine]) => !fine).map(([name]) => name);
  return wrong.length ? { verdict: 'broken', part: 'whole', missing: `saved without: ${wrong.join(', ')}` } : { verdict: 'kept' };
}

/**
 * Did a person's activity show the change? New items that name the task count.
 * One item each in two places (the feed, and what waits for the person) is one telling.
 */
export function judgeActivity(items, before, names) {
  const known = new Set(before);
  const fresh = items.filter((item) => !known.has(`${item.place}/${item.id}`)
    && names.some((name) => new RegExp(`(^|[^A-Za-z0-9-])${name}($|[^A-Za-z0-9-])`).test(item.text)));
  if (!fresh.length) {
    return { told: { verdict: 'broken', missing: 'nothing in their activity' }, once: { verdict: null, missing: 'nothing came, so "once" was not seen' } };
  }
  const most = Math.max(...fresh.map((item) => fresh.filter((other) => other.place === item.place).length));
  return { told: { verdict: 'kept' }, once: most > 1 ? { verdict: 'broken', missing: `${most} items for one change` } : { verdict: 'kept' } };
}

/** Without a kill, was anything owed seen to be kept? If not, killing says nothing more. */
export const worthKilling = (found) => found.some((f) => f.verdict === 'kept');

/** Which confirmed write of a request was the action's own, counted from 1? 0 if none was. */
export const ownWrite = (lines, own) => 1 + lines.filter((l) => l.t === 'done' && l.ok).findIndex((l) => l.key.startsWith(`${own}:`) && l.changed !== 0);
export const OWN_LAST = 'its own write comes last, so no kill between two writes can come after it';

/** The gaps to try, from two runs without a kill. Writes seen in only one of them are optional. */
export function gapsOf(first, second) {
  const keys = (lines) => lines.filter((l) => l.t === 'done' && l.ok).map((l) => l.key);
  const [one, two] = [keys(first), keys(second)];
  const all = [...new Set([...one, ...two])];
  const always = (key) => one.includes(key) && two.includes(key);
  return [
    ...(all.length ? [{ at: 'before', required: true }] : []),
    ...all.map((key) => ({ at: `after:${key}`, required: always(key) })),
  ];
}

/** A random kill counts only if this many load requests were open in the killed server. */
export const LOAD_NEEDED = 3;

/** What the load broke by itself: kept without it, broken with it, and no kill in either. */
export function brokenByLoad(calm, loaded) {
  const keyOf = (r) => [r.rule, r.part, r.action, r.variant].join(' / ');
  const kept = new Set(calm.filter((r) => r.verdict === 'kept').map(keyOf));
  return [...new Set(loaded.filter((r) => r.gap === null && r.verdict === 'broken' && kept.has(keyOf(r))).map(keyOf))];
}

/** What a random run may say. Without its load it may say nothing. */
export function randomReport({ results, ...done }) {
  const idle = done.traffic.idle > 0;
  const rows = summarize(results, { repeats: 1 })
    .map((r) => (idle && r.verdict !== 'broken (without a kill)' ? { ...r, verdict: 'not tested', missing: 'the load didn\'t run', brokenGaps: undefined, killsLanded: 0, killsSaved: 0 } : r));
  const faulty = [
    idle && `the load didn't run in ${done.traffic.idle} actions`,
    done.spoiled.length && `the load itself broke: ${done.spoiled.join('; ')}`,
    done.saved < done.wanted && `only ${done.saved} of ${done.wanted} kills came after something was saved: ${done.sent} sent, ${done.landed} landed, ${done.tooQuiet} had fewer than ${LOAD_NEEDED} load requests open`,
    !done.sent && done.wanted > 0 && `no action here can be tested: ${OWN_LAST}`,
  ].filter(Boolean).join('. ') || null;
  return { rows, random: done, faulty };
}

/** Whose event the kill came right after, if that write names an agent: "b2", or "b1, the assigned agent". */
export function cutAfterEventOf(lines, nameOf) {
  const cut = lines.find((l) => l.t === 'kill');
  const write = cut && lines.find((l) => l.t === 'done' && l.key === cut.at);
  if (!write?.agent) return undefined;
  return `that write was for ${nameOf(write.agent)}${write.changed === 0 ? ', and it changed nothing' : ''}`;
}

/**
 * Per action: kills that landed, those of them after something was saved, and
 * those of these that lost something. A kill before the action's own write has
 * nothing to lose, unless something is lost all the same. A kill counts once, however many rules it broke, and what is
 * broken without a kill too is not its doing.
 */
export function killsOf(results) {
  const keyOf = (r) => [r.action, r.variant, r.rule, r.part].join('/');
  const always = new Set(results.filter((r) => r.gap === null && r.verdict === 'broken').map(keyOf));
  const kills = new Map();
  for (const r of results.filter((x) => x.gap !== null && x.landed)) {
    const kill = kills.get(r.run) || { action: r.action, saved: Boolean(r.saved), lost: false };
    if (r.verdict === 'broken' && !always.has(keyOf(r))) Object.assign(kill, { saved: true, lost: true });
    kills.set(r.run, kill);
  }
  const byAction = {};
  for (const { action, saved, lost } of kills.values()) {
    const one = byAction[action] ||= { landed: 0, saved: 0, lost: 0 };
    one.landed += 1;
    if (saved) one.saved += 1;
    if (lost) one.lost += 1;
  }
  return byAction;
}

/**
 * One line per rule and part. `results` holds one entry per owed thing per run:
 * { rule, part, action, variant, gap, landed, saved, verdict, missing, reminders }, gap null for a run without a kill.
 * "Kept" needs a kill that put the rule at risk: one that came after the action's own write.
 */
export function summarize(results, { repeats }) {
  const groups = new Map();
  for (const result of results) {
    const key = `${result.rule}\u0000${result.part}\u0000${result.action}\u0000${result.variant}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(result);
  }
  const rows = [];
  for (const group of groups.values()) {
    const { rule, part, action, variant } = group[0];
    const controls = group.filter((r) => r.gap === null);
    const row = { rule, part, action, variant };
    row.reminders = group.filter((r) => r.reminders > 0).length;
    const failed = controls.find((r) => r.verdict === 'broken');
    const unseen = controls.length === 0 || controls.some((r) => r.verdict !== 'kept' && r.verdict !== 'broken');
    if (failed) {
      rows.push({ ...row, verdict: 'broken (without a kill)', missing: failed.missing, gaps: 'not tested' });
      continue;
    }
    if (unseen) { rows.push({ ...row, verdict: 'not tested', missing: controls[0]?.missing || 'no run without a kill' }); continue; }
    const gaps = new Map();
    for (const r of group.filter((x) => x.gap !== null)) {
      if (!gaps.has(r.gap)) gaps.set(r.gap, { landed: 0, broken: [], required: r.required });
      const gap = gaps.get(r.gap);
      if (!r.landed) continue;
      gap.landed += 1;
      if (r.verdict === 'broken') gap.broken.push(r);
    }
    const landed = [...gaps.values()].reduce((sum, gap) => sum + gap.landed, 0);
    const broken = [...gaps.entries()].filter(([, gap]) => gap.broken.length);
    const short = [...gaps.entries()].filter(([, gap]) => gap.required && gap.landed < repeats).map(([at]) => at);
    const optional = [...gaps.entries()].filter(([, gap]) => !gap.required && gap.landed < repeats).map(([at]) => at);
    row.gapsTried = gaps.size;
    row.killsLanded = landed;
    row.killsSaved = group.filter((r) => r.gap !== null && r.landed && r.saved).length;
    if (optional.length) row.sometimesWritten = optional;
    if (short.length) row.notReached = short;
    if (broken.length) {
      rows.push({
        ...row,
        verdict: 'broken',
        missing: broken[0][1].broken[0].missing,
        brokenGaps: broken.map(([at, gap]) => {
          const whose = [...new Set(gap.broken.map((r) => r.whose).filter(Boolean))];
          return `${at} (${[`${gap.broken.length} of ${gap.landed}`, ...whose].join('; ')})`;
        }),
      });
    } else if (gaps.size === 0 && controls.every((r) => r.nothingToCut)) rows.push({ ...row, verdict: 'kept (no kill in this case)' });
    else if (gaps.size === 0) rows.push({ ...row, verdict: 'not tested', missing: controls.find((r) => r.noKill)?.noKill || 'only run without a kill' });
    else if (short.length) rows.push({ ...row, verdict: 'not tested', missing: `kill didn't land at: ${short.join(', ')}` });
    else if (!row.killsSaved) rows.push({ ...row, verdict: 'not tested', missing: 'no kill came after something was saved, so nothing was at risk' });
    else rows.push({ ...row, verdict: 'kept' });
  }
  return rows;
}
