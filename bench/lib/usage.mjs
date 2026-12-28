// Token counts and what they cost. A count nobody reported is null, never 0: a
// zero would make a run that lost its records look like the cheapest one. Its
// cost is then a range, from the part we know to the most it can have been.
import { readFileSync } from 'node:fs';

export const PRICES = JSON.parse(readFileSync(new URL('./prices.json', import.meta.url), 'utf8'));

// write is what went into the provider's short-lived cache, write_long into the
// long-lived one. They are priced apart.
const INPUT_KINDS = ['fresh', 'cached', 'write', 'write_long'];
export const KINDS = [...INPUT_KINDS, 'output'];

const count = (v) => (Number.isInteger(v) && v >= 0 ? v : null);
const add = (values) => (values.includes(null) ? null : values.reduce((a, b) => a + b, 0));

// The short and long parts of the tokens written to a cache.
function writes(total, short, long) {
  if (short !== null && long !== null) return { write: short, write_long: long };
  return total === 0 ? { write: 0, write_long: 0 } : { write: null, write_long: null };
}

// A provider's usage block, or null, as counts. `input` is the whole prompt.
const READ = {
  // Anthropic's input_tokens already leaves out what the cache read or wrote.
  anthropic(u) {
    const fresh = count(u.input_tokens);
    const cached = count(u.cache_read_input_tokens);
    const written = count(u.cache_creation_input_tokens);
    const split = writes(written, count(u.cache_creation?.ephemeral_5m_input_tokens), count(u.cache_creation?.ephemeral_1h_input_tokens));
    return { input: add([fresh, cached, written]), fresh, cached, ...split, output: count(u.output_tokens) };
  },
  // OpenAI's input_tokens includes both, so counting them again would bill them twice.
  openai(u) {
    const input = count(u.input_tokens);
    const cached = count(u.input_tokens_details?.cached_tokens);
    const written = count(u.input_tokens_details?.cache_write_tokens);
    const ttl = u.input_tokens_details?.cache_write_tokens_details;
    const split = writes(written, count(ttl?.ttl_30m_tokens), count(ttl?.ttl_12h_tokens));
    const fresh = [input, cached, written].includes(null) ? null : Math.max(input - cached - written, 0);
    return { input, fresh, cached, ...split, output: count(u.output_tokens) };
  },
};
export const readUsage = (provider, usage) => READ[provider](usage ?? {});

export function priceOf(model) {
  const name = String(model).replace(/-(\d{8}|\d{4}-\d{2}-\d{2})$/, '');
  return Object.hasOwn(PRICES.models, name) ? PRICES.models[name] : null;
}

// What one call cost, as {usd, usd_max}. They are equal when every count is
// known. most says how large the call can have been: {input, output} in tokens.
export function costOf(price, counts, most) {
  const inputMax = counts.input ?? most.input;
  const inputMin = counts.input ?? INPUT_KINDS.reduce((sum, kind) => sum + (counts[kind] ?? 0), 0);
  const rates = (tokens) => (price.long_prompt && tokens > price.long_prompt.above ? price.long_prompt : price);
  const open = INPUT_KINDS.filter((kind) => counts[kind] === null);
  const total = (table, input, output, pick) => {
    const known = INPUT_KINDS.reduce((sum, kind) => sum + (counts[kind] ?? 0) * table[kind], 0);
    const seen = INPUT_KINDS.reduce((sum, kind) => sum + (counts[kind] ?? 0), 0);
    const rest = open.length === 0 ? 0 : Math.max(input - seen, 0) * pick(...open.map((kind) => table[kind]));
    return (known + rest + output * table.output) / 1e6;
  };
  return {
    usd: total(rates(inputMin), inputMin, counts.output ?? 0, Math.min),
    usd_max: total(rates(inputMax), inputMax, counts.output ?? most.output, Math.max),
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
