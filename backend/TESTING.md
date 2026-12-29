# Backend Testing Guide

This guide describes the two backend test tiers introduced by **[ADR-009](../docs/adr/ADR-009-test-tiers-and-ci-cd-to-gke.md)** (Phase 1) and how each runs locally and in CI.

## Tiers at a glance

| Tier | Location | What it exercises | `INTEGRATION_TEST` | Runs on |
|---|---|---|---|---|
| **0 — Unit** | `__tests__/unit/`, route-handler tests with mocks | In-memory / mocked everything | unset | every backend PR, the merge queue, main (CI job `Backend tests`) |
| **1 — Service** | `__tests__/service/`, `__tests__/services/` | Real MongoDB + PostgreSQL from service containers | `true` | every backend PR, main (CI job `Service Tests (Tier 1 — real DBs)`) |

Higher tiers (1.5 chart-lint, 2 cluster smoke, 3 dev-env smoke) are out of scope for this doc — see ADR-009.

## Tier 0 — Unit

Default mode. `setupMongoDb()` spins up `MongoMemoryServer`; `setupPgDb()` uses `pg-mem`. No network, no ports, no containers. Everything under `__tests__/unit/`, `__tests__/services/`, and route-handler tests that mock their DB models falls here.

```bash
cd backend && npm test
cd backend && npm run test:coverage
cd backend && npm run test:watch
npm test -- registry.runtime-tokens.test.js        # single file
```

## Tier 1 — Service (real DBs)

Everything under `__tests__/service/`. When `INTEGRATION_TEST=true` is set, `__tests__/setup.js` populates `MONGO_URI` / `PG_*` defaults and `testUtils.js` connects to the real Mongo / Postgres instead of the in-memory servers. Same test bodies, same assertions — only the DB layer changes.

Run locally against Docker Compose:

```bash
./dev.sh up                        # boots mongo:27017 and postgres:5432
./dev.sh test:integration          # INTEGRATION_TEST=true npm --prefix backend test
```

Run only the service directories, one file after the other:

```bash
cd backend && INTEGRATION_TEST=true \
  MONGO_URI=mongodb://localhost:27017/commonly-test \
  PG_HOST=localhost PG_PORT=5432 PG_DATABASE=commonly-test \
  PG_USER=postgres PG_PASSWORD=postgres PG_SSL_ENABLED=false \
  npx jest --testPathPattern="__tests__/service" --forceExit --runInBand
```

The suites in one jest process share a database and clean up after each other, so they can't run side by side in it. CI gets its speed from `scripts/run-service-tests.sh <groups>`, which starts several jest processes, each with its own share of the files and its own Mongo and Postgres database.

Schema source: ordered files in `backend/config/migrations/`. `testUtils.setupPgDb()` runs the boot migration runner after `CREATE EXTENSION IF NOT EXISTS pgcrypto`. `config/schema.sql` aliases the frozen first migration for older fixtures. See [the migration contract](../docs/database/schema-migrations.md).

> **A fresh database alone does not prove an upgrade.**
> Tier 1 normally provisions fresh PostgreSQL per CI run, and many Tier 0
> fixtures inspect SQL as text. An upgrade needs an additional arrangement:
> start from the previous populated table shape, apply pending migrations,
> and assert the new column appears without losing data. See
> `__tests__/unit/models/threadingSchemaRetrofit.test.js`.
>
> This is not hypothetical. On 2026-08-22 `thread_root_id` shipped declared
> only inside its `CREATE TABLE`; both tiers were green and the column would
> never have existed on the live instance, throwing at boot on the index and
> failing every INSERT that named it. New migrations need an existing-shape
> test. `__tests__/service/pgMigrations.test.js` now exercises that path with
> real PostgreSQL, plus rollback and concurrent boots.

Tier-1 setup logs `[tier1] Connected to real MongoDB …` and `[tier1] Connected to real Postgres …` so the CI run log makes the mode obvious.

## Test helpers (`__tests__/utils/testUtils.js`)

| Helper | Tier 0 behavior | Tier 1 behavior |
|---|---|---|
| `setupMongoDb()` | `MongoMemoryServer.create` + `mongoose.connect` | `mongoose.connect(process.env.MONGO_URI)` |
| `closeMongoDb()` | disconnect + stop memory server | disconnect |
| `clearMongoDb()` | `deleteMany({})` per collection | same |
| `setupPgDb()` | `pg-mem` + hand-crafted pods/pod_members/messages tables | `new pg.Pool(...)` + `pgcrypto` + apply `schema.sql` |
| `clearPgDb()` | ordered `DELETE FROM` | `TRUNCATE … RESTART IDENTITY CASCADE` |
| `closePgDb()` | `pool.end()` | `pool.end()` |
| `generateTestToken(userId)` | signs with `process.env.JWT_SECRET` | same |
| `createTestUser / Pod / Message` | Mongoose model instantiation | same |

The branch is controlled by `process.env.INTEGRATION_TEST === 'true'`. `__tests__/setup.js` reads this at suite start and populates `MONGO_URI` / `PG_*` defaults when set; when unset, it **deletes** them (`delete process.env.PG_HOST`) so accidental real-DB connections fail loudly. Assigning `undefined` does not do that: Node stores the **string** `'undefined'`, which is truthy, and every `if (process.env.PG_HOST)` guard in the backend then takes the configured branch — including `config/db-pg.ts:75`, which builds a `Pool` for a host named `undefined` instead of leaving `pool` null (#1873).

**`process.env` is per test FILE, not per test worker.** `jest-environment-node` gives each file its own detached copy (`jest-util`'s `createProcessObject`), so two files in one `--runInBand` worker — same pid — never observe each other's writes. Two consequences: no cross-file cleanup is owed for a `process.env` write inside a file, and a variable set in one file cannot be inherited by the next. The copy is also detached from the *real* environment, which is why writing `process.env.TMPDIR` does not move `os.tmpdir()` under Jest (see `docs/development/review-checklist.md` rule 31) — **a child process needs its env passed explicitly**; `child_process`'s default env reads the real environment, not the test file's copy.

## Authoring rules

- **Tier 0 tests don't cross-import `mongoServer` / `pgDb`.** The real-services branch doesn't export them. Use the helpers; if you need direct access, add a narrow helper in `testUtils.js` that works in both tiers.
- **Real PG needs `pgcrypto` for `gen_random_uuid()`.** `setupPgDb` creates the extension for Tier 1 — don't call `gen_random_uuid()` in a test that only runs under Tier 0 unless you're also registering the pg-mem function.
- **FK ordering matters under real PG.** `pod_members.pod_id` and `messages.pod_id` reference `pods(id) ON DELETE CASCADE`. Tests that insert raw rows must insert into `pods` first. `clearPgDb()` uses `TRUNCATE … CASCADE` to sidestep this on teardown.
- **pg-mem matches nothing for `= ANY($n::int[])` with an array parameter, silently.** A Tier 0 test of such a query passes with an empty result that looks like "nothing qualified". Expand the list to one placeholder per value (`IN ($4, $5, …)`), as `agentPostedSince` in `services/unansweredMentionService.ts` does, and prove the query against real PG in Tier 1 (`agentPostedSince.realPg.test.js`). Found on F237, 2026-11-12.
- **pg-mem's FK actions are pinned, and two are not PostgreSQL.** `__tests__/service/pgMemFkActions.test.js` measures them. `ON DELETE CASCADE`, `ON DELETE SET NULL`, `NO ACTION` and `RESTRICT` match PostgreSQL for the shipped schema. `ON UPDATE CASCADE` is rejected rather than cascaded, and `ON DELETE SET DEFAULT` sets NULL rather than the default. A Tier 0 test that depends on either of those is testing pg-mem, not production. Assert that path in Tier 1 (real PG), or change the fixture. The pinned expectations follow the PostgreSQL docs and have not yet been confirmed against a live server.
- **Timeouts.** Real Mongo operations are slower than in-memory. `jest.setTimeout(30000)` is set globally in `__tests__/setup.js`; avoid hardcoded shorter timeouts in Tier 1 tests. **A timeout in a cold parallel run is contention before it is a regression**: nine `MongoMemoryServer` boots in one cold pass can push a suite past the global 30 s on their own, and the same nine suites then pass three runs in a row (95/95 at default workers, 95/95 at `-w 2`, and the suite that timed out passing 15/15 alone — that third figure is one suite, not nine). Re-run the suite alone before reading the timeout as the diff's.
- **New route registration? It needs a rate limiter ahead of auth.** `__tests__/unit/routes/routeRateLimitGuard.test.js` scans every `router.<verb>(path, …)` under `routes/` and fails when a registration has no `*RateLimit*` middleware, or has one behind `auth`/`agentRuntimeAuth`/`dualAuth` (the auth lookup is the DB work CodeQL's js/missing-rate-limiting flags). A file-level `router.use(auth)` counts as auth for every route after it, the last argument is the handler (never a limiter), and `router.route(path)` chains are scanned per verb. Shape to copy: `routes/agentHooks.ts`. Pre-existing violations sit in `routeRateLimitGuard.baseline.json`, which may only shrink — fix the route, never extend the list; delete a row once its route is compliant.
- **The cast performed by mongoose's array wrapper is part of the measurement, and two mechanisms return the same `true`.** `pod.members` is wrapped in a `MongooseArray` on a hydrated document, so `doc.members.includes('<hex>')` is **true** (the wrapper casts) while `[objectId].includes('<hex>')` over the same values is **false**. But `JSON.parse(JSON.stringify(doc)).members.includes('<hex>')` is **also true** — for a different reason: serialisation turned the values into hex *strings*. So a `true` can come from the cast or from the values having stopped being ObjectIds, and the two are indistinguishable in a green run: say in the test which mechanism produced it, because a `true` from a serialised fixture is a fact about the fixture and proves nothing about the real document. (`doc.toObject()` is the third shape and answers **false**.) Name the mechanism precisely, because the name sends the next reader to a specific place in mongoose: `pod.members` is a genuine `Array` that mongoose has patched (`Array.isArray` true, `isMongooseArray` true) — **not** a `DocumentArray`, whose marker `isMongooseDocumentArray` is *absent* here (`undefined`, not `false`), and which is the subdocument-array case this schema does not use. So the cast comes from mongoose's array patching; a plain array literal carries neither marker and returns `false`. And print the value raw, because `!!` in a probe coerces `undefined` to `false` — three distinguishable states into two, with the printed result still looking like a measurement; the first measurement of this property was reported as `false` for exactly that reason, and the same error one layer down is what this bullet is about. **`constructor.name` is not a shape control either**: it reads `'Array'` for both a patched array and a plain one, so it fails silently where `isMongooseArray` discriminates. (Measured on mongoose 7.8.6 with both predicates, not inferred from the property name.) *(Earned 2026-09-27, TASK-166/#1945, from two different mistakes. One fixture declared an unlisted creator and `Pod`'s pre-save hook silently repaired it — the error was in the fixture, not in the assertion, and the state that reached the assertion was never the state the test named. Running the hydrated document and the bare array in one probe as a deliberate contrast is what made the two mechanisms separable, and added the JSON third shape. The rule is the same for both: the instrument, not the answer, is what the green run certifies.)*
- **A mutation is evidence only once the replacement has been shown to apply.** Assert the occurrence count before replacing — a mutating script whose old-string is built by a pipeline can come out empty, match everywhere, and print a normal green run — and read a green result whose diff is empty as a broken instrument rather than a surviving mutant. The tell is in the edit, not the result: count the matches, and refuse the mutation when the count is not what the plan says. *(Earned 2026-09-27, TASK-166/#1945: the first attempt at the invite-route term built its old-string from a shell pipeline that came out empty — the replace matched 11,445 sites and the run reported 95/95 green, an unapplied mutation that would have been filed as a survivor.)*
- **A mutation that reddens arms it cannot reach means the instrument did not run.** The two rules above are visible in the instrument's own output — an unapplied replace leaves an empty diff, a fixture that is not the real shape answers the wrong question. This one is visible only in the *shape* of the red: when a mutation to one module reddens a suite that never imports it, the mutation is not the cause, and the run has already told you it is lying. Do not triage those reds one at a time and do not "fix" the file under test — find what the mutation actually touched. Measured audit trail: a ledger's restore helper was `open(dest, 'w').write(open(src).read())`, which truncates the destination *before* reading the backup; a missing backup left the module under test at **zero bytes**, and the symptom was a controller mutation reddening **all six arms of an unrelated script suite**. The tell was never the count — the reds had no causal path to the mutation. Read the source before opening the destination for write, and assert the backup is non-empty. *(Earned 2026-09-27, TASK-167/#1948; a second instance surfaced the same night: a ts-jest compile error that printed `Test Suites: 1 failed, 3 passed` with `Tests: 20 passed, 20 total` and **exit 1**. The failed suite contributed **zero** tests, so the count was complete for the suites that ran and silent about the one that did not — the number was internally consistent, which is why it reads as a normal green. That changes what to look for: **a suite that fails to run shows up as a missing contribution, not as a red test**, so the check is the count against the baseline (91 → 20), not a scan for failures.)*
- **A race test for a compare-and-swap needs a barrier at the database call.** Two writes started together can run one after the other. The second then fails at the service's own revision check, and the test passes with the database predicate removed. Hold both writes at the update call until both have read the revision, and show the test going red once with the predicate taken out of the filter (`__tests__/service/podConventions.persistence.test.js`, F124, 2026-11-14).
- **Give a fake id the real shape.** A pod or user id like `'pod-1'` is skipped by any code that checks the shape first, so a test can pass without running that code. On F566 (2026-11-23), eleven registry tests used `'pod-1'`, and in them the outsider-grant join policy never reached a real grant lookup, because `nativeOutsiderGrantPolicy.ts` drops ids that aren't 24-hex. Once a registry guard refused malformed ids, the swap to a hex id surfaced an unmocked `Pod.find` in two suites. Use a 24-hex string such as `'6a00000000000000000000a1'`.
- **New test file, which tier?** Put it under `__tests__/service/` if it exercises real query semantics (Mongo index behavior, regex, ObjectId coercion, PG ILIKE, transactions). Put it under `__tests__/unit/` or similar if a mocked DB is sufficient.

- Never use Jest `{ virtual: true }` for a module that exists on disk; under shared workers it can resolve a different module ID and silently bypass the mock (#1691).
- **A local 401, 404 or 503 that no route explains may not be your app.** `request(app)` binds a port on `::` and used to connect to 127.0.0.1, so on macOS another process's 127.0.0.1 listener on that port answered instead (`provider relay: 404` was a leaked test server). `__tests__/utils/supertestLoopback.js` calls `::1` on macOS. A server you start yourself on `listen(0)` and call by 127.0.0.1 has the same trap: bind it to `127.0.0.1`.

## Frontend and other suites

Frontend testing is documented separately at `frontend/TESTING.md`. Contracts tests (`__tests__/contracts/`) are Tier 0 by default and use provider mocks.

## Docker-based runs

```bash
./dev.sh test                   # Tier 0 in backend container
./dev.sh shell backend          # interactive shell; run `npm test` inside
./dev.sh test:integration       # Tier 1 against Docker Compose services (./dev.sh up required)
```

## Node 25+ kills any suite whose require graph reaches `buffer-equal-constant-time`

Node 25 removed `SlowBuffer` — 22 and 24 still have it, 25 and 26 do not
(measured: `node -e "typeof require('buffer').SlowBuffer"` is `function` on 22
and 24, `undefined` on 25 and 26; the removal landed at 25, so "Node 26" — how
this was first described — understates the range).
`buffer-equal-constant-time/index.js:37` reads
`SlowBuffer.prototype.equal` at **module scope**, so it throws the moment it is
required — before any test runs:

```
TypeError: Cannot read properties of undefined (reading 'prototype')
    at Object.<anonymous> (backend/node_modules/buffer-equal-constant-time/index.js:37:35)
```

The line one might expect to be at fault, `Buffer.prototype.equal =
SlowBuffer.prototype.equal = …` at `:31`, sits inside `bufferEq.install` and
never runs. The unconditional **read** at `:37` is the one that fires.

**`jsonwebtoken` is the common importer, not the failing package.** The chain is
`jsonwebtoken` → `jws` → `jwa` → `buffer-equal-constant-time`, and both
`require('jsonwebtoken')` and `require('buffer-equal-constant-time')` throw at
the identical frame. So a "will this suite die on 25+?" check must ask whether
that leaf is in the require graph — grepping a suite for the string
`jsonwebtoken` misses every suite that reaches it transitively, and blames the
wrong package when it hits.

It fails **loudly**: `Tests: 0 total` and a non-zero exit, never a silent skip.
A red suite here is an environment artifact and not a defect in the change under
test — do not "fix" a PR against it.

**Upgrading escapes nothing** (@sprint-review), which is the first thing anyone
tries. Measured against the registry 2026-08-25:

| package | latest | what it pins |
|---|---|---|
| `jsonwebtoken` | 9.0.3 | `jws ^4` |
| `jws` | 4.0.1 | `jwa ^2.0.1` |
| `jwa` | 2.0.1 | `buffer-equal-constant-time ^1.0.1` |
| `buffer-equal-constant-time` | **1.0.1** | nothing — zero deps |

The leaf is at its latest published version *and* that version is the one that
breaks, so the whole chain resolves onto it even fully upgraded. There is no
fixed release to move to; the package is simply abandoned at the breaking
version. Don't spend an afternoon on `npm update`.

**Abandoned is not unfixable, though** (@sprint-review). "No fixed release
exists" reads as a dead end and this one isn't: the two offending lines are
unreachable from our call path, so they can be replaced wholesale. `jwa`
imports the package at `index.js:1` and uses it in exactly one place —
`index.js:141`, the plain `bufferEqual(a, b)` comparison — and `.install()` /
`.restore()`, the only things lines 36-37 exist to support, are called nowhere
in `jwa`, `jws`, or `jsonwebtoken`. So a two-line `patch-package` diff, an npm
`overrides` pin, or a jest `moduleNameMapper` stub that supplies only the
comparison function is a faithful replacement rather than a test-only shim.
Note that is a stub of the *leaf*, not of `jsonwebtoken` — the caution below
about stubbing `jsonwebtoken` doesn't apply, because real signing and verifying
still run against a real comparison.
That is the move **if Node 25+ ever becomes mandatory** — not now, while 25+ is
optional and Node 22 is the right answer.

Note the remedy has to intercept the `require`. Lines 36-37 are dead by
*purpose* and live by *execution*: they sit at module top level and run
unconditionally, so declining to call `install()` does not avoid them.

The leaf is also the tree's only casualty — but check that by **where the
dereference sits, not by whether the module loads** (@sprint-review). Sixteen
packages under `backend/node_modules` mention `SlowBuffer`; requiring each one
and watching it survive proves nothing, because a require-time probe is blind
to every deref behind a function boundary, which is both the commoner shape and
the worse failure — it throws at call time rather than at boot. The cheap check
is the grep:

```bash
grep -rE 'SlowBuffer[[:space:]]*\.' backend/node_modules
```

Two hits, and reading them is the whole audit. `buffer-equal-constant-time`
derefs at module top level, so it breaks. `iconv-lite/lib/extend-node.js:37`
derefs inside `extendNodeEncodings()`, which early-returns at `:19` on
`!supportsNodeEncodingsExtension` — `false` on any Node with `Buffer.from` —
and nothing in this repo calls it. Everything else names `SlowBuffer` in prose,
type declarations, browser bundles, or changelogs. So one patch covers the
whole backend.

Fix: run on the version CI uses. `tests.yml` pins **Node 22**.

```bash
PATH=/opt/homebrew/opt/node@22/bin:$PATH npx jest <suite>
```

Prefer that over `--moduleNameMapper` stubbing of `jsonwebtoken`: a stub works
for suites that only import it transitively and silently breaks any suite that
actually signs or verifies a token, which is most of the runtime-token service
suites.

Suites with no jwt in their graph are unaffected — `mongoose` and
`mongodb-memory-server` both load clean on 25+.

## CI

`.github/workflows/tests.yml` defines both tiers:

- `backend-tests` → everything in `__tests__` on an in-memory Mongo, with no Postgres. On a PR it leaves out the service folders, because `service-test` runs those files in the same run. The merge queue, main and the nightly run take them all, so the in-memory mode is still checked before a change lands. The nightly run collects coverage.
- `service-test` → Tier 1 with `mongo:7` and `postgres:16` service containers, on a PR, on main and nightly, but not in the merge queue.

`scripts/ci-split.test.mjs` fails if a test file is in neither set. After a merge, main skips the backend tests when the merge queue passed them on that same commit.

Jest turns TypeScript into JavaScript without checking types (`isolatedModules` in `jest.config.js`). The `backend-checks` job checks the backend sources once, with `npm run tsc:check`.

`Test & Coverage` is the one required check on `main`. It passes only when every job in the file passed or was left out on purpose.
