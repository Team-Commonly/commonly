# Workspace benchmark

Compares two ways to give each of several parallel workers its own writable copy of one repository:
plain `git worktree` and a pinned [LayerFS](https://github.com/Ephemeral-AI-Lab/layerfs) release.
Both sides run in the same job, in alternating order, on a standard GitHub-hosted runner.
Raw timings are in the `raw-timings` artifact of each run. This branch is not meant to merge.
