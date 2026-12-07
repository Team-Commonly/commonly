// F704: renders an attention row's keys with the English catalog the shell
// uses, so a test can hold a writer's stored English and its keys to the same
// words. A missing label or param throws: a test must never pass on a
// rendering that would fall back in the shell.
const fs = require('fs');
const path = require('path');
// The checkout root on a host and in CI, /repo under `./dev.sh test`, where the
// backend is mounted at /app and a path relative to it would land at /.
const { REPO_ROOT } = require('./repoRoot');

const en = JSON.parse(fs.readFileSync(
  path.join(REPO_ROOT, 'frontend/src/i18n/locales/en.json'), 'utf8',
)).attentionText;

const label = (key, params) => {
  const forms = typeof params.count === 'number' ? [`${key}_${params.count === 1 ? 'one' : 'other'}`, key] : [key];
  const found = forms.find((form) => typeof en[form] === 'string');
  if (!found) throw new Error(`no English label for attentionText.${key}`);
  return en[found];
};

const renderEn = (ref) => {
  const params = ref.params || {};
  return label(ref.key, params).replace(/\{\{(\w+)\}\}/g, (_match, name) => {
    const value = params[name];
    if (value === undefined || value === null) throw new Error(`attentionText.${ref.key} has no param ${name}`);
    return typeof value === 'object' ? renderEn(value) : String(value);
  });
};

/** The row's keys, rendered in English, field for field. */
const renderRowEn = (row) => Object.fromEntries(
  Object.entries(row.i18n || {}).map(([field, ref]) => [field, renderEn(ref)]),
);

/** Each keyed field of the row, as it was stored. */
const storedKeyedFields = (row) => Object.fromEntries(
  Object.keys(row.i18n || {}).map((field) => [field, row[field]]),
);

module.exports = { renderEn, renderRowEn, storedKeyedFields };
