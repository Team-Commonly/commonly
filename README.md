# Workspace benchmark

Compares six ways to give each of several parallel workers its own writable copy of one repository, on standard
GitHub-hosted runners, as an ordinary user. This branch is not meant to merge.

| Arm | What it is |
|---|---|
| `worktree` | `git worktree add` |
| `clone` | full local `git clone` |
| `shared` | `git clone --shared` |
| `layerfs` | a pinned [LayerFS](https://github.com/Ephemeral-AI-Lab/layerfs) release, workspace mounted on the host |
| `layerfs-api` | the same release, changed through file calls with no mount |
| `overlayfs` | kernel overlayfs, mounted with `sudo`; a speed floor only |

The arms take turns inside each job, so noise on a machine hits all of them. Every arm installs packages from the same
npm cache. Measured with 1, 4 and 8 workspaces at once: time until a workspace is usable, extra disk for each, a
package install plus the CLI tests, clean-up time, and whether every file matches git byte for byte at the end. A
separate job tries to lose data: two workspaces changing one file, overlapping writes, and deleting a large
`node_modules` while other work goes on.

## Marks for LayerFS, fixed before the first run

1. No lost or wrong byte in any run.
2. A workspace is ready in under a quarter of the `git worktree` time and uses under a quarter of its disk.
3. Install plus tests take at most 1.25 times the `git worktree` time.
4. No root needed.
5. It beats `git clone --shared` on both ready time and disk: a better median, and its worst repeat beats the best
   repeat of the shared clone.

Runs named `shakedown` only check the harness. Their numbers are not used.

The release is checked against pinned SHA-256 sums from its release page. That shows the file has not changed since it
was pinned, not who built it. LayerFS's own Sandbox mode refuses to start without root, so it is not measured here.
