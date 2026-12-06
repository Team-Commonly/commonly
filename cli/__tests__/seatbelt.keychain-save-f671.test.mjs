/**
 * F671: a Claude login seat's jail may save a renewed login back to the
 * keychain it reads, when the adapter asks (a workspace seat). The save takes a
 * `.fl<hex>` lock file beside the keychain, names its temp file from the
 * sandbox sentinel, and renames it over login.keychain-db, so the profile
 * admits exactly those names in the person's own Keychains folder, by its real
 * path. Temp folders stand in for the homes; no real keychain is touched.
 */
import {
  mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { buildSeatbeltProfile } from '../src/lib/sandbox/seatbelt.js';

const SENTINEL = '(allow sysctl-read (sysctl-name "security.mac.sandbox.sentinel"))';
const escapeRegex = (path) => path.replace(/[\\^$.|?*+()[\]{}]/g, '\\$&');
const saveRules = (folder) => [
  `(allow file-read* file-write* (regex #"^${escapeRegex(folder)}/\\.fl[0-9A-F]+$"))`,
  `(allow file-read* file-write* (regex #"^${escapeRegex(folder)}/login\\.keychain-db([-.][^/]+)?$"))`,
];
// The regexes the profile carries, as JavaScript sees them.
const regexesIn = (profile) => [...profile.matchAll(/\(regex #"([^"]+)"\)\)$/gm)]
  .map(([, source]) => new RegExp(source))
  .filter((re) => re.source.includes('Keychains'));

describe('Seatbelt profile for a keychain save (F671)', () => {
  let root;
  let workspace;
  let state;
  let personHome;
  let keychains;

  const profileFor = (opts = {}) => buildSeatbeltProfile({
    workspacePath: workspace,
    executablePath: '/usr/bin/true',
    statePath: state,
    allowClaudeRuntimeAccess: true,
    keychainHome: personHome,
    ...opts,
  });

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'commonly-f671-'));
    workspace = join(root, 'workspace');
    state = join(root, 'state');
    mkdirSync(workspace);
    mkdirSync(state);
    // The person's home sits behind a link, so its real path differs from the
    // one the read rule names, on every host.
    mkdirSync(join(root, 'real-homes'));
    symlinkSync(join(root, 'real-homes'), join(root, 'homes'));
    personHome = join(root, 'homes', 'person.name');
    keychains = join(personHome, 'Library', 'Keychains');
    mkdirSync(keychains, { recursive: true });
    writeFileSync(join(keychains, 'login.keychain-db'), 'not a real keychain');
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test('by default the keychain stays read-only: no sentinel, no write rule', () => {
    const profile = profileFor();
    expect(profile).toContain('login.keychain-db');
    expect(profile).not.toContain(SENTINEL);
    expect(profile).not.toMatch(/file-write\*[^\n]*Keychains/);
  });

  test('a save admits the sentinel and the lock, temp and keychain names, at both paths of the folder', () => {
    const profile = profileFor({ allowKeychainSave: true });
    const real = realpathSync(keychains);
    expect(real).not.toBe(keychains);
    expect(profile).toContain(SENTINEL);
    for (const rule of [...saveRules(keychains), ...saveRules(real)]) expect(profile).toContain(rule);
    // Never the folder itself, never the person's Library.
    expect(profile).not.toMatch(/\(subpath "[^"]*Keychains"\)/);
    expect(profile).not.toContain(`(subpath "${realpathSync(join(personHome, 'Library'))}")`);
  });

  test('the names a save writes match; anything else in or beside the folder does not', () => {
    const [lock, keychain] = regexesIn(profileFor({ allowKeychainSave: true }));
    const at = (name) => `${keychains}/${name}`;
    expect(lock.test(at('.fl1A2B3C4D'))).toBe(true);
    expect(keychain.test(at('login.keychain-db'))).toBe(true);
    expect(keychain.test(at('login.keychain-db.sb-0123abcd-Xy9Q'))).toBe(true);
    expect(keychain.test(at('login.keychain-db-journal'))).toBe(true);
    for (const name of ['.flzz', '.fl1A2B/x', 'other.keychain-db', 'login.keychain', 'login.keychain-db/x', 'metadata.keychain-db']) {
      expect(lock.test(at(name)) || keychain.test(at(name))).toBe(false);
    }
    // The dot in the folder's own name is literal, not "any character".
    expect(keychain.test(at('login.keychain-db').replace('person.name', 'personXname'))).toBe(false);
  });

  test('a linked seat Keychains folder adds the folder its keychain resolves to', () => {
    mkdirSync(join(state, 'Library'), { recursive: true });
    symlinkSync(keychains, join(state, 'Library', 'Keychains'));
    const profile = profileFor({ allowKeychainSave: true });
    for (const rule of saveRules(realpathSync(keychains))) expect(profile).toContain(rule);
  });

  test('a key seat gets no keychain rule at all, save or not', () => {
    const profile = profileFor({ allowClaudeRuntimeAccess: false, allowKeychainSave: true });
    expect(profile).not.toContain('login.keychain-db');
    expect(profile).not.toContain(SENTINEL);
  });

  test('a folder whose path holds a quote gets no write rule, so the save fails closed', () => {
    personHome = join(root, 'homes', 'a "quoted" home');
    mkdirSync(join(personHome, 'Library', 'Keychains'), { recursive: true });
    const profile = profileFor({ allowKeychainSave: true });
    expect(profile).toContain('login.keychain-db');
    expect(profile).not.toMatch(/file-write\*[^\n]*Keychains/);
  });
});
