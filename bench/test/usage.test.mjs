import assert from 'node:assert/strict';
import test from 'node:test';
import { fromClaudeCode, fromCodex, showCount, sumUsage, unknownUsage } from '../lib/usage.mjs';

test('a missing count is null, and a reported zero stays zero', () => {
  assert.deepEqual(fromClaudeCode(undefined), unknownUsage());
  assert.deepEqual(fromClaudeCode({ input_tokens: 5, cache_read_input_tokens: 0, output_tokens: 2 }), {
    fresh: 5, cached: 0, cache_write: null, output: 2,
  });
});

test("Codex's cached tokens are taken out of its input", () => {
  assert.deepEqual(fromCodex({ input_tokens: 100, cached_input_tokens: 80, output_tokens: 7 }), {
    fresh: 20, cached: 80, cache_write: null, output: 7,
  });
});

test('Codex input without a cached count leaves fresh unknown', () => {
  assert.equal(fromCodex({ input_tokens: 100, output_tokens: 7 }).fresh, null);
});

test('one unknown record makes the total unknown and keeps the known part', () => {
  const known = { fresh: 10, cached: 1, cache_write: 0, output: 3 };
  const sum = sumUsage([known, unknownUsage()]);
  assert.deepEqual(sum.fresh, { total: null, at_least: 10, unknown_in: 1 });
  assert.equal(showCount(sum.fresh), 'unknown (at least 10)');
  assert.equal(showCount(sumUsage([known, known]).fresh), '20');
});

test('no records at all is unknown, not zero', () => {
  assert.equal(showCount(sumUsage([]).output), 'unknown');
});
