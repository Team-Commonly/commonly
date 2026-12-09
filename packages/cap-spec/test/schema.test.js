'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { validate, unsupportedKeywords } = require('../src/schema');

const spec = {
  components: {
    schemas: {
      Id: { type: 'string', pattern: '^[a-f0-9]{24}$' },
      Thing: {
        type: 'object',
        properties: {
          id: { $ref: '#/components/schemas/Id' },
          kind: { type: 'string', enum: ['a', 'b'] },
          ok: { type: 'boolean', const: true },
          note: { type: ['string', 'null'] },
          count: { type: 'integer', minimum: 0, maximum: 3 },
          tags: { type: 'array', items: { type: 'string', minLength: 1 }, minItems: 1, maxItems: 2 },
        },
        required: ['id'],
      },
    },
  },
};
const ref = (name) => ({ $ref: `#/components/schemas/${name}` });
const check = (schema, value) => validate(spec, schema, value);

test('a matching value has no problems', () => {
  assert.deepEqual(check(ref('Thing'), {
    id: 'a'.repeat(24), kind: 'a', ok: true, note: null, count: 3, tags: ['x'], extra: 1,
  }), []);
});

test('each keyword reports its own problem, at its path', () => {
  assert.deepEqual(check(ref('Thing'), {}), ['$: missing required id']);
  assert.deepEqual(check(ref('Thing'), { id: 'nope' }), ['$.id: does not match ^[a-f0-9]{24}$']);
  assert.deepEqual(check(ref('Thing'), { id: 'a'.repeat(24), kind: 'c' }), ['$.kind: "c" is not one of "a", "b"']);
  assert.deepEqual(check(ref('Thing'), { id: 'a'.repeat(24), ok: false }), ['$.ok: expected true, got false']);
  assert.deepEqual(check(ref('Thing'), { id: 'a'.repeat(24), note: 4 }), ['$.note: expected string or null, got a number']);
  assert.deepEqual(check(ref('Thing'), { id: 'a'.repeat(24), count: 1.5 }), ['$.count: expected integer, got a number']);
  assert.deepEqual(check(ref('Thing'), { id: 'a'.repeat(24), count: 4 }), ['$.count: above 3']);
  assert.deepEqual(check(ref('Thing'), { id: 'a'.repeat(24), count: -1 }), ['$.count: below 0']);
  assert.deepEqual(check(ref('Thing'), { id: 'a'.repeat(24), tags: [] }), ['$.tags: fewer than 1 items']);
  assert.deepEqual(check(ref('Thing'), { id: 'a'.repeat(24), tags: ['a', 'b', 'c'] }), ['$.tags: more than 2 items']);
  assert.deepEqual(check(ref('Thing'), { id: 'a'.repeat(24), tags: [''] }), ['$.tags[0]: shorter than 1']);
  assert.deepEqual(check(ref('Thing'), []), ['$: expected object, got an array']);
  assert.deepEqual(check(ref('Thing'), null), ['$: expected object, got null']);
});

test('additionalProperties: false, a schema, or absent', () => {
  assert.deepEqual(check({ type: 'object', additionalProperties: false }, { a: 1 }), ['$.a: no value is allowed here']);
  assert.deepEqual(check({ type: 'object', additionalProperties: { type: 'string' } }, { a: 1 }), ['$.a: expected string, got a number']);
  assert.deepEqual(check({ type: 'object' }, { a: 1 }), []);
  assert.deepEqual(check({ type: 'object', minProperties: 1 }, {}), ['$: fewer than 1 properties']);
});

test('anyOf, allOf and oneOf', () => {
  // MemoryPutRequest's shape: content or sections.
  const either = { type: 'object', anyOf: [{ required: ['content'] }, { required: ['sections'] }] };
  assert.deepEqual(check(either, { content: '' }), []);
  assert.deepEqual(check(either, { sections: {} }), []);
  assert.deepEqual(check(either, {}), ['$: matches none of the anyOf alternatives']);
  assert.deepEqual(check({ allOf: [{ type: 'object' }, { required: ['a'] }] }, {}), ['$: missing required a']);
  const one = { oneOf: [{ type: 'string' }, { type: 'string', minLength: 2 }] };
  assert.deepEqual(check(one, 'x'), []);
  assert.deepEqual(check(one, 'xy'), ['$: matches 2 of the oneOf alternatives, not exactly one']);
});

test('an empty schema takes anything, and a $ref sits beside siblings', () => {
  assert.deepEqual(check({}, 1), []);
  assert.deepEqual(check({ $ref: '#/components/schemas/Id', description: 'x', minLength: 30 }, 'a'.repeat(24)), ['$: shorter than 30']);
});

test('an unsupported keyword is an error, never ignored', () => {
  assert.throws(() => check({ type: 'string', maxLength: 2 }, 'abc'), /maxLength is not supported/);
  assert.throws(() => check({ $ref: '#/components/schemas/Nope' }, 1), /unresolvable ref/);
  assert.throws(() => check({ $ref: 'https://example.com/schema' }, 1), /only local refs/);
  assert.deepEqual(unsupportedKeywords({
    components: { schemas: { A: { type: 'string', maxLength: 2, 'x-note': 1, description: 'ok' } } },
  }), ['components.schemas.A: maxLength']);
});
