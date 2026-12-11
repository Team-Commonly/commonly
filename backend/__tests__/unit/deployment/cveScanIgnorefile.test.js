/**
 * The nightly live-image CVE scan (cve-scan.yml, `images` job) honours dated
 * exceptions in .trivyignore. Two properties keep that safe, and these tests pin
 * both:
 *  - the job really reads the file: it checks out .trivyignore before the WIF
 *    step, fails closed when the file is missing, and mounts only that file into
 *    the Trivy container with --ignorefile;
 *  - every ACTIVE line in .trivyignore carries an `exp:YYYY-MM-DD` date, so an
 *    exception lapses on its own and the nightly goes red again if a fix slips.
 *    An undated active line would hide that CVE for good once a fix ships.
 */
const fs = require('fs');
const path = require('path');
const yaml = require('js-yaml');

const ROOT = path.resolve(__dirname, '../../../..');
const workflow = yaml.load(fs.readFileSync(path.join(ROOT, '.github/workflows/cve-scan.yml'), 'utf8'));
const ignoreLines = fs.readFileSync(path.join(ROOT, '.trivyignore'), 'utf8').split('\n');

const images = workflow.jobs.images;
const steps = images.steps;
const stepIndex = (pred) => steps.findIndex(pred);
const scanStep = steps.find((step) => step.name === 'Scan live images');

describe('cve-scan.yml images job reads .trivyignore', () => {
  it('sparse-checks out only .trivyignore, without persisted credentials, before the WIF step', () => {
    const checkout = stepIndex((step) => (step.uses || '').startsWith('actions/checkout@'));
    const wif = stepIndex((step) => step.name === 'Authenticate to Google Cloud (WIF)');
    expect(checkout).toBeGreaterThanOrEqual(0);
    expect(wif).toBeGreaterThan(checkout);
    expect(steps[checkout].with).toMatchObject({
      'persist-credentials': false,
      'sparse-checkout': '.trivyignore',
      'sparse-checkout-cone-mode': false,
    });
  });

  it('fails closed when the file is missing', () => {
    expect(scanStep).toBeDefined();
    expect(scanStep.run).toMatch(/\[ -f \.trivyignore \] \|\| \{[^}]*exit 1; \}/);
  });

  it('mounts just that file read-only and passes it to Trivy as --ignorefile', () => {
    expect(scanStep.run).toContain('-v "$PWD/.trivyignore":/trivyignore:ro');
    expect(scanStep.run).toContain('--ignorefile /trivyignore');
    // Only the output dir and the ignore file are mounted: never the workspace,
    // where the WIF step writes its credentials file.
    // A mount is `-v src:dst[:opts]`; the colon keeps prose like "-v on" out.
    const mounts = scanStep.run.match(/-v\s+\S*:\S+/g) || [];
    expect(mounts.sort()).toEqual(['-v "$PWD/.trivyignore":/trivyignore:ro', '-v /tmp/out:/out'].sort());
  });
});

describe('.trivyignore', () => {
  const active = ignoreLines.map((line) => line.trim()).filter((line) => line && !line.startsWith('#'));

  // A comment-only file is valid: removing the last exception when its fix
  // ships must not fail this suite. Each active line, if any, must be dated.
  it('dates every active entry, if there are any', () => {
    const fields = active.map((line) => line.split(/\s+/));
    expect(fields.filter(([id]) => !/^(CVE-\d{4}-\d+|GHSA-[a-z0-9-]+)$/.test(id)).map(([id]) => id)).toEqual([]);
    const undated = fields
      .filter(([, ...rest]) => !rest.some((field) => /^exp:\d{4}-\d{2}-\d{2}$/.test(field)))
      .map(([id]) => id);
    expect(undated).toEqual([]);
  });
});
