import i18n from '../../i18n';

// F704: a line the platform posts for an agent that stopped (no turns left,
// the spend cap, a failed reply) carries a key in its payload, so it reads in
// the app's language. The stored English stays the message content: agents
// read it, and this falls back to it whenever the key can't be shown whole.

const MISSING = '\u0000';
const PLACEHOLDER = /{{\s*([A-Za-z]+)\s*}}/g;

interface KernelLineMessage {
  author_kind?: string | null;
  payload?: unknown;
}

const asObject = (value: unknown): Record<string, unknown> | null => {
  let parsed = value;
  if (typeof parsed === 'string') {
    try { parsed = JSON.parse(parsed); } catch { return null; }
  }
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
};

/** The line in the app's language, or null to show the stored content. */
export const kernelLineText = (message: KernelLineMessage): string | null => {
  if (message.author_kind !== 'kernel') return null;
  const payload = asObject(message.payload);
  if (!payload || payload.kind !== 'kernel-line') return null;
  const { line } = payload;
  if (typeof line !== 'string' || !/^[A-Za-z]+$/.test(line)) return null;
  const params: Record<string, string> = {};
  const rawParams = asObject(payload.params);
  if (rawParams) {
    Object.entries(rawParams).forEach(([name, value]) => {
      if (typeof value === 'string') params[name] = value;
    });
  }
  const key = `kernelLine.${line}`;
  const template = i18n.t(key, { defaultValue: MISSING, skipInterpolation: true });
  if (typeof template !== 'string' || template === MISSING) return null;
  const needed = Array.from(template.matchAll(PLACEHOLDER), (match) => match[1]);
  if (needed.some((name) => !params[name])) return null;
  // Only the names the label uses, and under `replace`, which i18next reads
  // for interpolation alone: a param is never an option (lng, count, context,
  // ns), even one a label names.
  const values = Object.fromEntries(needed.map((name) => [name, params[name]]));
  return i18n.t(key, { replace: values, defaultValue: MISSING }) as string;
};

export default kernelLineText;
