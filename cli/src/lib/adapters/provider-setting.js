/**
 * People bring their own model, so an adapter with no provider set never falls
 * back to an address of ours: it uses the provider the tool already has on this
 * computer, or stops before the first turn and says what to set.
 */
export const PROVIDER_MISSING_CODE = 'seat_provider_missing';

/**
 * A whole environment file, ready to save: only the key file's path is the
 * person's own. pi asks every model for reasoning, tools and up to 32000 output
 * tokens in one Chat Completions call, which OpenAI's docs promise for no
 * current model, so pi's names a DeepSeek one. Goose's stays on OpenAI: DeepSeek
 * refuses a tool turn whose reasoning isn't sent back, and pi does send it.
 */
export const PROVIDER_EXAMPLES = Object.freeze({
  pi: {
    model: 'deepseek-flash',
    provider: { id: 'deepseek', baseURL: 'https://api.deepseek.com', keyFile: '/path/to/your/deepseek.key' },
  },
  goose: {
    model: 'gpt-6.2-sol',
    provider: { id: 'openai', baseURL: 'https://api.openai.com/v1', keyFile: '/path/to/your/openai.key' },
  },
});

/**
 * One sentence saying what to set. `setUp` is how the person sets a provider in
 * the tool itself; a public seat can't use that one, so it isn't offered there.
 * `agent config --env` replaces the whole environment, so a public seat's
 * example keeps its sandbox: without it the agent would run unconfined.
 */
export const providerMissingError = (adapterName, { setUp, isPublic = false } = {}) => Object.assign(
  new Error(`${adapterName} adapter: no model provider is set; pass an environment file with --env (\`agent attach\` or \`agent config\`), `
    + `for example ${JSON.stringify({ ...PROVIDER_EXAMPLES[adapterName], ...(isPublic ? { sandbox: { trust: 'public' } } : {}) })}${isPublic ? '' : `, or ${setUp}`}.`),
  { code: PROVIDER_MISSING_CODE },
);
