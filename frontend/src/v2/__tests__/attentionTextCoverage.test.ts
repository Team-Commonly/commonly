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

const backendKeys = (): string[] => {
  const union = read('backend/services/attentionText.ts').match(/export type AttentionTextKey\s*=([^;]*);/)?.[1] || '';
  return Array.from(union.matchAll(/'([A-Za-z]+)'/g), (match) => match[1]);
};

const catalog = (locale: string): Record<string, string> => JSON.parse(read(`frontend/src/i18n/locales/${locale}.json`)).attentionText || {};
const placeholders = (text: string): string[] => Array.from(new Set(Array.from(text.matchAll(/\{\{(\w+)\}\}/g), (match) => match[1]))).sort();

describe('attention row keys have labels in every language (F704)', () => {
  const keys = backendKeys();
  const en = catalog('en');
  const zh = catalog('zh-CN');

  test('reads the server keys', () => {
    // Positive controls: an empty read would pass vacuously.
    ['blocked', 'handBackOverdueRequesterResult', 'durationDays', 'hostedMcpDriftDetail'].forEach((key) => expect(keys).toContain(key));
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

  test('each language uses the same placeholders for a key', () => {
    const forKey = (labels: Record<string, string>, key: string) => placeholders(
      Object.entries(labels).filter(([label]) => label.replace(PLURAL, '') === key).map(([, text]) => text).join(' '),
    );
    const differ = keys.filter((key) => forKey(en, key).join(',') !== forKey(zh, key).join(','));
    expect(differ).toEqual([]);
  });
});
