'use strict';

const fs = require('node:fs');
const path = require('node:path');
const conformance = require('./conformance');

// The spec files are copied into spec/ when the package is packed
// (scripts/copy-spec.js). The repository keeps one copy of each, in docs/.
const SPEC_DIR = path.join(__dirname, '..', 'spec');
const specPath = path.join(SPEC_DIR, 'cap-kernel.yaml');
const capMarkdownPath = path.join(SPEC_DIR, 'CAP.md');

function loadSpec(file = specPath) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT' && file === specPath) {
      throw new Error(`${specPath} is missing. In a repository checkout, run \`npm run copy-spec\` in packages/cap-spec first.`);
    }
    throw error;
  }
  // Loaded here, not at the top: the conformance runner itself needs no
  // dependencies when a caller passes the spec in.
  // eslint-disable-next-line global-require
  const YAML = require('yaml');
  return YAML.parse(text);
}

const specVersion = (spec = loadSpec()) => spec.info.version;

function runConformance(options = {}) {
  return conformance.runConformance({ ...options, spec: options.spec || loadSpec() });
}

module.exports = {
  specPath,
  capMarkdownPath,
  loadSpec,
  specVersion,
  runConformance,
  formatReport: conformance.formatReport,
  uncoveredOperations: conformance.uncoveredOperations,
  PROBES: conformance.PROBES,
};
