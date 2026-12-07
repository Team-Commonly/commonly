// The per-spawn loopback proxy that holds a provider key ships as its own
// package, @commonlyai/provider-proxy (packages/provider-proxy). This path stays
// so existing imports of @commonlyai/seats/wire/provider-proxy keep working.
//
// Imported by its sibling path, not its package name: Node resolves a linked
// package from its real path, and packages/seats has no node_modules of its
// own. The two packages are siblings in both layouts this file runs in:
// packages/{seats,provider-proxy} in this repo, and
// node_modules/@commonlyai/{seats,provider-proxy} inside the CLI tarball,
// which bundles both.
export * from '../../../provider-proxy/src/index.js';
