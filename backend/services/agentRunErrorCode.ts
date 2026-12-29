/**
 * F853: why a run failed, as one short code. It outlives the run's own error
 * text, which the content window removes after 30 days, and carries none of it.
 *
 * The rules are data because two readers apply them: a run as it is saved
 * (runErrorCode) and the content window, which works the code out in the
 * database before it removes an older run's text (runErrorCodeExpression). So
 * the patterns stay to syntax JavaScript and MongoDB read the same way.
 */
export const RUN_ERROR_CODES = [
  // The model service, or the site's own settings: the site's admins can mend it.
  'our_key_refused', 'our_limit', 'server_error', 'timed_out', 'unreachable', 'site_settings',
  // The agent's owner can mend it. Nothing writes owner_key_refused yet: every
  // hosted run calls the model with the site's key (resolveLiteLLM). A run on
  // its owner's own key must write it, never our_key_refused.
  'owner_key_refused', 'owner_limit',
  // This run alone: too many steps, too many tokens or too long, or a safety check.
  'run_too_long', 'guard_stopped',
  'other',
] as const;
export type RunErrorCode = typeof RUN_ERROR_CODES[number];

// Kinds that say enough on their own. Any kind in neither list is 'other'.
const CODE_BY_KIND: Record<string, RunErrorCode> = {
  turn_cap: 'run_too_long',
  token_cap: 'run_too_long',
  // The whole run's clock, not a model call that didn't answer.
  timeout: 'run_too_long',
  // The daily cap the owner set on this agent.
  spend_cap: 'owner_limit',
  config: 'site_settings',
  guardrail_blocked: 'guard_stopped',
};

// A failed model call, first match wins. The text is ours up to the status
// ("Model x: HTTP 503"; "LiteLLM HTTP 503: <body>" on runs before #2718), or the
// HTTP client's own words. The status is read before the body, which may quote
// anything.
const MODEL_CALL_RULES: Array<{ code: RunErrorCode; pattern: string }> = [
  { code: 'our_key_refused', pattern: '^[^{]*HTTP 40[13]' },
  { code: 'our_limit', pattern: '^[^{]*HTTP 4(02|29)' },
  { code: 'timed_out', pattern: '^[^{]*HTTP (408|504)' },
  { code: 'server_error', pattern: '^[^{]*HTTP 5' },
  // LiteLLM answers 400 for a spent budget and for a stopped request.
  { code: 'our_limit', pattern: '^[^{]*HTTP 4.*(budget has been exceeded|budget_exceeded|insufficient balance)' },
  { code: 'guard_stopped', pattern: '^[^{]*HTTP 4.*(guardrail|moderation|prompt[-_ ]injection|content blocked)' },
  { code: 'other', pattern: '^[^{]*HTTP ' },
  { code: 'timed_out', pattern: 'timed out|timeout|ETIMEDOUT|ECONNABORTED' },
  { code: 'unreachable', pattern: 'connection failed|ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|socket hang up' },
];

export function runErrorCode(errorKind?: string | null, text?: string | null): RunErrorCode {
  if (errorKind === 'llm_error') {
    return MODEL_CALL_RULES.find(({ pattern }) => new RegExp(pattern, 'is').test(text || ''))?.code || 'other';
  }
  return CODE_BY_KIND[String(errorKind)] || 'other';
}

/** The same answer, worked out by MongoDB from a stored run's own fields. */
export const runErrorCodeExpression = () => ({
  $switch: {
    branches: [
      ...Object.entries(CODE_BY_KIND).map(([kind, code]) => ({ case: { $eq: ['$errorKind', kind] }, then: code })),
      ...MODEL_CALL_RULES.map(({ code, pattern }) => ({
        case: {
          $and: [
            { $eq: ['$errorKind', 'llm_error'] },
            { $regexMatch: { input: { $ifNull: ['$errorMessage', ''] }, regex: pattern, options: 'is' } },
          ],
        },
        then: code,
      })),
    ],
    default: 'other',
  },
});
