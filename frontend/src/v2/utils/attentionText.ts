import type { TFunction } from 'i18next';

/**
 * F704: an attention row's server-written title or detail, as a key and its
 * params (backend/services/attentionText.ts). The row's English `title` and
 * `detail` stay beside it and are the fallback: a row written before the
 * keys, a key this build doesn't know, or a malformed ref all read as the
 * stored English, never as a raw key, and so does a ref missing a param its
 * label uses, never as a raw placeholder.
 */
type Scalar = string | number;
export interface AttentionTextLeaf { key: string; params?: Record<string, Scalar> }
export interface AttentionTextRef { key: string; params?: Record<string, Scalar | AttentionTextLeaf> }
export interface AttentionText { title?: AttentionTextRef; detail?: AttentionTextRef }

const KEY = /^[A-Za-z]+$/;
// Not a string any catalog holds, so it marks a key with no label.
const MISSING = '\u0000';

const isScalar = (value: unknown): value is Scalar => typeof value === 'string' || typeof value === 'number';

const PLACEHOLDER = /\{\{\s*(\w+)\s*\}\}/g;

const label = (t: TFunction, ref: unknown, params: Record<string, Scalar>): string | null => {
  const key = (ref as { key?: unknown } | null)?.key;
  if (typeof key !== 'string' || !KEY.test(key)) return null;
  // The form the params pick, uninterpolated: a ref without a param its label
  // uses would render the raw "{{name}}", so it reads as stored instead.
  const template = t(`attentionText.${key}`, { ...params, defaultValue: MISSING, skipInterpolation: true });
  if (typeof template !== 'string' || template === MISSING) return null;
  if (Array.from(template.matchAll(PLACEHOLDER), (match) => match[1]).some((name) => !(name in params))) return null;
  const text = t(`attentionText.${key}`, { ...params, defaultValue: MISSING });
  return typeof text === 'string' && text !== MISSING ? text : null;
};

const scalarParams = (params: unknown): Record<string, Scalar> | null => {
  if (params === undefined) return {};
  if (!params || typeof params !== 'object') return null;
  const out: Record<string, Scalar> = {};
  for (const [name, value] of Object.entries(params)) {
    if (!isScalar(value)) return null;
    out[name] = value;
  }
  return out;
};

/** The ref in the viewer's language, or `fallback` (the stored English). */
export const attentionText = (t: TFunction, ref: AttentionTextRef | undefined | null, fallback: string): string => {
  if (!ref || typeof ref !== 'object') return fallback;
  const raw = ref.params;
  if (raw !== undefined && (!raw || typeof raw !== 'object')) return fallback;
  const params: Record<string, Scalar> = {};
  for (const [name, value] of Object.entries(raw || {})) {
    if (isScalar(value)) {
      params[name] = value;
    } else {
      // A word the server would have written in English: one level only.
      const inner = scalarParams((value as AttentionTextLeaf | null)?.params);
      const word = inner && label(t, value, inner);
      if (!word) return fallback;
      params[name] = word;
    }
  }
  return label(t, ref, params) ?? fallback;
};

/** A row's title and detail in the viewer's language. */
export const attentionRowText = (
  t: TFunction,
  row: { title?: string; detail?: string; i18n?: AttentionText | null },
): { title: string; detail: string } => ({
  title: attentionText(t, row.i18n?.title, row.title || ''),
  detail: attentionText(t, row.i18n?.detail, row.detail || ''),
});
