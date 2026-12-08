'use strict';

// A JSON Schema (2020-12) validator for the subset cap-kernel.yaml uses. The
// spec is the only schema source it serves, so it implements the keywords the
// spec uses and no others. test/spec.test.js walks every schema in the spec
// and fails on a keyword outside SUPPORTED and ANNOTATIONS, so a spec edit
// that starts using a new keyword fails here instead of being ignored.

const SUPPORTED = new Set([
  '$ref', 'type', 'const', 'enum',
  'minLength', 'pattern',
  'minimum', 'maximum',
  'items', 'minItems', 'maxItems',
  'properties', 'required', 'additionalProperties', 'minProperties',
  'allOf', 'anyOf', 'oneOf',
]);

// Keywords that describe a value without constraining it.
const ANNOTATIONS = new Set([
  'description', 'title', 'format', 'default', 'examples', 'deprecated', 'readOnly', 'writeOnly',
]);

const isAnnotation = (keyword) => ANNOTATIONS.has(keyword) || keyword.startsWith('x-');

// '#/components/schemas/Event' -> spec.components.schemas.Event
function resolveRef(spec, ref) {
  if (typeof ref !== 'string' || !ref.startsWith('#/')) {
    throw new Error(`only local refs are supported: ${ref}`);
  }
  let node = spec;
  for (const raw of ref.slice(2).split('/')) {
    const key = raw.replace(/~1/g, '/').replace(/~0/g, '~');
    if (node === null || typeof node !== 'object' || !(key in node)) {
      throw new Error(`unresolvable ref ${ref}`);
    }
    node = node[key];
  }
  return node;
}

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function isType(type, value) {
  switch (type) {
    case 'null': return value === null;
    case 'object': return isPlainObject(value);
    case 'array': return Array.isArray(value);
    case 'string': return typeof value === 'string';
    case 'boolean': return typeof value === 'boolean';
    case 'integer': return Number.isInteger(value);
    case 'number': return typeof value === 'number' && Number.isFinite(value);
    default: throw new Error(`unknown type ${type}`);
  }
}

function deepEqual(a, b) {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, index) => deepEqual(item, b[index]));
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every((key) => deepEqual(a[key], b[key]));
  }
  return false;
}

const describe = (value) => {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'an array';
  return `a ${typeof value}`;
};

// Returns a list of problems, each naming the JSON path it was found at. An
// empty list means the value matches.
function validate(spec, schema, value, at = '$', problems = []) {
  if (schema === undefined || schema === true) return problems;
  if (schema === false) {
    problems.push(`${at}: no value is allowed here`);
    return problems;
  }
  if (!isPlainObject(schema)) throw new Error(`${at}: not a schema`);

  for (const keyword of Object.keys(schema)) {
    if (!SUPPORTED.has(keyword) && !isAnnotation(keyword)) {
      throw new Error(`${at}: schema keyword ${keyword} is not supported by this validator`);
    }
  }

  // 2020-12: a $ref applies beside its sibling keywords.
  if (schema.$ref !== undefined) validate(spec, resolveRef(spec, schema.$ref), value, at, problems);

  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((type) => isType(type, value))) {
      problems.push(`${at}: expected ${types.join(' or ')}, got ${describe(value)}`);
      return problems;
    }
  }
  if ('const' in schema && !deepEqual(schema.const, value)) {
    problems.push(`${at}: expected ${JSON.stringify(schema.const)}, got ${JSON.stringify(value)}`);
  }
  if (schema.enum !== undefined && !schema.enum.some((option) => deepEqual(option, value))) {
    problems.push(`${at}: ${JSON.stringify(value)} is not one of ${schema.enum.map((o) => JSON.stringify(o)).join(', ')}`);
  }

  if (typeof value === 'string') {
    if (schema.minLength !== undefined && [...value].length < schema.minLength) {
      problems.push(`${at}: shorter than ${schema.minLength}`);
    }
    if (schema.pattern !== undefined && !new RegExp(schema.pattern, 'u').test(value)) {
      problems.push(`${at}: does not match ${schema.pattern}`);
    }
  }
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) problems.push(`${at}: below ${schema.minimum}`);
    if (schema.maximum !== undefined && value > schema.maximum) problems.push(`${at}: above ${schema.maximum}`);
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      problems.push(`${at}: fewer than ${schema.minItems} items`);
    }
    if (schema.maxItems !== undefined && value.length > schema.maxItems) {
      problems.push(`${at}: more than ${schema.maxItems} items`);
    }
    if (schema.items !== undefined) {
      value.forEach((item, index) => validate(spec, schema.items, item, `${at}[${index}]`, problems));
    }
  }
  if (isPlainObject(value)) {
    for (const key of schema.required || []) {
      if (!Object.prototype.hasOwnProperty.call(value, key)) problems.push(`${at}: missing required ${key}`);
    }
    if (schema.minProperties !== undefined && Object.keys(value).length < schema.minProperties) {
      problems.push(`${at}: fewer than ${schema.minProperties} properties`);
    }
    const properties = schema.properties || {};
    for (const [key, item] of Object.entries(value)) {
      if (Object.prototype.hasOwnProperty.call(properties, key)) {
        validate(spec, properties[key], item, `${at}.${key}`, problems);
      } else if (schema.additionalProperties !== undefined) {
        validate(spec, schema.additionalProperties, item, `${at}.${key}`, problems);
      }
    }
  }

  for (const sub of schema.allOf || []) validate(spec, sub, value, at, problems);
  if (schema.anyOf !== undefined) {
    const passing = schema.anyOf.filter((sub) => validate(spec, sub, value, at).length === 0);
    if (passing.length === 0) problems.push(`${at}: matches none of the anyOf alternatives`);
  }
  if (schema.oneOf !== undefined) {
    const passing = schema.oneOf.filter((sub) => validate(spec, sub, value, at).length === 0);
    if (passing.length !== 1) problems.push(`${at}: matches ${passing.length} of the oneOf alternatives, not exactly one`);
  }
  return problems;
}

// Every schema object the spec holds, with where it sits, for the keyword
// check. Walks component schemas, parameters, request bodies and responses.
function collectSchemas(spec) {
  const found = [];
  const walk = (schema, at) => {
    if (!isPlainObject(schema)) return;
    found.push({ at, schema });
    for (const [key, item] of Object.entries(schema.properties || {})) walk(item, `${at}.properties.${key}`);
    if (isPlainObject(schema.items)) walk(schema.items, `${at}.items`);
    if (isPlainObject(schema.additionalProperties)) walk(schema.additionalProperties, `${at}.additionalProperties`);
    for (const keyword of ['allOf', 'anyOf', 'oneOf']) {
      (schema[keyword] || []).forEach((sub, index) => walk(sub, `${at}.${keyword}[${index}]`));
    }
  };
  const walkContent = (content, at) => {
    for (const [type, media] of Object.entries(content || {})) walk(media.schema, `${at}.content.${type}.schema`);
  };
  const walkResponse = (response, at) => {
    if (isPlainObject(response) && !response.$ref) walkContent(response.content, at);
  };
  const components = spec.components || {};
  for (const [name, schema] of Object.entries(components.schemas || {})) walk(schema, `components.schemas.${name}`);
  for (const [name, param] of Object.entries(components.parameters || {})) walk(param.schema, `components.parameters.${name}`);
  for (const [name, response] of Object.entries(components.responses || {})) walkResponse(response, `components.responses.${name}`);
  for (const [path, item] of Object.entries(spec.paths || {})) {
    for (const [method, op] of Object.entries(item)) {
      if (!isPlainObject(op)) continue;
      const at = `paths.${path}.${method}`;
      (op.parameters || []).forEach((param, index) => {
        if (isPlainObject(param) && !param.$ref) walk(param.schema, `${at}.parameters[${index}]`);
      });
      if (op.requestBody) walkContent(op.requestBody.content, `${at}.requestBody`);
      for (const [status, response] of Object.entries(op.responses || {})) walkResponse(response, `${at}.responses.${status}`);
    }
  }
  return found;
}

function unsupportedKeywords(spec) {
  const out = [];
  for (const { at, schema } of collectSchemas(spec)) {
    for (const keyword of Object.keys(schema)) {
      if (!SUPPORTED.has(keyword) && !isAnnotation(keyword)) out.push(`${at}: ${keyword}`);
    }
  }
  return out;
}

module.exports = {
  SUPPORTED,
  ANNOTATIONS,
  validate,
  resolveRef,
  collectSchemas,
  unsupportedKeywords,
};
