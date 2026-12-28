// Token counts for one agent. A count nobody reported is null, never 0: a zero
// would make a run that lost its records look like the cheapest one.
export const KINDS = ['fresh', 'cached', 'cache_write', 'output'];

const count = (v) => (Number.isInteger(v) && v >= 0 ? v : null);

export const unknownUsage = () => Object.fromEntries(KINDS.map((k) => [k, null]));

// Claude Code's `--output-format json` usage block. Its input_tokens already
// leaves out what came from the cache.
export function fromClaudeCode(usage) {
  const u = usage || {};
  return {
    fresh: count(u.input_tokens),
    cached: count(u.cache_read_input_tokens),
    cache_write: count(u.cache_creation_input_tokens),
    output: count(u.output_tokens),
  };
}

// Codex's `turn.completed` usage block. Its input_tokens includes the cached
// part, so counting both as they stand would bill the cached tokens twice.
export function fromCodex(usage) {
  const u = usage || {};
  const input = count(u.input_tokens);
  const cached = count(u.cached_input_tokens);
  return {
    fresh: input === null || cached === null ? null : Math.max(input - cached, 0),
    cached,
    cache_write: null,
    output: count(u.output_tokens),
  };
}

// Adds records up. `total` is null as soon as one record lacks the count;
// `at_least` keeps what is known and `unknown_in` says how many lack it.
export function sumUsage(records) {
  const out = {};
  for (const kind of KINDS) {
    const known = records.map((r) => r[kind]).filter((v) => v !== null && v !== undefined);
    const missing = records.length - known.length;
    const atLeast = known.reduce((a, b) => a + b, 0);
    out[kind] = { total: missing > 0 || records.length === 0 ? null : atLeast, at_least: atLeast, unknown_in: missing };
  }
  return out;
}

export function showCount(sum) {
  if (sum.total !== null) return String(sum.total);
  return sum.at_least > 0 ? `unknown (at least ${sum.at_least})` : 'unknown';
}
