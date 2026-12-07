// prepack: refuse to pack the CLI without its bundled runtime packages.
// `npm pack` on a tree where npm ci has not run exits 0 and silently leaves
// node_modules/@commonlyai/* out of the tarball, which would publish a CLI
// whose adapters cannot load. The seats package also imports the provider
// proxy by its sibling path, so both must be there.
import { existsSync } from 'fs';

for (const name of ['seats', 'provider-proxy']) {
  const manifest = new URL(`../node_modules/@commonlyai/${name}/package.json`, import.meta.url);
  if (!existsSync(manifest)) {
    console.error(`@commonlyai/${name} is not installed in cli/node_modules; run \`npm ci\` in cli/ before packing or publishing`);
    process.exit(1);
  }
}
