/**
 * People bring their own model, so an adapter with no provider set never falls
 * back to an address of ours: it uses the provider the tool already has on this
 * computer, or stops before the first turn and says what to set.
 */
export const PROVIDER_MISSING_CODE = 'seat_provider_missing';

/** A whole environment file, ready to save: only the key file's path is the person's own. */
export const PROVIDER_EXAMPLE = Object.freeze({
  model: 'gpt-4o-mini',
  provider: { id: 'openai', baseURL: 'https://api.openai.com/v1', keyFile: '/path/to/your/openai.key' },
});

/**
 * One sentence saying what to set. `setUp` is how the person sets a provider in
 * the tool itself; a public seat can't use that one, so it isn't offered there.
 */
export const providerMissingError = (adapterName, { setUp, isPublic = false } = {}) => Object.assign(
  new Error(`${adapterName} adapter: no model provider is set; pass an environment file with --env (\`agent attach\` or \`agent config\`), `
    + `for example ${JSON.stringify(PROVIDER_EXAMPLE)}${isPublic ? '' : `, or ${setUp}`}.`),
  { code: PROVIDER_MISSING_CODE },
);
