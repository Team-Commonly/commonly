// F704: each fixed line the native runtime posts for a stopped agent carries a
// key, and the shell shows the key's label in the app's language. The stored
// English is what agents and older clients read, so the English label has to
// be that line, word for word, and every language needs every key.
const fs = require('fs');
const path = require('path');

const {
  KERNEL_LINE_KEYS, kernelLinePayload, HOSTED_RUN_FAILED_LINE,
} = require('../../../services/nativeRuntimeService');

const locale = (name) => JSON.parse(fs.readFileSync(
  path.join(__dirname, '../../../../frontend/src/i18n/locales', name), 'utf8',
)).kernelLine;
const en = locale('en.json');
const zh = locale('zh-CN.json');
const placeholders = (text) => Array.from(String(text).matchAll(/{{\s*([A-Za-z]+)\s*}}/g), (m) => m[1]).sort();
// The keys a line can carry: one per fixed line, plus the hosted model failure,
// whose English names the model, and the message service's cut answer (its text
// is checked in service/lateAnswerPastCutOff.test.js).
const keys = [...KERNEL_LINE_KEYS.values(), 'hostedModelFailed', 'answerCut'];

describe('kernel line keys', () => {
  test('every fixed line has one key of its own', () => {
    expect(KERNEL_LINE_KEYS.size).toBe(8);
    expect(new Set(keys).size).toBe(keys.length);
    keys.forEach((key) => expect(key).toMatch(/^[A-Za-z]+$/));
  });

  test.each([...KERNEL_LINE_KEYS.entries()])('the English label is the stored line, word for word: %s', (line, key) => {
    expect(en[key]).toBe(line);
  });

  test('the hosted model failure reads the same in English once the model is named', () => {
    const model = 'DeepSeek V4 Flash';
    expect(en.hostedModelFailed.replace('{{model}}', model))
      .toBe(`${model} could not answer just now. ${HOSTED_RUN_FAILED_LINE}`);
  });

  test.each(keys)('zh-CN has %s, with the same placeholders as English', (key) => {
    expect(typeof zh[key]).toBe('string');
    expect(zh[key]).not.toBe(en[key]);
    expect(placeholders(zh[key])).toEqual(placeholders(en[key]));
  });

  test('no label is left that nothing posts', () => {
    expect(Object.keys(en).sort()).toEqual([...keys].sort());
    expect(Object.keys(zh).sort()).toEqual([...keys].sort());
  });

  test('a payload carries params only when a line has them', () => {
    expect(kernelLinePayload('spendCap')).toEqual({ kind: 'kernel-line', line: 'spendCap' });
    expect(kernelLinePayload('hostedModelFailed', { model: 'M' }))
      .toEqual({ kind: 'kernel-line', line: 'hostedModelFailed', params: { model: 'M' } });
  });
});
