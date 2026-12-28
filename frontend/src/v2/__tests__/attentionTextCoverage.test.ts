/**
 * F704: every key the server can write into an attention row has a label in
 * each language, with the same placeholders, and no label outlives its key.
 * The keys are the AttentionTextKey union in backend/services/attentionText.ts.
 */
import fs from 'fs';
import path from 'path';

const ROOT = path.join(__dirname, '../../../..');
const read = (file: string) => fs.readFileSync(path.join(ROOT, file), 'utf8');
const PLURAL = /_(zero|one|two|few|many|other)$/;

// Comments go first, so a `;` or a quoted word in one can't cut the union short
// or add a key. Every member is one quoted word, so the read must find as
// many keys as the union has members.
const backendUnion = (): string => (read('backend/services/attentionText.ts')
  .replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
  .match(/export type AttentionTextKey\s*=([^;]*);/)?.[1] || '');
const backendKeys = (): string[] => Array.from(backendUnion().matchAll(/'([A-Za-z]+)'/g), (match) => match[1]);

const catalog = (locale: string): Record<string, string> => JSON.parse(read(`frontend/src/i18n/locales/${locale}.json`)).attentionText || {};
// A formatter after the name (`{{name, gap}}`, used in zh) doesn't change which value it reads.
const placeholders = (text: string): string[] => Array.from(new Set(Array.from(text.matchAll(/\{\{(\w+)(?:\s*,[^}]*)?\}\}/g), (match) => match[1]))).sort();

describe('attention row keys have labels in every language (F704)', () => {
  const keys = backendKeys();
  const en = catalog('en');
  const zh = catalog('zh-CN');

  test('reads the server keys', () => {
    // Positive controls: an empty read would pass vacuously.
    ['blocked', 'handBackOverdueRequesterResult', 'durationDays', 'hostedMcpDriftDetail'].forEach((key) => expect(keys).toContain(key));
    // As many keys as the union has members, so a read cut short anywhere fails.
    expect(keys).toHaveLength(backendUnion().split('|').filter((member) => member.trim()).length);
  });

  test.each([['en', en], ['zh-CN', zh]])('every server key has a %s label, singular or plural', (_locale, labels) => {
    const missing = keys.filter((key) => !(key in labels) && !(`${key}_other` in labels));
    expect(missing).toEqual([]);
  });

  test('every label belongs to a server key', () => {
    const orphans = [...Object.keys(en), ...Object.keys(zh)].filter((label) => !keys.includes(label.replace(PLURAL, '')));
    expect(Array.from(new Set(orphans))).toEqual([]);
  });

  test('English has both plural forms where it has either', () => {
    const plural = Object.keys(en).filter((label) => PLURAL.test(label)).map((label) => label.replace(PLURAL, ''));
    plural.forEach((key) => {
      expect(en).toHaveProperty([`${key}_one`]);
      expect(en).toHaveProperty([`${key}_other`]);
    });
  });

  // Each form on its own: an `_one` that drops a placeholder its `_other` keeps
  // would pass a check over the forms joined.
  test('every form of a key, in every language, uses the same placeholders', () => {
    const forms = (labels: Record<string, string>, key: string) => Object.entries(labels)
      .filter(([label]) => label.replace(PLURAL, '') === key).map(([label, text]) => [label, placeholders(text).join(',')]);
    const differ = keys.flatMap((key) => {
      const all = [...forms(en, key), ...forms(zh, key)];
      return all.filter(([, names]) => names !== all[0][1]).map(([label]) => label);
    });
    expect(differ).toEqual([]);
  });
});
