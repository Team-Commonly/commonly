#!/usr/bin/env bash
# Fed to bash inside the remote's container once and inside each agent's once,
# before the agent starts. Replaces the image's repository with one that holds
# a single commit, the task's base, so no agent can read the project's history.
#
#   remote <base commit> <folder for the bare repository>
#   agent  <remote url> <agent name, also its first branch> [<shared repository>]
#
# With a shared repository, the checkout becomes a worktree of it, so agents
# that see the same disk work the way two people on one machine do.
set -euo pipefail
cd "${BENCH_REPO:-/app}"
git config --global --add safe.directory '*'
export GIT_AUTHOR_NAME=start GIT_AUTHOR_EMAIL=start@bench.invalid GIT_COMMITTER_NAME=start GIT_COMMITTER_EMAIL=start@bench.invalid

case "$1" in
  remote)
    base=$2; bare=$3
    # A fixed date gives every arm the same first commit.
    export GIT_AUTHOR_DATE='2026-01-01T00:00:00Z' GIT_COMMITTER_DATE='2026-01-01T00:00:00Z'
    # Building the image may have edited files of the project. Agents start from
    # what the image holds, and the change is measured from there.
    export GIT_INDEX_FILE; GIT_INDEX_FILE=$(mktemp -u)
    git read-tree "$base"
    git add -u
    tree=$(git write-tree)
    unset GIT_INDEX_FILE
    start=$(git commit-tree "$tree" -m 'Start of the task')
    git init -q --bare "$bare"
    git -C "$bare" symbolic-ref HEAD refs/heads/main
    git -C "$bare" fetch -q "$PWD" "$start:refs/heads/main"
    git -C "$bare" config receive.denyDeletes true
    git -C "$bare" config receive.denyNonFastForwards true
    # The time of every push to main comes from this log.
    git -C "$bare" config core.logAllRefUpdates always
    # Only what the start commit reaches may exist here.
    [ "$(git -C "$bare" rev-list --all --count)" = 1 ]
    ;;
  agent)
    url=$2; name=$3; shared=${4:-}
    scratch=$(mktemp -d)
    # Files the image leaves lying around are not the agent's work. Keep them on
    # disk and out of git, along with what the image already ignored.
    { cat .git/info/exclude 2>/dev/null || true; git ls-files --others --exclude-standard | sed 's#^#/#'; } > "$scratch/exclude"
    rm -rf .git
    git config --global user.name "$name"
    git config --global user.email "$name@bench.invalid"
    if [ -z "$shared" ]; then
      git init -q
      git remote add origin "$url"
      git fetch -q origin main
    else
      if [ ! -d "$shared/.git" ]; then
        git init -q "$shared"
        git -C "$shared" remote add origin "$url"
        git -C "$shared" fetch -q origin main
      fi
      # Git makes a worktree only in an empty folder, and this one holds the
      # project already. So make it elsewhere and move its pointer here.
      git -C "$shared" worktree add -q --no-checkout --detach "$scratch/$name" origin/main
      mv "$scratch/$name/.git" .git
      echo "$PWD/.git" > "$shared/.git/worktrees/$name/gitdir"
    fi
    exclude=$(git rev-parse --git-path info/exclude)
    mkdir -p "$(dirname "$exclude")"; mv "$scratch/exclude" "$exclude"
    git symbolic-ref HEAD "refs/heads/$name"
    # Moves the branch and the index, and leaves every file on disk as it was.
    git reset -q origin/main
    [ "$(git rev-list --all --count)" = 1 ]
    ;;
  *) echo "start-repo.sh: unknown role $1" >&2; exit 2 ;;
esac
