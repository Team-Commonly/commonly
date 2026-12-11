/**
 * No model declares the same index twice.
 *
 * Declaring a field `unique: true` (or `index: true`) and also listing it in
 * `schema.index()` gives mongoose two specs for one index. MongoDB builds only
 * one, so options on the duplicate are silently dropped, and mongoose 9 warns
 * "Duplicate schema index" on every boot. This applies mongoose's own check
 * (model.js, gh-15056: two unnamed specs with the same keys in the same order)
 * to every model, so a new duplicate fails here instead of in the boot log.
 */
const fs = require('node:fs');
const path = require('node:path');
const mongoose = require('mongoose');

const MODELS_DIR = path.join(__dirname, '../../../models');

const sameKeys = (a, b) => JSON.stringify(Object.entries(a)) === JSON.stringify(Object.entries(b));

const duplicatesOf = (schema) => {
  const seen = [];
  const found = [];
  schema.indexes().forEach(([fields, options]) => {
    if (options?.name != null) return;
    if (seen.some((other) => sameKeys(other, fields))) found.push(JSON.stringify(fields));
    else seen.push(fields);
  });
  return found;
};

beforeAll(() => {
  fs.readdirSync(MODELS_DIR)
    .filter((file) => /\.(ts|js)$/.test(file) && !file.endsWith('.d.ts'))
    .forEach((file) => {
      // eslint-disable-next-line global-require, import/no-dynamic-require
      require(path.join(MODELS_DIR, file));
    });
});

test('every model file registers at least the models this test is about', () => {
  expect(mongoose.modelNames()).toEqual(expect.arrayContaining(['Integration', 'Installable']));
});

test('no model declares an index twice', () => {
  const duplicates = mongoose.modelNames()
    .map((name) => ({ name, duplicates: duplicatesOf(mongoose.model(name).schema) }))
    .filter((entry) => entry.duplicates.length);
  expect(duplicates).toEqual([]);
});

test('the check itself catches a field index repeated in schema.index()', () => {
  const schema = new mongoose.Schema({ key: { type: String, unique: true } });
  schema.index({ key: 1 }, { unique: true });
  expect(duplicatesOf(schema)).toEqual(['{"key":1}']);
});

test('a named second index on the same keys is not a duplicate', () => {
  const schema = new mongoose.Schema({ key: { type: String, unique: true } });
  schema.index({ key: 1 }, { name: 'key_partial', partialFilterExpression: { key: { $type: 'string' } } });
  expect(duplicatesOf(schema)).toEqual([]);
});
