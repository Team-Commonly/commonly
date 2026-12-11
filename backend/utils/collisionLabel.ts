// The suffix a same-named agent's label takes when it does not keep the bare
// name. The inline resolver (resolveCollisionFreeDisplayName in
// agentIdentityService.ts) and the dedupe script
// (scripts/dedupe-agent-display-names.ts) both build it here, so the two can't
// drift apart. Nothing here builds a RegExp from a name: a label can be long
// enough that its pattern won't compile.

/** `pixel-demo` → "Pixel-Demo", `inst_315667` → "Inst-315667". */
export const humanizeInstanceId = (instanceId: string): string => (instanceId || '')
  .split(/[-_]/)
  .map((seg) => seg.charAt(0).toUpperCase() + seg.slice(1))
  .join('-');

/**
 * "<base> (<Instance>)", or, when an agent beside this one already shows that
 * (two non-canonical agents on one instanceId, F752), "<base> (<Instance> 2)",
 * then 3 and so on: the first one nobody in `taken` shows. Before, the second
 * and third "Claude Code" on instanceId default both became
 * "Claude Code (Default)" and still collided.
 */
export const collisionSuffixedLabel = (base: string, instanceId: string, taken: ReadonlySet<string>): string => {
  const instance = humanizeInstanceId(instanceId);
  let label = `${base} (${instance})`;
  for (let n = 2; taken.has(label); n += 1) label = `${base} (${instance} ${n})`;
  return label;
};

/**
 * True for the bare label and for the label with one parenthetical suffix
 * ("<base> (...)", no parenthesis inside it): a same-named agent either way.
 */
export const isSameBaseLabel = (label: string, base: string): boolean => {
  if (label === base) return true;
  if (!label.startsWith(`${base} (`) || !label.endsWith(')')) return false;
  const inner = label.slice(base.length + 2, -1);
  return !inner.includes('(') && !inner.includes(')');
};

/**
 * A Mongo condition on a label field that holds every label isSameBaseLabel
 * accepts for `base` (and a few it doesn't, such as "<base> !"), so a read
 * filters its rows with isSameBaseLabel. Strings from the bare label up to
 * "<base> )": every one that starts with "<base> (" falls inside.
 */
export const sameBaseLabelRange = (base: string): { $gte: string; $lt: string } => ({
  $gte: base,
  $lt: `${base} )`,
});

/**
 * For a label this instanceId's suffix produced ("<base> (<Instance>)" or
 * "<base> (<Instance> <n>)"), the base it was built on; otherwise null (a
 * curated parenthetical such as "Strategist (Aria)" on another instance).
 */
export const baseOfSuffixedLabel = (label: string, instanceId: string): string | null => {
  if (!label.endsWith(')')) return null;
  const head = ` (${humanizeInstanceId(instanceId)}`;
  const open = label.lastIndexOf(head);
  if (open <= 0) return null;
  const number = label.slice(open + head.length, -1);
  if (number && !/^ [1-9][0-9]*$/.test(number)) return null;
  return label.slice(0, open);
};
