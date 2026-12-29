#!/usr/bin/env bash
# MongoDB, Postgres, Redis and a stand-in model on a throwaway CI machine.
# The passwords are for these containers only.
set -euo pipefail
[ "${GITHUB_ACTIONS:-}" = true ] || { echo "Only for GitHub Actions." >&2; exit 1; }
here="$(cd "$(dirname "$0")" && pwd)"

docker run -d --name kt-mongo -p 127.0.0.1:27017:27017 mongo:7.0.48 --replSet rs0 --bind_ip_all >/dev/null
docker run -d --name kt-pg -p 127.0.0.1:5432:5432 \
  -e POSTGRES_USER=kill_test -e POSTGRES_PASSWORD=kill_test -e POSTGRES_DB=kill_test postgres:16.15-alpine3.24 >/dev/null
docker run -d --name kt-redis -p 127.0.0.1:6379:6379 redis:7.4.12-alpine3.22 >/dev/null
docker run -d --name kt-model -p 127.0.0.1:4000:4000 -e STUB_DELAY_MS=100 \
  -v "$here/../vm-two-workers/ci/llm-stub.py:/stub.py:ro" python:3.12-alpine python3 -I /stub.py >/dev/null

wait_for() { # <what> <command...>
  local what="$1"; shift
  for _ in $(seq 1 60); do if "$@" >/dev/null 2>&1; then echo "$what is up"; return; fi; sleep 1; done
  echo "$what didn't start" >&2; exit 1
}
wait_for MongoDB docker exec kt-mongo mongosh --quiet --eval 'db.runCommand({ ping: 1 }).ok'
docker exec kt-mongo mongosh --quiet --eval 'rs.initiate({ _id: "rs0", members: [{ _id: 0, host: "127.0.0.1:27017" }] }).ok' >/dev/null
wait_for "MongoDB's primary" docker exec kt-mongo mongosh --quiet --eval 'if (!db.hello().isWritablePrimary) quit(1)'
wait_for Postgres docker exec kt-pg psql -h 127.0.0.1 -U kill_test -c 'select 1'
wait_for Redis docker exec kt-redis redis-cli ping
