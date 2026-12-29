// Settings that would test nothing are refused, so that an empty run can't look like a good one.
export function checkArgs({ mode, shard, kills, repeats, only, wait }, names) {
  const count = (name, text) => {
    if (!/^[1-9]\d*$/.test(text)) throw new Error(`--${name} must be a whole number above 0, not "${text}"`);
    return Number(text);
  };
  const [, part, parts] = /^([1-9]\d*)\/([1-9]\d*)$/.exec(shard) || [];
  if (!part || Number(part) > Number(parts)) throw new Error(`--shard must be like 1/4, the first number no larger than the second, not "${shard}"`);
  if (mode === 'faults' && only) throw new Error('--only can\'t be used with --mode faults: a planted fault may need the actions that it leaves out');
  if (!names.some((name) => name.includes(only))) throw new Error(`--only "${only}" matches no action`);
  return { kills: count('kills', kills), repeats: count('repeats', repeats), wait: count('wait', wait) };
}
