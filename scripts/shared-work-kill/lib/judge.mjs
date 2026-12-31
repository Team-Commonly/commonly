// What a case showed. Pure functions: no network, no clock.

export const isReminder = (event) => event?.payload?.assignedTaskWake === true;
export const isDigest = (event) => event?.deliveryMode === 'digest' || event?.payload?.boardDigest === true;
const textOf = (event) => String(event?.payload?.content || '');
const joinedTo = (event) => [].concat(event?.payload?.coalesced || []);

/** Does the text name this task, by its id or its title? */
export const names = (text, name) => new RegExp(`(^|[^A-Za-z0-9-])${name}($|[^A-Za-z0-9-])`).test(text);

/** Does this wake tell the agent about a task with one of these ids or titles? */
export const aboutTask = (known) => (event) => !isDigest(event)
  && known.some((name) => event?.payload?.taskId === name || names(textOf(event), name) || names(JSON.stringify(joinedTo(event)), name));
/**
 * Does it carry this message: as its own, joined to another, or in its text?
 * `newsOf` says which message it surely carries.
 */
export function aboutMessage(ids, text) {
  const newsOf = (event) => ids.find((id) => [event?.payload, ...joinedTo(event)].some((one) => String(one?.messageId ?? '') === String(id)));
  const matches = (event) => !isDigest(event) && (textOf(event).includes(text) || newsOf(event) !== undefined
    || ids.some((id) => new RegExp(`(message|msg|id|#)\\W{0,3}${id}\\b`, 'i').test(textOf(event))));
  return Object.assign(matches, { newsOf });
}

/**
 * A wake owed to an agent, as two answers: was it told, and told once?
 * The same event again is allowed: one wake keeps one id. The server's reminder
 * about open work is counted apart. Two events with the same message, or the same
 * text, are the same news twice. For others the test can't tell.
 */
export function toldAndOnce(received, matches) {
  const all = [...received.values()].map((entry) => entry.event).filter(matches);
  const news = all.filter((event) => !isReminder(event)).map((event) => matches.newsOf?.(event) ?? textOf(event));
  const counts = { wakes: news.length, reminders: all.length - news.length };
  if (!news.length) {
    return {
      told: { ...counts, verdict: 'broken', never: true, missing: `the wake never came${counts.reminders ? ', only a reminder' : ''}` },
      once: { ...counts, verdict: null, missing: 'no wake came, so "once" was not seen' },
    };
  }
  const told = { ...counts, verdict: 'kept' };
  if (news.length === 1) return { told, once: told };
  if (news.some((one, i) => one && news.indexOf(one) < i)) return { told, once: { ...counts, verdict: 'broken', missing: 'the same news came under another event id' } };
  return { told, once: { ...counts, verdict: null, doubt: true, missing: `${news.length} wakes name it, and their text can't tell whether they tell of the same change` } };
}

/**
 * The lines in the chat about one change, as the same two answers. Several lines may
 * tell of it in different words, and then the test can't tell. The same words twice
 * are one line twice.
 */
export function judgeLines(texts) {
  if (!texts.length) return { told: { verdict: 'broken', never: true, missing: 'the line never came' }, once: { verdict: null, missing: 'no line came, so "once" was not seen' } };
  const told = { verdict: 'kept' };
  if (new Set(texts).size < texts.length) return { told, once: { verdict: 'broken', missing: 'the same line twice' } };
  if (texts.length > 1) return { told, once: { verdict: null, doubt: true, missing: `${texts.length} lines name it, and the test can't tell whether they tell of the same change` } };
  return { told, once: told };
}

/** Every field a saved change must carry; an empty list means it was saved whole. */
export function judgeWhole(checks) {
  const wrong = Object.entries(checks).filter(([, fine]) => !fine).map(([name]) => name);
  return wrong.length ? { verdict: 'broken', never: true, missing: `saved without: ${wrong.join(', ')}` } : { verdict: 'kept' };
}

/**
 * Did a person's activity show the change? New items that name the task count.
 * One item each in two places (the feed, and what waits for the person) is one telling.
 * Two in one place are two tellings if they say the same; else the test can't tell.
 */
export function judgeActivity(items, before, known) {
  const old = new Set(before);
  const fresh = items.filter((item) => !old.has(`${item.place}/${item.id}`) && known.some((name) => names(item.text, name)));
  if (!fresh.length) {
    return { told: { verdict: 'broken', never: true, missing: 'nothing in their activity' }, once: { verdict: null, missing: 'nothing came, so "once" was not seen' } };
  }
  const told = { verdict: 'kept' };
  const pairs = fresh.flatMap((item, i) => fresh.slice(i + 1).filter((other) => other.place === item.place).map((other) => other.text === item.text));
  if (!pairs.length) return { told, once: told };
  return { told, once: pairs.includes(true) ? { verdict: 'broken', missing: 'the same item twice' } : { verdict: null, doubt: true, missing: 'several items name it, and the test can\'t tell whether they tell of the same change' } };
}

export const NONE_HELD = 'the server held no wake';

/** Without a kill, was anything owed seen to be kept? If not, killing says nothing more. */
export const worthKilling = (found) => found.some((f) => f.verdict === 'kept' && !f.noneHeld);

/** Which confirmed write of a request was the action's own, counted from 1? 0 if none was. */
export const ownWrite = (lines, own) => 1 + lines.filter((l) => l.t === 'done' && l.ok).findIndex((l) => l.key.startsWith(`${own}:`) && l.changed !== 0);
/** The kill right after that write, or null. */
export function ownGap(lines, own) {
  const n = ownWrite(lines, own);
  return n > 0 ? `after:${lines.filter((l) => l.t === 'done' && l.ok)[n - 1].key}` : null;
}

const onTable = (line, table) => line.key.split(':')[1].split('+').some((name) => name.split('.').at(-1) === table);
/**
 * Which write saves what is owed? `is`: surely this one. `could`: the log can't
 * rule it out, such as an event that names no agent, or one that others were joined to.
 */
export const eventFor = (agent) => ({
  is: (l) => onTable(l, 'agentevents') && l.key.includes(':insert:') && l.agent === agent && !l.digest,
  could: (l, req) => onTable(l, 'agentevents') && !l.digest && (l.agent ? l.agent === agent : l.req === req || !/:(update|delete):/.test(l.key)),
});
const isChatLine = (l) => onTable(l, 'messages') && !/:(update|delete):/.test(l.key);
export const chatLine = { is: isChatLine, could: isChatLine };
/**
 * The agents for whom a wake was saved but held: too many wakes among agents. It must still
 * come, only later. One that was on its way at the kill counts too: it may have been saved.
 */
export function heldAgents(lines) {
  const one = (l) => [l.pid, l.req, l.n].join();
  const answered = new Set(lines.filter((l) => l.t === 'done').map(one));
  return new Set(lines.filter((l) => l.held && l.agent && onTable(l, 'agentevents') && (l.t === 'done' ? l.ok : !answered.has(one(l)))).map((l) => l.agent));
}
// It is owed only once the action's own write is saved, and comes long after any kill.
export const LATER = { is: () => true, could: () => false, later: true };

/**
 * Did the kill put this at risk: was the owed write still to come? `lines` are
 * both servers' writes since the action, `came` whether the owed thing arrived.
 * If it came, the log must also show it being saved after the kill, or sent before and not confirmed.
 */
export function atRisk(lines, cut, owed, came) {
  if (!cut || !owed?.is) return false;
  if (owed.later) return true;
  const saved = lines.filter((l) => l.t === 'done' && l.ok && l.changed !== 0);
  if (saved.some((l) => l.ms <= cut.ms && owed.could(l, cut.req))) return false;
  const confirmed = new Set(lines.filter((l) => l.t === 'done' && l.req === cut.req).map((l) => l.n));
  return !came || saved.some((l) => l.ms > cut.ms && owed.is(l))
    || lines.some((l) => l.t === 'sent' && l.req === cut.req && !confirmed.has(l.n) && owed.is(l));
}
export const OWN_LAST = 'its own write comes last, so no kill between two writes can come after it';

/** Kills at a moment that `apart` asks for. Three are too few to say anything about it. */
export const APART_REPEATS = 10;

/**
 * The gaps to try, from two runs without a kill. Writes seen in only one of them are optional.
 * `apart`: two things the action owes that are saved side by side, so that chance decides
 * which comes first. The kill comes after each `first`, with `then` held back until it has.
 */
export function gapsOf(first, second, apart) {
  const keys = (lines) => lines.filter((l) => l.t === 'done' && l.ok).map((l) => l.key);
  const [one, two] = [keys(first), keys(second)];
  const all = [...new Set([...one, ...two])];
  const always = (key) => one.includes(key) && two.includes(key);
  return [
    ...(all.length ? [{ at: 'before', required: true }] : []),
    ...all.map((key) => ({ at: `after:${key}`, required: always(key) })),
    ...(apart ? all.filter((key) => key.startsWith(`${apart.first}:`)) : [])
      .map((key) => ({ at: `after:${key} before:${apart.then}`, required: always(key), apart: true })),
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
  const rows = summarize(results, { repeats: 1, random: true })
    .map((r) => (idle && r.verdict !== 'broken (without a kill)' ? { ...r, verdict: 'not tested', missing: 'the load didn\'t run', brokenGaps: undefined, killsLanded: 0, killsSaved: 0, killsAtRisk: 0 } : r));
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
 * broken, or can't be told, without a kill too is not its doing.
 */
export function killsOf(results) {
  const keyOf = (r) => [r.action, r.variant, r.rule, r.part].join('/');
  const always = new Set(results.filter((r) => r.gap === null && r.verdict !== 'kept').map(keyOf));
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
 * { rule, part, action, variant, gap, landed, saved, atRisk, verdict, missing, reminders }, gap null for a run without a kill.
 * `repeats` is how often each gap must be killed, unless the result names its own number.
 * `noneHeld`: the case is about a held wake, and in this run without a kill the server held none.
 * "Kept" needs a kill that put the rule at risk: after the action's own write, before what it owes was saved.
 * Random kills show a loss, but they don't prove a rule: there it says "nothing lost".
 */
export function summarize(results, { repeats, random = false }) {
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
    const unseen = controls.find((r) => r.verdict !== 'kept' && r.verdict !== 'broken');
    const counted = group.filter((r) => r.gap !== null && r.landed);
    row.killsLanded = counted.length;
    row.killsSaved = counted.filter((r) => r.saved).length;
    row.killsAtRisk = counted.filter((r) => r.verdict === 'broken' || (r.verdict && r.atRisk)).length;
    // `doubt`: something was seen that may be wrong, and the test can't tell. A landed kill without a verdict is one too.
    const doubt = group.find((r) => r.doubt) || counted.find((r) => !r.verdict);
    if (failed) {
      rows.push({ ...row, verdict: 'broken (without a kill)', missing: failed.missing, gaps: 'not tested' });
      continue;
    }
    if (unseen || !controls.length) { rows.push({ ...row, verdict: 'not tested', missing: unseen?.missing || 'no run without a kill', ...(doubt ? { doubt: true } : {}) }); continue; }
    const gaps = new Map();
    for (const r of group.filter((x) => x.gap !== null)) {
      if (!gaps.has(r.gap)) gaps.set(r.gap, { landed: 0, broken: [], required: r.required, repeats: r.repeats || repeats });
      const gap = gaps.get(r.gap);
      if (!r.landed) continue;
      gap.landed += 1;
      if (r.verdict === 'broken') gap.broken.push(r);
    }
    const broken = [...gaps.entries()].filter(([, gap]) => gap.broken.length);
    const short = [...gaps.entries()].filter(([, gap]) => gap.required && gap.landed < gap.repeats).map(([at]) => at);
    const optional = [...gaps.entries()].filter(([, gap]) => !gap.required && gap.landed < gap.repeats).map(([at]) => at);
    row.gapsTried = gaps.size;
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
    } else if (doubt) rows.push({ ...row, verdict: 'not tested', missing: doubt.missing, doubt: true });
    else if (controls.some((r) => r.noneHeld)) rows.push({ ...row, verdict: 'not tested', missing: NONE_HELD });
    else if (gaps.size === 0 && controls.every((r) => r.nothingToCut)) rows.push({ ...row, verdict: 'kept (no kill in this case)' });
    else if (gaps.size === 0) rows.push({ ...row, verdict: 'not tested', missing: controls.find((r) => r.noKill)?.noKill || 'only run without a kill' });
    else if (short.length) rows.push({ ...row, verdict: 'not tested', missing: `kill didn't land at: ${short.join(', ')}` });
    else if (!row.killsSaved) rows.push({ ...row, verdict: 'not tested', missing: 'no kill came after something was saved, so nothing was at risk' });
    else if (!row.killsAtRisk) {
      rows.push({ ...row, verdict: 'not tested', missing: counted.find((r) => r.cantTell)?.cantTell || 'no kill is known to have come before what was owed was saved' });
    } else rows.push({ ...row, verdict: random ? 'nothing lost' : 'kept' });
  }
  return rows;
}
