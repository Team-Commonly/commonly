#!/usr/bin/env bash
# Runs the service tests against real databases in several groups side by side.
#
#   scripts/run-service-tests.sh <groups> [extra jest arguments]
#
# The suites in one jest process share a Mongo and a Postgres database and clean
# up after each other, so they have to run one after the other (--runInBand).
# Two processes only get in each other's way through those databases. So every
# group is its own process with its own pair, <name>-1, <name>-2 and so on.
# Jest's --shard splits the files, which puts each file in exactly one group.
set -euo pipefail

groups="${1:?how many groups}"; shift
cd "$(dirname "$0")/../backend"
: "${MONGO_URI:?}" "${PG_HOST:?}" "${PG_PORT:?}" "${PG_USER:?}" "${PG_DATABASE:?}"
logs=$(mktemp -d)

pids=()
for group in $(seq "$groups"); do
  # Postgres needs the database to exist. Mongo makes it on the first write.
  PGPASSWORD="${PG_PASSWORD:-}" createdb -h "$PG_HOST" -p "$PG_PORT" -U "$PG_USER" "$PG_DATABASE-$group"
  PG_DATABASE="$PG_DATABASE-$group" MONGO_URI="$MONGO_URI-$group" INTEGRATION_TEST=true \
    npx jest --testPathPattern="__tests__/service" --forceExit --runInBand --shard="$group/$groups" "$@" \
    > "$logs/$group" 2>&1 &
  pids+=("$!")
done

failed=()
for group in $(seq "$groups"); do
  wait "${pids[group - 1]}" || failed+=("$group")
  echo "::group::Service tests, group $group of $groups"
  cat "$logs/$group"
  echo "::endgroup::"
done

for group in $(seq "$groups"); do
  echo "group $group of $groups:"
  grep -E '^(Test Suites|Tests|Time):' "$logs/$group" || echo "it ended without a summary"
done
# Outside the folded groups, so the reason is what a reader sees first.
for group in ${failed[@]+"${failed[@]}"}; do
  echo "::error::Service tests, group $group of $groups failed"
  grep -E '^FAIL |●' "$logs/$group" | sort -u | head -60 || true
done
[ "${#failed[@]}" -eq 0 ]
