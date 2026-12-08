// F752: the suffix rule the inline label resolver and the dedupe script share.
const {
  baseOfSuffixedLabel,
  collisionSuffixedLabel,
  humanizeInstanceId,
  isSameBaseLabel,
  sameBaseLabelRange,
} = require('../../../utils/collisionLabel');

describe('collisionSuffixedLabel', () => {
  test('takes the plain suffix while nobody beside shows it', () => {
    expect(collisionSuffixedLabel('Claude Code', 'default', new Set(['Claude Code']))).toBe('Claude Code (Default)');
  });

  test('takes the first number nobody beside shows', () => {
    const taken = new Set(['Claude Code', 'Claude Code (Default)', 'Claude Code (Default 2)']);
    expect(collisionSuffixedLabel('Claude Code', 'default', taken)).toBe('Claude Code (Default 3)');
    // A gap is reused.
    const gap = new Set(['Claude Code (Default)', 'Claude Code (Default 3)']);
    expect(collisionSuffixedLabel('Claude Code', 'default', gap)).toBe('Claude Code (Default 2)');
  });

  test('humanizes the instanceId as both callers always have', () => {
    expect(humanizeInstanceId('pixel-demo')).toBe('Pixel-Demo');
    expect(humanizeInstanceId('my_lab-box')).toBe('My-Lab-Box');
  });
});

describe('isSameBaseLabel and sameBaseLabelRange', () => {
  const inRange = (label, base) => {
    const range = sameBaseLabelRange(base);
    return label >= range.$gte && label < range.$lt;
  };

  test('accepts the bare label and one parenthetical suffix, nothing else', () => {
    expect(isSameBaseLabel('Guide', 'Guide')).toBe(true);
    expect(isSameBaseLabel('Guide (Default 2)', 'Guide')).toBe(true);
    expect(isSameBaseLabel('Guide (Lab) (Lab)', 'Guide')).toBe(false);
    expect(isSameBaseLabel('Guide (Lab', 'Guide')).toBe(false);
    expect(isSameBaseLabel('Guidebook', 'Guide')).toBe(false);
    expect(isSameBaseLabel('Guide !', 'Guide')).toBe(false);
  });

  test('the range holds every label the check accepts, so the read misses none', () => {
    for (const label of ['Guide', 'Guide ()', 'Guide (Default)', 'Guide (Ünïcode 😀)', 'Guide (~~~)']) {
      expect(isSameBaseLabel(label, 'Guide')).toBe(true);
      expect(inRange(label, 'Guide')).toBe(true);
    }
    expect(inRange('Guidebook', 'Guide')).toBe(false);
    expect(inRange('Guide)', 'Guide')).toBe(false);
  });

  test('a very long name builds no pattern, so it neither throws nor stalls', () => {
    const base = '('.repeat(200000);
    expect(() => sameBaseLabelRange(base)).not.toThrow();
    expect(isSameBaseLabel(`${base} (Default)`, base)).toBe(true);
    expect(baseOfSuffixedLabel(`${base} (Default 2)`, 'default')).toBe(base);
  });
});

describe('baseOfSuffixedLabel', () => {
  test('returns the base of a suffix this instanceId made', () => {
    expect(baseOfSuffixedLabel('Claude Code (Default)', 'default')).toBe('Claude Code');
    expect(baseOfSuffixedLabel('Claude Code (Default 3)', 'default')).toBe('Claude Code');
    expect(baseOfSuffixedLabel('Pixel (Pixel-Demo)', 'pixel-demo')).toBe('Pixel');
  });

  test('returns null for a parenthetical another instanceId made or an owner wrote', () => {
    expect(baseOfSuffixedLabel('Strategist (Aria)', 'lab')).toBeNull();
    expect(baseOfSuffixedLabel('Claude Code (Default x)', 'default')).toBeNull();
    expect(baseOfSuffixedLabel('Claude Code (Default 0)', 'default')).toBeNull();
    expect(baseOfSuffixedLabel('Claude Code', 'default')).toBeNull();
    expect(baseOfSuffixedLabel('(Default)', 'default')).toBeNull();
  });
});
