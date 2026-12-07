// The English-catalog test helper reads en.json from the repository root that
// ./repoRoot finds, not from a path relative to the helper. Under
// `./dev.sh test` the backend sits at /app and the checkout at /repo, so a
// relative path lands at /frontend/... and every suite importing the helper
// failed to start (CodeRabbit on #4452).
const fs = require('fs');
const os = require('os');
const path = require('path');

const mockRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'attention-text-en-'));
jest.mock('../../utils/repoRoot', () => ({ REPO_ROOT: mockRoot }));

afterAll(() => fs.rmSync(mockRoot, { recursive: true, force: true }));

test('the English catalog comes from the root ./repoRoot names', () => {
  const locales = path.join(mockRoot, 'frontend/src/i18n/locales');
  fs.mkdirSync(locales, { recursive: true });
  const catalog = { attentionText: { blocked: 'Stand-in for {{name}}' } };
  fs.writeFileSync(path.join(locales, 'en.json'), JSON.stringify(catalog));
  // eslint-disable-next-line global-require
  const { renderRowEn } = require('../../utils/attentionTextEn');
  const row = { i18n: { title: { key: 'blocked', params: { name: 'Nova' } } } };
  expect(renderRowEn(row)).toEqual({ title: 'Stand-in for Nova' });
});
