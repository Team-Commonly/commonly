// Every compose file that runs LiteLLM pins the image by digest.
//
// On 2026-10-21, LiteLLM's v1.107.0 release shipped a credential stealer, and
// the `latest`, `main-latest` and `main-stable` tags pointed at it from 11:46 to
// 14:20 UTC (LiteLLM's incident post, docs.litellm.ai/blog/security-incident-
// oct-21-2026). Two of our compose files ran `main-stable`. A tag can be
// repointed without anything in this repo changing; a digest cannot. So the
// image line carries the release tag for the reader and the digest for the
// pull, and Docker pulls by the digest.
const fs = require('fs');
const path = require('path');
const { REPO_ROOT } = require('../../utils/repoRoot');

const COMPOSE_FILES = ['docker-compose.yml', 'docker-compose.dev.yml', 'deploy/vm/docker-compose.yml'];
const FLOATING = /^(latest|main-latest|main-stable|main|stable|nightly)$/;

const litellmImage = (rel) => {
  const lines = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8').split('\n');
  const start = lines.findIndex((l) => /^ {2}litellm:\s*$/.test(l));
  if (start === -1) return null;
  for (let i = start + 1; i < lines.length && !/^ {2}\S/.test(lines[i]); i += 1) {
    const m = lines[i].match(/^\s+image:\s*(\S+)\s*$/);
    if (m) return m[1];
  }
  return null;
};

describe('LiteLLM image is pinned by digest in every compose file', () => {
  test.each(COMPOSE_FILES)('%s', (rel) => {
    const image = litellmImage(rel);
    expect(image).toBeTruthy();
    const m = image.match(/^ghcr\.io\/berriai\/litellm:([^@]+)@sha256:([0-9a-f]{64})$/);
    expect(m).not.toBeNull();
    expect(m[1]).not.toMatch(FLOATING);
  });

  // The release these files were last checked against. Move it up with the pin, never down.
  test.each(COMPOSE_FILES)('%s runs v1.108.35 or later', (rel) => {
    const [, ...version] = litellmImage(rel).match(/:v(\d+)\.(\d+)\.(\d+)@/).map(Number);
    const floor = [1, 108, 35];
    const at = version.findIndex((part, i) => part !== floor[i]);
    expect({ version, atLeastFloor: at < 0 || version[at] > floor[at] }).toEqual({ version, atLeastFloor: true });
  });

  test('all compose files run the same pinned image', () => {
    expect(new Set(COMPOSE_FILES.map(litellmImage)).size).toBe(1);
  });
});
