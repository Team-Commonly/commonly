'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const {
  loadSpec, specPath, capMarkdownPath, specVersion, uncoveredOperations, PROBES,
} = require('../src/index.js');
const { unsupportedKeywords, collectSchemas } = require('../src/schema');

const PACKAGE_DIR = path.join(__dirname, '..');
const REPO_DIR = path.join(PACKAGE_DIR, '..', '..');
const SOURCES = {
  'spec/cap-kernel.yaml': path.join(REPO_DIR, 'docs/openapi/cap-kernel.yaml'),
  'spec/CAP.md': path.join(REPO_DIR, 'docs/architecture/CAP.md'),
};

const spec = loadSpec();

test('the shipped files are the repository files, byte for byte', () => {
  assert.deepEqual(fs.readFileSync(specPath), fs.readFileSync(SOURCES['spec/cap-kernel.yaml']));
  assert.deepEqual(fs.readFileSync(capMarkdownPath), fs.readFileSync(SOURCES['spec/CAP.md']));
});

test('the spec uses only schema keywords the validator implements', () => {
  // The walk reaches every place a schema sits; a walk that found nothing
  // would pass this vacuously.
  assert.ok(collectSchemas(spec).length > 100);
  assert.deepEqual(unsupportedKeywords(spec), []);
});

test('every route in the spec has a probe, and every probe names a route in it', () => {
  assert.deepEqual(uncoveredOperations(spec), []);
  for (const probe of PROBES) {
    assert.ok(spec.paths[probe.path]?.[probe.method.toLowerCase()], `${probe.id}: ${probe.method} ${probe.path}`);
  }
  assert.equal(new Set(PROBES.map((probe) => probe.id)).size, PROBES.length);
});

test('every status a probe expects is one the spec lists for its route', () => {
  for (const probe of PROBES) {
    const responses = spec.paths[probe.path][probe.method.toLowerCase()].responses;
    for (const status of probe.expect) assert.ok(responses[String(status)], `${probe.id}: ${status}`);
  }
});

test('specVersion reads the spec', () => {
  assert.match(specVersion(spec), /^\d+\.\d+\.\d+$/);
  assert.equal(specVersion(), spec.info.version);
});

test('the package packs the spec, the prose, the runner and nothing else', () => {
  const [packed] = JSON.parse(execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts=false'], {
    cwd: PACKAGE_DIR, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
  }));
  const files = Object.fromEntries(packed.files.map((file) => [file.path, file.size]));
  assert.deepEqual(Object.keys(files).sort(), [
    'LICENSE', 'README.md', 'bin/cap-conformance.js', 'package.json',
    'spec/CAP.md', 'spec/cap-kernel.yaml',
    'src/conformance.js', 'src/index.js', 'src/schema.js',
  ]);
  for (const [shipped, source] of Object.entries(SOURCES)) assert.equal(files[shipped], fs.statSync(source).size, shipped);
});
