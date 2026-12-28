#!/usr/bin/env bash
# Does one DeepSWE task fit this machine? Pulls its image, grades the reference
# solution and an empty change the way upstream does, then runs two graders at
# once, as two agents running the tests would. No model and no keys.
#
#   bench/ci/fit.sh <task name>
#
# Prints one line, "FIT {json}". A step that breaks leaves its field null.
set -uo pipefail
TASK=${1:?task name}
REPO=https://github.com/datacurve-ai/deep-swe
COMMIT=0b9fabbb63b9104d678fe965e1632f2dd9eaa2ea
WORK=$(mktemp -d "${RUNNER_TEMP:-/tmp}/fit.XXXXXX")
ROOT_DIR=$(docker info --format '{{.DockerRootDir}}')
free_mb() { df -BM --output=avail "$ROOT_DIR" | tail -1 | tr -dc '0-9'; echo; }

START_FREE=$(free_mb)
(while sleep 3; do free_mb; done > "$WORK/free.log") &
SAMPLER=$!
trap 'kill $SAMPLER 2>/dev/null' EXIT

git init -q "$WORK/src" && cd "$WORK/src" || exit 1
git remote add origin "$REPO"
git sparse-checkout set --no-cone "/tasks/$TASK/"
git fetch -q --depth 1 --filter=blob:none origin "$COMMIT" && git checkout -q FETCH_HEAD || exit 1
T="$WORK/src/tasks/$TASK"
IMAGE=$(sed -n 's/^docker_image = "\(.*\)"/\1/p' "$T/task.toml")
BASE=$(sed -n 's/^base_commit_hash = "\(.*\)"/\1/p' "$T/task.toml")

t0=$SECONDS; docker pull -q "$IMAGE" || exit 1; PULL_S=$((SECONDS - t0))
AFTER_PULL=$(free_mb)
docker build -q -t fit-verifier "$T/tests" || exit 1

# What the image offers an agent, and how much history it still holds.
docker run --rm --network none -e BASE="$BASE" "$IMAGE" bash -c '
  cd /app; git config --global --add safe.directory /app
  echo "arch=$(uname -m) libc=$(ldd --version 2>&1 | head -1 | tr -s " " "_") user=$(id -un) node=$(node --version 2>/dev/null || echo none) git=$(git --version | cut -d" " -f3) python=$(python3 --version 2>&1 | cut -d" " -f2)"
  echo "commits=$(git rev-list --all --count) after_base=$(git rev-list --all --count ^$BASE) dirty=$(git status --porcelain | wc -l) app_mb=$(du -sm /app | cut -f1)"' | tee "$WORK/image.txt"

mkdir -p "$WORK/ref" "$WORK/none"
docker run --rm --network none -e BASE="$BASE" -v "$T/solution:/solution:ro" -v "$WORK/ref:/out" "$IMAGE" bash -c '
  bash /solution/solve.sh >/dev/null 2>&1
  cd /app; git config --global --add safe.directory /app
  git diff --binary "$BASE" HEAD > /out/model.patch'
: > "$WORK/none/model.patch"

grade() { # <name> <folder holding model.patch>: writes $WORK/<name>.json
  local out="$WORK/run-$1" t=$SECONDS reward peak
  mkdir -p "$out/artifacts" "$out/verifier"; cp "$2/model.patch" "$out/artifacts/"
  timeout 1800 docker run --rm --network none --cpus 2 --memory 8g \
    -v "$out/artifacts:/logs/artifacts" -v "$out/verifier:/logs/verifier" fit-verifier \
    bash -c '/tests/test.sh; cat /sys/fs/cgroup/memory.peak > /logs/verifier/peak; chmod -R a+rX /logs/verifier' > "$out/log.txt" 2>&1
  reward=$(jq -r '.reward' "$out/verifier/reward.json" 2>/dev/null || cat "$out/verifier/reward.txt" 2>/dev/null)
  peak=$(cat "$out/verifier/peak" 2>/dev/null)
  jq -n --arg r "$reward" --arg p "$peak" --argjson s $((SECONDS - t)) \
    '{reward: ($r | tonumber? // null), seconds: $s, peak_mb: ((($p | tonumber?) // null) | if . then (. / 1048576 | floor) else null end)}' > "$WORK/$1.json"
  [ -n "$reward" ] || tail -30 "$out/log.txt"
}
grade reference "$WORK/ref"
grade empty "$WORK/none"
grade pair_a "$WORK/ref" & A=$!
grade pair_b "$WORK/ref" & B=$!
wait $A $B

LOWEST=$(sort -n "$WORK/free.log" | head -1)
jq -cn --arg task "$TASK" --arg image "$(tr '\n' ' ' < "$WORK/image.txt")" \
  --argjson cores "$(nproc)" --argjson ram "$(free -m | awk '/^Mem/{print $2}')" \
  --argjson start "$START_FREE" --argjson pulled "$AFTER_PULL" --argjson lowest "${LOWEST:-null}" \
  --argjson pull_s "$PULL_S" --argjson total_s "$SECONDS" \
  --slurpfile r "$WORK/reference.json" --slurpfile e "$WORK/empty.json" \
  --slurpfile a "$WORK/pair_a.json" --slurpfile b "$WORK/pair_b.json" \
  '{task: $task, cores: $cores, ram_mb: $ram, free_mb_start: $start, image_mb: ($start - $pulled), free_mb_lowest: $lowest,
    pull_s: $pull_s, total_s: $total_s, reference: $r[0], empty: $e[0], pair: [$a[0], $b[0]], image: $image}' \
  | sed 's/^/FIT /' | tee -a "${GITHUB_STEP_SUMMARY:-/dev/null}"
