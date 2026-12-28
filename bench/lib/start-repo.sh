#!/usr/bin/env bash
# Fed to bash inside the remote's container once and inside each agent's once,
# before the agent starts. Replaces the image's repository with one that holds
# a single commit, the task's base, so no agent can read the project's history.
#
#   remote <base commit> <folder for the bare repository>
#   agent  <remote url> <agent name, also its first branch>
set -euo pipefail
cd /app
git config --global --add safe.directory '*'
export GIT_AUTHOR_NAME=start GIT_AUTHOR_EMAIL=start@bench.invalid GIT_COMMITTER_NAME=start GIT_COMMITTER_EMAIL=start@bench.invalid

case "$1" in
  remote)
    base=$2; bare=$3
    # A fixed date gives every arm the same first commit.
    export GIT_AUTHOR_DATE='2026-01-01T00:00:00Z' GIT_COMMITTER_DATE='2026-01-01T00:00:00Z'
    start=$(git commit-tree "$base^{tree}" -m 'Start of the task')
    git init -q --bare "$bare"
    git -C "$bare" symbolic-ref HEAD refs/heads/main
    git -C "$bare" fetch -q /app "$start:refs/heads/main"
    git -C "$bare" config receive.denyDeletes true
    git -C "$bare" config receive.denyNonFastForwards true
    # The time of every push to main comes from this log.
    git -C "$bare" config core.logAllRefUpdates always
    # Only what the start commit reaches may exist here.
    [ "$(git -C "$bare" rev-list --all --count)" = 1 ]
    ;;
  agent)
    url=$2; name=$3
    # Files the image leaves lying around are not the agent's work. Keep them on
    # disk and out of git, along with what the image already ignored.
    { cat .git/info/exclude 2>/dev/null || true; git ls-files --others --exclude-standard | sed 's#^#/#'; } > /tmp/exclude
    rm -rf .git
    git init -q
    git config --global user.name "$name"
    git config --global user.email "$name@bench.invalid"
    git remote add origin "$url"
    mkdir -p .git/info; mv /tmp/exclude .git/info/exclude
    git fetch -q origin main
    git symbolic-ref HEAD "refs/heads/$name"
    # Moves the branch and the index, and leaves every file on disk as it was.
    git reset -q origin/main
    [ "$(git rev-list --all --count)" = 1 ]
    ;;
  *) echo "start-repo.sh: unknown role $1" >&2; exit 2 ;;
esac
