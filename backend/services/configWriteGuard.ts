/**
 * What a config write may not change on an installed agent
 * (security, 2026-10-15; found reviewing #2224).
 *
 * PATCH /api/registry/pods/:podId/agents/:name lets an agent's installer
 * shallow-merge any `config` key. Three kinds of key are not theirs to write
 * there:
 *
 * - The runtime type. Install is where a runtime is chosen, and install is
 *   where the gates are: the cloudAgents entitlement for runtimes Commonly
 *   runs, and the per-user hosted cap. Changing the type afterwards walked
 *   past both: a self-serve webhook install could become `native` and run on
 *   Commonly's model account. Admins may still change it.
 * - What Commonly's compute does for an agent Commonly runs (native or
 *   hosted): its model, tools, prompt, caps and context size. Every new user
 *   is the installer of their own native Scout, so without this any user
 *   could pick a paid model route, add the approval-proposing tool, or set
 *   `dailyRunCap: 0` to lift the cap. Admins may still change them. The same
 *   holds for `runtime.adapter`: grant-broker confinement and the daemon read
 *   it, so a change to it is refused (TASK-474). On any runtime, a stored
 *   adapter is never cleared by a non-admin (F155).
 * - The kernel's own records (`hosted`), which only the install and
 *   provision routes write. Refused for every caller, admins included: a
 *   hand-written engine or provision stamp is a record that no longer
 *   describes what happened. `schedule` is refused the same way: its one
 *   writer is the schedule route, which validates it and checks ownership.
 *   `suppliedBy` records whose each key is (runtimeSettingSuppliers).
 *   `autoJoinSource` (also under `autonomy`) says a row came from a mention, a
 *   DM or the agent itself, so it can't be changed either; sending back the
 *   stored value is fine, and leaving it out keeps it (keepingJoinSource).
 */

import { invalidMinutes } from './configMinutes';

export const KERNEL_RUN_RUNTIME_TYPES: ReadonlySet<string> = new Set(['native', 'hosted']);

const KERNEL_OWNED_CONFIG_KEYS: readonly string[] = ['hosted', 'schedule', 'suppliedBy'];

/** What the native runtime reads to decide what a turn costs and can do. */
const KERNEL_RUN_COMPUTE_KEYS: readonly string[] = [
  'model',
  'tools',
  'systemPrompt',
  'dailyRunCap',
  'recentMessages',
  'messagesSinceLastPost',
  'maxTurns',
  'maxTokens',
  'maxWallClockMs',
];

/**
 * F695 (ADR-023 A4): keys only an admin writes, on every runtime. A spend cap
 * is read only on runtimes Commonly runs, but install carries the stored value
 * across a reinstall onto any runtime, so a value written on a webhook install
 * would arrive on a hosted one.
 */
const ADMIN_ONLY_CONFIG_KEYS: readonly string[] = ['spendCapUsdPerDay'];

interface ConfigWriteRefusal {
  code: 'invalid_config' | 'kernel_owned_field' | 'runtime_type_change' | 'kernel_run_field' | 'runtime_adapter_clear';
  /** HTTP status: 400 for a malformed body, 403 for a write this caller may not make. */
  status: 400 | 403;
  error: string;
  fields: string[];
}

const asObject = (value: unknown): Record<string, any> | null => {
  if (value instanceof Map) return Object.fromEntries(value);
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, any> : null;
};

const normalizeRuntimeType = (value: unknown): string => String(value ?? '').trim().toLowerCase();

export const storedRuntimeType = (config: unknown): string => {
  const runtime = asObject(asObject(config)?.runtime);
  return normalizeRuntimeType(runtime?.runtimeType);
};

const storedAdapter = (config: unknown): string => {
  const runtime = asObject(asObject(config)?.runtime);
  return normalizeRuntimeType(runtime?.adapter);
};

/** How a row came to be, as the config stores it. Unset and null are the same. */
const joinSources = (config: unknown): Record<string, unknown> => {
  const stored = asObject(config);
  return {
    'config.autoJoinSource': stored?.autoJoinSource ?? null,
    'config.autonomy.autoJoinSource': asObject(stored?.autonomy)?.autoJoinSource ?? null,
  };
};

/** The merged config with the stored join source back in an `autonomy` block that replaced the one holding it. */
export const keepingJoinSource = (next: Record<string, any>, existingConfig: unknown): Record<string, any> => {
  const source = joinSources(existingConfig)['config.autonomy.autoJoinSource'];
  return source === null ? next : { ...next, autonomy: { ...asObject(next.autonomy), autoJoinSource: source } };
};

/**
 * Why this write is refused, or null when it may proceed. `targets` are the
 * stored configs of every installation the write would reach.
 */
export const configWriteRefusal = ({
  requested,
  targets,
  isInstanceAdmin,
}: {
  requested: unknown;
  targets: unknown[];
  isInstanceAdmin: boolean;
}): ConfigWriteRefusal | null => {
  if (requested === undefined || requested === null) return null;
  const body = asObject(requested);
  // A shallow merge spreads whatever it is given: a string becomes indexed
  // keys, and `runtime: null` erases the stored runtime and with it the type
  // every rule below reads. Neither shape is a valid write.
  if (!body) {
    return {
      code: 'invalid_config', status: 400, error: 'config must be an object.', fields: ['config'],
    };
  }
  if ('runtime' in body && !asObject(body.runtime)) {
    return {
      code: 'invalid_config', status: 400, error: 'config.runtime must be an object.', fields: ['config.runtime'],
    };
  }
  // Every reader takes a non-string adapter for none (grantBrokerConfinement
  // normalizeAdapter), so `{}` or `[]` would be a clear the guard below cannot
  // see (CodeRabbit on #4105). null is the one non-string that means a clear.
  const sentRuntime = asObject(body.runtime);
  if (sentRuntime && 'adapter' in sentRuntime && sentRuntime.adapter !== null && typeof sentRuntime.adapter !== 'string') {
    return {
      code: 'invalid_config', status: 400, error: 'config.runtime.adapter must be a string.', fields: ['config.runtime.adapter'],
    };
  }

  const badMinutes = invalidMinutes(body);
  if (badMinutes) return { code: 'invalid_config', status: 400, ...badMinutes };

  const sentAutonomy = asObject(body.autonomy);
  const sentSources = [
    ...('autoJoinSource' in body ? ['config.autoJoinSource'] : []),
    ...(sentAutonomy && 'autoJoinSource' in sentAutonomy ? ['config.autonomy.autoJoinSource'] : []),
  ].filter((field) => targets.some((target) => joinSources(target)[field] !== joinSources(body)[field]));
  const owned = [...KERNEL_OWNED_CONFIG_KEYS.filter((key) => key in body).map((key) => `config.${key}`), ...sentSources];
  if (owned.length) {
    return {
      code: 'kernel_owned_field',
      status: 403,
      error: 'Commonly writes this part of an agent\'s configuration itself; it cannot be set by a request.',
      fields: owned,
    };
  }
  if (isInstanceAdmin) return null;

  const runtime = asObject(body.runtime);
  if (runtime && 'runtimeType' in runtime) {
    const requestedType = normalizeRuntimeType(runtime.runtimeType);
    if (targets.some((target) => storedRuntimeType(target) !== requestedType)) {
      return {
        code: 'runtime_type_change',
        status: 403,
        error: 'An agent\'s runtime cannot be changed here. Install the agent again with the runtime you want.',
        fields: ['config.runtime.runtimeType'],
      };
    }
  }

  const adminOnly = ADMIN_ONLY_CONFIG_KEYS.filter((key) => key in body);
  if (adminOnly.length) {
    return {
      code: 'kernel_run_field',
      status: 403,
      error: 'Only an admin of this Commonly instance can set an agent\'s spend cap.',
      fields: adminOnly.map((key) => `config.${key}`),
    };
  }

  const compute = KERNEL_RUN_COMPUTE_KEYS.filter((key) => key in body);
  if (compute.length && targets.some((target) => KERNEL_RUN_RUNTIME_TYPES.has(storedRuntimeType(target)))) {
    return {
      code: 'kernel_run_field',
      status: 403,
      error: 'Commonly runs this agent, so Commonly sets its model, tools and limits.',
      fields: compute.map((key) => `config.${key}`),
    };
  }

  // The adapter names the CLI a seat runs, and grant-broker confinement and the
  // daemon read it. The settings page echoes the stored value on every save, so
  // only a change is refused: an echo of what is stored passes.
  if (runtime && 'adapter' in runtime) {
    const requestedAdapter = normalizeRuntimeType(runtime.adapter);
    if (targets.some((target) => KERNEL_RUN_RUNTIME_TYPES.has(storedRuntimeType(target))
      && storedAdapter(target) !== requestedAdapter)) {
      return {
        code: 'kernel_run_field',
        status: 403,
        error: 'Commonly runs this agent, so Commonly sets its runtime adapter.',
        fields: ['config.runtime.adapter'],
      };
    }
    // F155: clearing a stored adapter is not a switch. A codex row left with no
    // host and no adapter reads as Commonly-run (grantBrokerConfinement
    // runsOnCommonly), which loosens grant confinement and passes the hosted
    // re-judge. A switch to another adapter stays the installer's.
    if (!requestedAdapter && targets.some((target) => storedAdapter(target))) {
      return {
        code: 'runtime_adapter_clear',
        status: 403,
        error: 'A runtime adapter can be switched here but not removed.',
        fields: ['config.runtime.adapter'],
      };
    }
  }
  return null;
};

/**
 * The runtime block a write leaves behind, with a type every reader matches.
 * A caller who may not change the type gets the stored one back whatever they
 * sent (equal after normalizing, or the write was refused): saving their
 * spelling would let `HOSTED` past readers that match `hosted` exactly.
 * An admin's type is saved normalized. A request that sends
 * `runtime` without a type (the Agents Hub sends only auth profiles and skill
 * env) keeps the stored one instead of erasing it.
 */
export const runtimeKeepingType = (
  requestedRuntime: Record<string, any>,
  existingConfig: unknown,
  { mayChangeType }: { mayChangeType: boolean },
): Record<string, any> => {
  const stored = asObject(asObject(existingConfig)?.runtime);
  const storedType = stored?.runtimeType;
  if (mayChangeType && 'runtimeType' in requestedRuntime) {
    return { ...requestedRuntime, runtimeType: normalizeRuntimeType(requestedRuntime.runtimeType) };
  }
  const { runtimeType: _sent, ...rest } = requestedRuntime;
  // The adapter is kept the same way for a caller who may not change it: a save
  // that omits it must not erase it, or the guard's stored-value check is bypassed.
  // An echo in another spelling (' CODEX ' for 'codex') saves the stored value,
  // so the raw spelling never reaches a reader that matches exactly (CodeRabbit on #2626).
  if (!mayChangeType && stored && 'adapter' in stored) {
    const sameAdapter = normalizeRuntimeType(requestedRuntime.adapter) === normalizeRuntimeType(stored.adapter);
    if (!('adapter' in requestedRuntime) || sameAdapter) rest.adapter = stored.adapter;
  }
  // `host` says who runs the seat (`cloud` or `byo`), and readers decide on it:
  // `isCloudRuntime` (entitlement) and the grant broker's `runsOnCommonly`. A
  // caller who may not change the type may not change it either: the stored
  // value is kept, a request's is ignored. The Settings harness switch sends
  // `{ runtime: { adapter } }`, and rebuilding without the stored host turned an
  // attached codex seat into one every reader took for Commonly's (#3458).
  // An admin's save that omits it keeps it too.
  if (!mayChangeType) {
    if (stored && 'host' in stored) rest.host = stored.host;
    else delete rest.host;
  } else if (!('host' in requestedRuntime) && stored && 'host' in stored) {
    rest.host = stored.host;
  }
  return storedType ? { ...rest, runtimeType: normalizeRuntimeType(storedType) } : rest;
};
