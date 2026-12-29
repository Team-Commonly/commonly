// Settings that would test nothing are refused, so that an empty run can't look like a good one.
export function checkArgs({ kills, repeats, only, wait }, names) {
  const count = (name, text) => {
    if (!/^[1-9]\d*$/.test(text)) throw new Error(`--${name} must be a whole number above 0, not "${text}"`);
    return Number(text);
  };
  if (!names.some((name) => name.includes(only))) throw new Error(`--only "${only}" matches no action`);
  return { kills: count('kills', kills), repeats: count('repeats', repeats), wait: count('wait', wait) };
}
