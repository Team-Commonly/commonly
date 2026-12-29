/**
 * People bring their own model, so an adapter with no provider set never falls
 * back to an address of ours: it uses the provider the tool already has on this
 * computer, or stops before the first turn and says what to set.
 */
export const PROVIDER_MISSING_CODE = 'seat_provider_missing';

/**
 * A whole environment file, ready to save: only the key file's path is the
 * person's own. One example serves pi and Goose, private and public: both speak
 * Chat Completions to DeepSeek and send its reasoning back. An OpenAI GPT-5 or
 * GPT-6 model wouldn't do, because Goose calls those through the Responses API,
 * which a public seat's provider proxy refuses.
 */
export const PROVIDER_EXAMPLE = Object.freeze({
  model: 'deepseek-flash',
  provider: { id: 'deepseek', baseURL: 'https://api.deepseek.com', keyFile: '/path/to/your/deepseek.key' },
});

/**
 * One sentence saying what to set. `setUp` is how the person sets a provider in
 * the tool itself; a public seat can't use that one, so it isn't offered there.
 * `agent config --env` replaces the whole environment, so a public seat's
 * example keeps its sandbox: without it the agent would run unconfined.
 */
export const providerMissingError = (adapterName, { setUp, isPublic = false } = {}) => Object.assign(
  new Error(`${adapterName} adapter: no model provider is set; pass an environment file with --env (\`agent attach\` or \`agent config\`), `
    + `for example ${JSON.stringify({ ...PROVIDER_EXAMPLE, ...(isPublic ? { sandbox: { trust: 'public' } } : {}) })}${isPublic ? '' : `, or ${setUp}`}.`),
  { code: PROVIDER_MISSING_CODE },
);
