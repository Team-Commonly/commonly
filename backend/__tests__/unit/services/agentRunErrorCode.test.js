// F853: one short code says why a run failed, and never repeats the error text.
const { runErrorCode, RUN_ERROR_CODES } = require('../../../services/agentRunErrorCode');

describe('runErrorCode', () => {
  test.each([
    ['Model deepseek-v4-flash: HTTP 401', 'our_key_refused'],
    ['Model deepseek-v4-flash: HTTP 403', 'our_key_refused'],
    ['Model deepseek-v4-flash: HTTP 402', 'our_limit'],
    ['Model deepseek-v4-flash: HTTP 429', 'our_limit'],
    ['Model deepseek-v4-flash: HTTP 408', 'timed_out'],
    ['Model deepseek-v4-flash: HTTP 504', 'timed_out'],
    ['Model deepseek-v4-flash: HTTP 503', 'server_error'],
    ['Model deepseek-v4-flash: HTTP 404', 'other'],
    ['Model deepseek-v4-flash: request timed out', 'timed_out'],
    ['Model deepseek-v4-flash: connection failed', 'unreachable'],
    // The wording kept before #2718.
    ['LiteLLM HTTP 400: {"error":{"message":"Budget has been exceeded! Current cost: 5"}}', 'our_limit'],
    ['LiteLLM HTTP 400: {"error":"blocked by guardrail"}', 'guard_stopped'],
    ['HTTP 400: {"error":"Your credit balance is too low to access the Anthropic API"}', 'our_limit'],
    ['HTTP 400: ExceededBudget: User over budget', 'our_limit'],
    ['Model openrouter/some-model:free: HTTP 401', 'our_key_refused'],
    ['timeout of 120000ms exceeded', 'timed_out'],
    ['connect ECONNREFUSED 10.0.0.1:4000', 'unreachable'],
    ['getaddrinfo ENOTFOUND litellm', 'unreachable'],
    [undefined, 'other'],
  ])('a failed model call reading %p is %s', (text, code) => {
    expect(runErrorCode('llm_error', text)).toBe(code);
  });

  test('the status decides before anything the body quotes', () => {
    expect(runErrorCode('llm_error', 'LiteLLM HTTP 500: {"error":"upstream said HTTP 401, budget_exceeded"}')).toBe('server_error');
    expect(runErrorCode('llm_error', 'LiteLLM HTTP 400: {"error":"timeout, HTTP 401"}')).toBe('other');
    // A body that isn't JSON.
    expect(runErrorCode('llm_error', 'HTTP 502: <html>upstream returned HTTP 401</html>')).toBe('server_error');
    expect(runErrorCode('llm_error', 'HTTP 500: upstream said HTTP 429 too many')).toBe('server_error');
    expect(runErrorCode('llm_error', 'HTTP 400: plain HTTP 503 text')).toBe('other');
  });

  test.each([
    ['turn_cap', 'run_too_long'], ['token_cap', 'run_too_long'], ['timeout', 'run_too_long'],
    ['spend_cap', 'agent_spend_cap'], ['guardrail_blocked', 'guard_stopped'], ['config', 'site_settings'],
    ['tool_error', 'other'], ['unknown', 'other'], [undefined, 'other'],
  ])('a run stopped by %p is %s, whatever its text says', (kind, code) => {
    expect(runErrorCode(kind, 'HTTP 401 timed out')).toBe(code);
  });

  test('our cause, the owner\'s own and a cap on one agent are different codes', () => {
    expect(RUN_ERROR_CODES).toEqual(expect.arrayContaining(['our_key_refused', 'owner_key_refused', 'our_limit', 'owner_limit', 'agent_spend_cap']));
  });
});
