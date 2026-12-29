// A phone or tablet has no terminal, so a setup command can't run on it. An
// Android browser that asks for the desktop site can't be told from Linux.
export const onPhoneOrTablet = (): boolean => {
  if (typeof navigator === 'undefined') return false;
  const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
  const platform = nav.userAgentData?.platform || nav.userAgent || '';
  if (/iPhone|iPad|iPod|Android/.test(platform)) return true;
  // iPadOS Safari in desktop mode reports a Mac user agent; touch gives it away.
  return /Mac|macOS/.test(platform) && (nav.maxTouchPoints || 0) > 1;
};
