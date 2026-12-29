import { isDeepStrictEqual } from 'util';

/**
 * Whose each key in an agent's settings is. The record sits in the config
 * itself (`config.suppliedBy`), so a row copied from another carries it along.
 * It names a setting and a user id, never any part of a key. A setting with two
 * people's keys in it has a record for each. One saved before this has none, or
 * an empty one once somebody adds a key to it.
 */
export interface SuppliedSetting { key: string; by: string }

interface Setting { key: string; path: string[]; value: unknown }
type Config = Record<string, unknown>;

const asObject = (value: unknown): Config => {
  if (value instanceof Map) return Object.fromEntries(value);
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Config : {};
};

/** The settings that hold an address or a key, or can. A connected tool counts as one, whole. */
const settingsOf = (config: unknown): Setting[] => {
  const { runtime: rawRuntime, environment: rawEnvironment } = asObject(config);
  const runtime = asObject(rawRuntime);
  const environment = asObject(rawEnvironment);
  const settings: Setting[] = [];
  const add = (path: string[], value: unknown): void => {
    if (value) settings.push({ key: path.join('.'), path, value });
  };
  add(['runtime', 'webhookUrl'], runtime.webhookUrl);
  add(['runtime', 'webhookSecret'], runtime.webhookSecret);
  for (const group of ['authProfiles', 'skillEnv']) {
    Object.entries(asObject(runtime[group])).forEach(([name, value]) => add(['runtime', group, name], value));
  }
  add(['environment', 'provider'], environment.provider);
  (Array.isArray(environment.mcp) ? environment.mcp : []).forEach((entry) => {
    const { name } = asObject(entry);
    if (typeof name === 'string') add(['environment', 'mcp', name], entry);
  });
  return settings;
};

const recordOf = (config: unknown): SuppliedSetting[] => {
  const { suppliedBy } = asObject(config);
  return Array.isArray(suppliedBy) ? suppliedBy as SuppliedSetting[] : [];
};

/** Everyone on record for each setting. */
const suppliersOf = (config: unknown): Map<string, string[]> => {
  const known = new Map<string, Set<string>>();
  recordOf(config).forEach(({ key, by }) => known.set(key, (known.get(key) || new Set<string>()).add(String(by))));
  return new Map([...known].map(([key, people]) => [key, [...people]]));
};

/** Each key and person once: two tools can share a name. */
const withRecord = (config: Config, records: SuppliedSetting[]): Config => {
  const { suppliedBy: _previous, ...rest } = config;
  const suppliedBy = [...new Map(records.map((one) => [JSON.stringify([one.key, one.by]), one])).values()];
  return suppliedBy.length ? { ...rest, suppliedBy } : rest;
};

const SECRET_NAME = /key|token(?!i[sz])|secret|pass|pwd|auth(?!or(?:s|$|[_-]))|cred|bearer|cookie|session|(?:^|[_-])(?:pat|dsn|jwt|pin|otp|sig|signature)(?:$|[_-])/i;

// Even a number or a common word is the secret under one of these.
const ALWAYS_SECRET = /passw|passphrase|passcode|pwd|secret|(?:^|[_-])(?:pass|pin|otp)$/i;

// AUTH_DOMAIN and SESSION_REGION say where or how, not what the secret is. Nor do PATH or GITHUB_ORG.
const PLAIN_NAME = /(?:^|[_-])(?:domain|host|hostname|region|zone|realm|tenant|issuer|audience|scopes?|mode|type|name|user|username|provider|model|version|level|port|ttl|timeout|path|lang|locale|tz|timezone|org|organi[sz]ation|project|team)$/i;

// An account's id or an email lets nobody in. SESSION_ID and AWS_ACCESS_KEY_ID say they might.
const ID_NAME = /(?:^|[_-])(?:id|ids|email)$|[_-]sid$/i;

// A number, a switch or mode word, a host, an address or a reference to a variable.
const PLAIN_VALUE = /^(?:[\d.,+-]{1,10}|true|false|on|off|yes|no|none|auto|enabled|disabled|required|optional|token|basic|bearer|digest|jwt|oauth2?|header|cookie|api[-_]?key|(?:[a-z\d-]{1,63}\.){1,5}[a-z]{2,12}|https?:\/\/[^\s@?]+|\$\{\w+\})?$/i;

// What else a value can be when its name says nothing of a secret.
const PLAIN_WORD = /^(?:[a-z_]{1,12}|[~.]{0,2}\/[\w./-]*)$/i;

// These are keys themselves: an address made to post to, and what well-known services call a key.
const KEY_ADDRESS = /^https?:\/\/(?:hooks\.|\S*webhook)/i;
const KNOWN_KEY = /^(?:sk-|gh[opsu]_|github_pat_|xox[abp]-|glpat-|ntn_)\S{16,}$/;
// An address with a sign-in in it. The sign-in is looked at on its own.
const SIGN_IN_ADDRESS = /^[\w+.-]+:\/\/[^\s/@]+@\S*$/;
const SIGN_IN = /:\/\/([^\s/@:]*)(?::([^\s/@]*))?@/g;

// `-e GITHUB_PAT=…` and `X-Team: …` in a command: a variable or header, as in `env` and `headers`.
const VARIABLE_NAME = /^(?:[A-Z][A-Z\d_]*|[Xx]-[\w-]+)$/;

/** `open`: a variable, a header or a skill's setting, where a value is a secret unless it's plainly not. */
interface Held { name: string; held: string; open: boolean }

const digitsIn = (text: string): number => text.replace(/\D/g, '').length;

/** `mcp-server-git==2025.1.14`, a package and its version. */
const isPackage = (held: string): boolean => held.length <= 100
  && /^[a-z][\w.-]*(?:[=~]=|-)v?\d+(?:\.\d+)+(?:[.+-]?[a-z]+\d*)?$/i.test(held);

const looksLikeKey = (held: string): boolean => (
  /^[\w.~+=-]{20,}$/.test(held) && digitsIn(held) >= 3 && !isPackage(held)
);

/** Some addresses carry a key as a part of their path. */
const keysInPath = (held: string): string[] => (/^https?:\/\//i.test(held)
  ? held.split(/[?#\s]/)[0].split('/').slice(3).filter(looksLikeKey) : []);

const isKey = (held: string): boolean => KEY_ADDRESS.test(held) || KNOWN_KEY.test(held) || keysInPath(held).length > 0;

/**
 * How sure it is that a value is a secret. A `strong` one is the same secret
 * wherever it turns up. A `weak` one is a password like `admin` or `4821`, which
 * says nothing under another name. A `likely` one has no name, or one that
 * doesn't say it's a secret: `acme-inc` can be in two people's tools, so it
 * counts within one setting.
 */
type Certainty = 'strong' | 'weak' | 'likely';

const certaintyOf = ({ name, held, open }: Held): Certainty | null => {
  if (!held || /^(?:true|false|\$\{\w+\})$/i.test(held) || name === 'PWD' || SIGN_IN_ADDRESS.test(held)) return null;
  if (isKey(held)) return 'strong';
  const named = PLAIN_VALUE.test(held) || PLAIN_WORD.test(held) ? 'weak' : 'strong';
  // authDomain reads as auth_Domain.
  const words = name.replace(/([a-z\d])([A-Z])/g, '$1_$2');
  if (PLAIN_NAME.test(words)) return null;
  if (ALWAYS_SECRET.test(words)) return named;
  if (PLAIN_VALUE.test(held)) return null;
  if (ID_NAME.test(words)) return SECRET_NAME.test(words) && !PLAIN_WORD.test(held) ? 'likely' : null;
  if (SECRET_NAME.test(words)) return named;
  // A bare argument counts too when it looks like a key.
  if (looksLikeKey(held)) return open ? 'strong' : 'likely';
  return open && !PLAIN_WORD.test(held) ? 'likely' : null;
};

const bare = (held: string): string => held.trim().replace(/^(?:bearer|basic|token)\s+/i, '');

/** The `name=value` and `Name: value` inside a text. It splits, so a long text takes one pass. */
const pairsIn = (text: string): Held[] => {
  const assigned = text.split(/[\s&]+/)
    .flatMap((part) => (part.includes('?') ? [part, part.slice(part.indexOf('?') + 1)] : [part]))
    // `name==1.2` is a package's version.
    .filter((part) => part.indexOf('=') > 0 && part[part.indexOf('=') + 1] !== '=')
    .map((part) => ({ name: part.slice(0, part.indexOf('=')).split('?').pop() || '', held: part.slice(part.indexOf('=') + 1) }));
  const headers = text.split('\n').filter((line) => line.includes(':')).map((line) => ({
    name: line.slice(0, line.indexOf(':')).split(/[\s=]/).pop() || '', held: line.slice(line.indexOf(':') + 1),
  }));
  return [...assigned, ...headers].map((one) => ({ ...one, open: VARIABLE_NAME.test(one.name) }));
};

/** The password in each address in a text, or a token in its place. */
const signInsIn = (text: string): Held[] => [...text.matchAll(SIGN_IN)].flatMap(([, user, password]) => [
  ...(password ? [{ name: 'password', held: password, open: true }] : []),
  // `https://<token>@host`, and `https://<token>:x@host`.
  ...(user && (!password || looksLikeKey(user)) ? [{ name: '', held: user, open: true }] : []),
]);

/**
 * Every value in a setting with the name it goes by: a field, a variable, a
 * header, the flag before an argument, or a part of a text. A key is taken out
 * of the text around it, so it's still known when the rest is edited. The word
 * in front of a header's key isn't part of the key.
 */
const valuesIn = (value: unknown, name: string, open: boolean): Held[] => {
  if (typeof value === 'string') {
    // Settings written as JSON in one variable or argument, also as `--config={…}`.
    const [, label, json] = /^(?:([\w-]+)=)?(\s*[{[][^]*)$/.exec(value) || [];
    if (json) {
      try {
        const inner = valuesIn(JSON.parse(json), label || name, open || VARIABLE_NAME.test(label || ''));
        if (inner.some(certaintyOf)) return inner;
      } catch { /* not JSON, or nested too deep to read: it's looked at as a text */ }
    }
    return [
      { name, held: value, open }, ...pairsIn(value), ...signInsIn(value),
      ...keysInPath(bare(value)).map((held) => ({ name: '', held, open: false })),
    ].map((one) => ({ ...one, held: bare(one.held) }));
  }
  if (Array.isArray(value)) {
    // `--api-key`, then the key.
    return value.flatMap((part, at) => (
      valuesIn(part, /^-[^=]+$/.test(String(value[at - 1])) ? String(value[at - 1]) : name, open)));
  }
  return Object.entries(asObject(value)).flatMap(([key, part]) => valuesIn(part, key, open));
};

interface ReadSetting extends Setting {
  values: Set<string>; secrets: Set<string>; likely: Set<string>; weak: Set<string>; hasSecret: boolean;
}

/** A setting with every value in it, and its secrets by how sure they are. The weak ones go with their names. */
const read = (setting: Setting): ReadSetting => {
  const { path, value } = setting;
  const isTool = path[1] === 'mcp';
  const values = typeof value === 'string' ? valuesIn(value, '', false)
    : Object.entries(asObject(value)).flatMap(([field, part]) => (
      valuesIn(part, field, !isTool || field === 'env' || field === 'headers')));
  const found = {
    values: new Set<string>(), strong: new Set<string>(), likely: new Set<string>(), weak: new Set<string>(),
  };
  values.forEach((one) => {
    found.values.add(one.held);
    const certainty = certaintyOf(one);
    if (certainty) found[certainty].add(certainty === 'weak' ? `${one.name}=${one.held}` : one.held);
  });
  return {
    ...setting,
    values: found.values,
    secrets: found.strong,
    likely: found.likely,
    weak: found.weak,
    hasSecret: found.strong.size + found.likely.size + found.weak.size > 0,
  };
};

/** What a setting with no secret is known by when its name or its other fields change. */
const addressOf = (value: unknown): string => {
  if (typeof value === 'string') return value;
  const { url, baseURL, command } = asObject(value);
  return JSON.stringify(url || baseURL || command ? [url, baseURL, command] : value);
};

const groupOf = ({ path }: Setting): string => path.slice(0, -1).join('.');

/** On record for a setting that also holds a key nobody is known to have added. */
const NOBODY = '';

/**
 * `after` with its record brought up to date. A setting is on record to
 * everyone whose secret may be in it: whoever wrote one keeps it while any
 * secret from before is still there, and a writer who adds one is named beside
 * them. A strong one counts under whatever name and in any setting, the others
 * only in the same or a renamed setting. One that never had a secret goes by its
 * address. A setting whose secrets or address were all replaced is the
 * writer's alone. Nobody on record stays nobody, also beside a writer who adds
 * a secret. A record already in `after` is ignored, since a request could have
 * sent it.
 */
export const withSuppliers = (before: unknown, after: Config, writer: unknown): Config => {
  const earlier = settingsOf(before).map(read);
  const settings = settingsOf(after).map(read);
  const kept = new Set(settings.map(({ key }) => key));
  const byKey = new Map(earlier.map((one) => [one.key, one]));
  const known = suppliersOf(before);
  const suppliersOfOne = ({ key }: Setting): string[] => known.get(key) || [NOBODY];
  /** Each secret from before, and whose it may be. */
  const whose = new Map<string, Set<string>>();
  earlier.forEach((one) => one.secrets.forEach((secret) => {
    const people = whose.get(secret) || new Set<string>();
    suppliersOfOne(one).forEach((by) => people.add(by));
    whose.set(secret, people);
  }));
  // One that is gone under its old name was renamed, if one with its address is
  // new. Two can have one address, so each is looked at.
  const moved = new Map<string, ReadSetting[]>();
  earlier.filter((one) => !kept.has(one.key)).forEach((one) => {
    const address = `${groupOf(one)} ${addressOf(one.value)}`;
    const sharing = moved.get(address);
    if (sharing) sharing.push(one); else moved.set(address, [one]);
  });

  const peopleOf = (setting: ReadSetting): string[] => {
    const same = byKey.get(setting.key);
    if (same && isDeepStrictEqual(same.value, setting.value)) return suppliersOfOne(same);
    const sources = same ? [same] : moved.get(`${groupOf(setting)} ${addressOf(setting.value)}`) || [];
    const people = new Set([...setting.values].flatMap((held) => [...(whose.get(held) || [])]));
    sources.filter((source) => [...setting.weak].some((one) => source.weak.has(one))
      || [...setting.values].some((held) => source.likely.has(held)))
      .forEach((source) => suppliersOfOne(source).forEach((by) => people.add(by)));
    if (people.size) {
      const isKnown = (held: string) => whose.has(held) || sources.some((source) => source.likely.has(held));
      // An address edited around the key in its path has no new key in it.
      const isNew = (held: string) => !isKnown(held) && !(keysInPath(held).length && keysInPath(held).every(isKnown));
      if ([...setting.secrets, ...setting.likely].some(isNew)
        || [...setting.weak].some((one) => !sources.some((source) => source.weak.has(one)))) {
        people.add(String(writer));
      }
      return [...people];
    }
    if (setting.hasSecret) return [String(writer)];
    // With no secret before or now, it goes by its address.
    const source = sources.find((one) => !one.hasSecret && addressOf(one.value) === addressOf(setting.value));
    return source ? suppliersOfOne(source) : [String(writer)];
  };

  return withRecord(after, settings.flatMap((setting): SuppliedSetting[] => {
    const people = peopleOf(setting);
    return people.some(Boolean) ? people.map((by) => ({ key: setting.key, by })) : [];
  }));
};

/** `config` with the runtime of `source`, and the record that belongs to it. */
export const withRuntimeOf = (config: Config, source: Config): Config => withRecord({ ...config, runtime: source.runtime }, [
  ...recordOf(config).filter(({ key }) => !key.startsWith('runtime.')),
  ...recordOf(source).filter(({ key }) => key.startsWith('runtime.')),
]);

/**
 * `config` without the settings `isTheirs` picks, asked for each person one is
 * recorded to, or once with nobody. A tool goes whole, also when somebody else
 * has a key in it: `alsoIn` names them. `ended` says what kind went. The others
 * stay as they are.
 */
export const withoutSettings = (
  config: unknown, isTheirs: (by: string | undefined) => boolean,
): { config: Config; ended: Array<'webhook' | 'keys'>; alsoIn: string[] } => {
  const known = suppliersOf(config);
  const gone = settingsOf(config).filter(({ key }) => (known.get(key) || [undefined]).some((by: string | undefined) => isTheirs(by)));
  const next: Config = { ...asObject(config) };
  for (const { path: [part, group, name] } of gone) {
    const block = { ...asObject(next[part]) };
    if (name === undefined) {
      delete block[group];
    } else if (Array.isArray(block[group])) {
      block[group] = (block[group] as unknown[]).filter((entry) => asObject(entry).name !== name);
    } else {
      const { [name]: _gone, ...rest } = asObject(block[group]);
      if (Object.keys(rest).length) block[group] = rest; else delete block[group];
    }
    next[part] = block;
  }
  const goneKeys = new Set(gone.map(({ key }) => key));
  // A record can outlive its setting, so theirs goes either way.
  const kept = recordOf(config).filter(({ key, by }) => !goneKeys.has(key) && !isTheirs(String(by)));
  return {
    config: withRecord(next, kept),
    ended: [
      ...(goneKeys.has('runtime.webhookUrl') ? ['webhook' as const] : []),
      ...(gone.some(({ key }) => key !== 'runtime.webhookUrl') ? ['keys' as const] : []),
    ],
    alsoIn: [...new Set(gone.flatMap(({ key }) => known.get(key) || []))].filter((by) => by && !isTheirs(by)),
  };
};
