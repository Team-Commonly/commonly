#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const { parseArgs } = require('node:util');
const { loadSpec, runConformance, formatReport } = require('../src/index.js');
const pkg = require('../package.json');

const USAGE = `Usage: cap-conformance --url <instance URL> [--pod <podId>] [--json] [--timeout <ms>]

Checks a CAP instance against the spec this package ships.

  --url         The instance's origin, e.g. https://api.example.com
  --pod         A pod the agent is installed in. Without it the pod probes skip.
  --token-file  Read the agent runtime token from this file instead of CAP_TOKEN.
  --json        Print the report as JSON.
  --timeout     Per request, in milliseconds. Default 15000.

The token comes from the CAP_TOKEN environment variable or --token-file, never
from the command line. Use the token of an agent you made for this check: the
run counts as the agent listening, rewrites its memory text with the same text,
and with --pod marks the pod read for it. It posts nothing.

Exit status: 0 when nothing failed, 1 when a probe failed, 2 when the check
could not run.`;

function fail(message) {
  process.stderr.write(`cap-conformance: ${message}\n`);
  return 2;
}

async function main(argv) {
  if (argv.some((arg) => arg === '--token' || arg.startsWith('--token='))) {
    return fail('pass the token in CAP_TOKEN or a file named by --token-file, never on the command line');
  }
  let args;
  try {
    ({ values: args } = parseArgs({
      args: argv,
      strict: true,
      options: {
        url: { type: 'string' },
        pod: { type: 'string' },
        'token-file': { type: 'string' },
        json: { type: 'boolean', default: false },
        timeout: { type: 'string' },
        help: { type: 'boolean', short: 'h', default: false },
        version: { type: 'boolean', default: false },
      },
    }));
  } catch (error) {
    return fail(`${error.message}\n\n${USAGE}`);
  }
  if (args.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  const spec = loadSpec();
  if (args.version) {
    process.stdout.write(`${pkg.version} (CAP ${spec.info.version})\n`);
    return 0;
  }
  if (!args.url) return fail(`--url is required\n\n${USAGE}`);

  let url;
  try {
    url = new URL(args.url);
  } catch {
    return fail(`--url ${JSON.stringify(args.url)} is not a URL`);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return fail('--url must be http: or https:');
  if (url.username || url.password) return fail('--url must not carry credentials');
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) || url.hostname.endsWith('.localhost');
  if (url.protocol === 'http:' && !loopback) {
    process.stderr.write('cap-conformance: warning: --url is plain http, so the token crosses the network unencrypted\n');
  }

  let token;
  if (args['token-file']) {
    try {
      token = fs.readFileSync(args['token-file'], 'utf8').trim();
    } catch (error) {
      return fail(`could not read --token-file: ${error.message}`);
    }
  } else {
    token = (process.env.CAP_TOKEN || '').trim();
  }
  if (!token) return fail('no token: set CAP_TOKEN or pass --token-file');

  let timeoutMs = 15000;
  if (args.timeout !== undefined) {
    timeoutMs = Number(args.timeout);
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1) return fail('--timeout must be a positive whole number of milliseconds');
  }

  const report = await runConformance({
    baseUrl: `${url.origin}${url.pathname}`,
    token,
    podId: args.pod,
    spec,
    timeoutMs,
    userAgent: `cap-conformance/${pkg.version}`,
  });
  process.stdout.write(`${args.json ? JSON.stringify(report, null, 2) : formatReport(report)}\n`);
  return report.failed > 0 ? 1 : 0;
}

main(process.argv.slice(2)).then((code) => {
  process.exitCode = code;
}, (error) => {
  process.exitCode = fail(error?.message || String(error));
});
