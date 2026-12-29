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
  });

  test.each([
    ['turn_cap', 'run_too_long'], ['token_cap', 'run_too_long'], ['timeout', 'run_too_long'],
    ['spend_cap', 'owner_limit'], ['guardrail_blocked', 'guard_stopped'], ['config', 'site_settings'],
    ['tool_error', 'other'], ['unknown', 'other'], [undefined, 'other'],
  ])('a run stopped by %p is %s, whatever its text says', (kind, code) => {
    expect(runErrorCode(kind, 'HTTP 401 timed out')).toBe(code);
  });

  test('a cause of ours and the owner\'s own are different codes', () => {
    expect(runErrorCode('llm_error', 'Model x: HTTP 429')).not.toBe(runErrorCode('spend_cap'));
    expect(RUN_ERROR_CODES).toEqual(expect.arrayContaining(['our_key_refused', 'owner_key_refused', 'our_limit', 'owner_limit']));
  });
});
