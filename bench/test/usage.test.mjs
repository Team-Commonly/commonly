import assert from 'node:assert/strict';
import test from 'node:test';
import { costOf, priceOf, readUsage, sumUsage } from '../lib/usage.mjs';

const OPUS = priceOf('claude-opus-5-6');
const SOL = priceOf('gpt-6.2-sol');
const MOST = { input: 1000, output: 100 };
const dollars = ({ usd, usd_max }) => [usd, usd_max].map((v) => Number(v.toFixed(8)));

test('a missing count is null, and a reported zero stays zero', () => {
  for (const provider of ['anthropic', 'openai']) {
    assert.deepEqual(new Set(Object.values(readUsage(provider, null))), new Set([null]));
  }
  assert.deepEqual(readUsage('anthropic', { input_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }), {
    input: 5, fresh: 5, cached: 0, write: 0, write_long: 0, output: null,
  });
});

test('what OpenAI read from its cache or wrote to it is taken out of the fresh input', () => {
  const details = { cached_tokens: 60, cache_write_tokens: 30, cache_write_tokens_details: { ttl_30m_tokens: 30, ttl_12h_tokens: 0 } };
  assert.deepEqual(readUsage('openai', { input_tokens: 100, input_tokens_details: details, output_tokens: 7 }), {
    input: 100, fresh: 10, cached: 60, write: 30, write_long: 0, output: 7,
  });
});

test('a price is found by exact name or dated snapshot, and never by a likeness', () => {
  assert.equal(priceOf('claude-opus-5-6-20261101'), OPUS);
  assert.equal(priceOf('gpt-6.2-sol-2026-11-01'), SOL);
  for (const name of ['claude-opus-5', 'gpt-6.2', 'constructor', undefined]) assert.equal(priceOf(name), null);
});

test('with every count known the cost is one number', () => {
  const counts = { input: 600, fresh: 100, cached: 200, write: 200, write_long: 100, output: 50 };
  // 100 x $4 + 200 x $0.20 + 200 x $5 + 100 x $8 + 50 x $20, per million
  assert.deepEqual(dollars(costOf(OPUS, counts, MOST)), [0.00324, 0.00324]);
});

test('with a count missing the cost runs from the known part to the most it can be', () => {
  const nothing = readUsage('anthropic', null);
  // 1000 tokens at the dearest input rate, and 100 of output
  assert.deepEqual(dollars(costOf(OPUS, nothing, MOST)), [0, 0.01]);
  // The input is known, the output isn't.
  const noOutput = { input: 100, fresh: 100, cached: 0, write: 0, write_long: 0, output: null };
  assert.deepEqual(dollars(costOf(OPUS, noOutput, MOST)), [0.0004, 0.0024]);
  // OpenAI gave the whole input and the cached part. The rest was fresh or written.
  const noWrites = readUsage('openai', { input_tokens: 100, input_tokens_details: { cached_tokens: 60 }, output_tokens: 0 });
  assert.deepEqual(dollars(costOf(SOL, noWrites, MOST)), [0.000086, 0.000206]);
});

test('a long prompt moves every token of the call to the long rates', () => {
  const counts = { input: 272_001, fresh: 272_001, cached: 0, write: 0, write_long: 0, output: 10 };
  assert.deepEqual(dollars(costOf(SOL, counts, MOST)), [1.088154, 1.088154]);
  assert.deepEqual(dollars(costOf(SOL, { ...counts, input: 272_000, fresh: 272_000 }, MOST)), [0.5441, 0.5441]);
});

test('one unknown record makes the total unknown and keeps the known part', () => {
  const known = { fresh: 10, cached: 1, write: 0, write_long: 0, output: 3 };
  assert.deepEqual(sumUsage([known, readUsage('anthropic', null)]).fresh, { total: null, at_least: 10, unknown_in: 1 });
  assert.deepEqual(sumUsage([known, known]).fresh, { total: 20, at_least: 20, unknown_in: 0 });
  assert.equal(sumUsage([]).output.total, null);
});
