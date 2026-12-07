// The provider error codes a seat's turn report may name (F748), and no other.
// The CLI reads a code from whatever JSON a failure's tail carries, which can be
// a tool's output, so an open pattern would let any identifier reach the server.
// These are the codes Codex's own error mapping matches (codex-rs
// codex-api/src/error.rs and api_bridge.rs at rust-v0.174.0), `model_not_found`,
// and two from OpenAI's error codes guide. cli/src/lib/turn-report.js
// REPORTED_PROVIDER_CODES holds the same list; agentsRuntime.turnReport.test.js
// pins them equal.
export const TURN_FAILURE_PROVIDER_CODES = [
  'access_program_not_enabled', 'api_key_spend_limit_exceeded', 'bio_policy', 'budget_reached',
  'codex_workspace_access_denied', 'content_policy_violation', 'context_length_exceeded',
  'credit_balance_exhausted', 'cyber_policy', 'flex_unavailable', 'inference_hook_denied',
  'insufficient_quota', 'invalid_access_program', 'invalid_api_key', 'invalid_prompt',
  'invalid_workspace_selected', 'misalignment_policy_violation', 'model_not_found',
  'organization_spend_limit_exceeded', 'policy_capacity_unavailable', 'project_spend_limit_exceeded',
  'rate_limit_exceeded', 'server_is_overloaded', 'slow_down', 'unsupported_access_program',
  'unsupported_country_region_territory', 'usage_limit_reached', 'usage_not_included',
] as const;
