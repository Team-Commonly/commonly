# Benchmark for teams of coding agents

**Parked on 2026-12-28. No run with a real model has ever been made.** There is
no result here, and nothing in this folder says that any way of working is
better than another.

The question it was built for: when two people's agents share one coding task,
does a shared work layer beat plain git? It compares five ways to work, on the
same tasks and with the same tools: one agent, two agents with a git script, two
agents that take turns, Concord's open version, and Commonly.

## What works
Proven in GitHub's CI without a model:
- the kit with everything a run needs;
- a scripted run from start to grade for one agent, the git script and the turns;
- the check of the five practice tasks, three gradings each. One of them also
  passed the stricter check with ten gradings.

Covered by the tests in `test/`, and not yet run in CI against real containers:
- the relay that counts tokens and dollars and stops a run at its cap;
- the public list of started runs, up to the refusal of a run;
- the sealing of results, and the report on what each agent was waiting for;
- the measurement of each task's peak memory.

## What is missing before a paid run
1. **Lost runs.** `lib/lost.mjs` is not safe to use. An outside review found
   that it repeats some runs for free that have to count. The rule to build: once
   the first prompt is sent, a run counts, and whatever goes wrong is a failed run
   at the full time, unless the logs prove a crashed machine, a fault of the model
   service, a rate limit or an account limit. "Did not start" needs proof too: a
   reason from a fixed list, and no prompt and no model call in the logs. An arm's
   own server that doesn't start is a failed run.
2. **The total cap.** `lib/budget.mjs` is written and has no tests of its own.
   `bench-batch.yml` still passes the older cap, so a live batch can't start.
3. **The table of runs.** `lib/rows.mjs` lacks the columns `no_result` and
   `two_of_three`, and nothing writes `not_started.csv`.
4. **Memory and processor limits** for the arms' own servers, so that all
   containers fit on one machine. Agents have 5 GB and 2 cores each.
5. **The practice batch:** the 25 runs that cover every arm go first and the 6
   repeats last. `lib/plan.mjs` still mixes them.
6. **CI proof** for Commonly, Concord, the one-machine setting, the real tools
   with a stand-in for the models, and the rule for Go tests with the same name.
7. **The counted tasks.** None has been checked yet.

## Five open problems in the rule for lost runs

The outside review found these in the first version. They stay open, so no run
may be repeated or left out on that rule's word.

1. A run whose machine crashed is repeated for free without proof that the
   machine had memory and disk left. A run that used up its own machine has to
   count.
2. A run that hits its dollar cap and then gets a service error has to count as
   capped: 180 minutes, and failed.
3. An error in the runner itself after the first prompt has to be a counted
   failure.
4. A job that vanishes has to be matched against the list of started runs, and
   the export has to stop when one is missing.
5. An error that Codex reports inside a stream has to be judged by the same
   fixed list as one from Anthropic.

## How to start again
1. `node --test bench/test/*.test.mjs` needs Node 22 and nothing else.
2. Push to `bench-runner`. `bench.yml` and `bench-tasks.yml` run without a model.
3. For the counted tasks, allow the branch in the `benchmark` environment, pack
   the task files with `node bench/cli.mjs pack`, store the result as the secret
   `BENCH_TASKS`, and push a list of task numbers as `bench/counted.json`.
4. Check the tool versions, models and prices again. They are from 2026-12-28.
5. Finish the list above, and have the lost-run rules reviewed again, before
   any key goes into the environment.

CI logs are public. Jobs print a task's number and whether it passed. What they
find leaves sealed, and `node bench/cli.mjs open` needs the private key.

Never run `concord setup` on your own computer: it edits the settings of your
own Codex and Claude Code. Here it only runs in a container.

Code that comes from others is listed in [NOTICE.md](./NOTICE.md).
