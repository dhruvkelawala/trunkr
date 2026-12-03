# Measurements

## LocalTree private-repo fetch on lore

LocalTree's step 1 copies `HEAD` and `origin/main` from the user's repo into a fresh bare repository with a local `git fetch --no-tags`. A local fetch copies objects rather than hard-linking packs, so its cost grows with the reachable history.

Measured on 2026-12-02 on omatron (Intel Core i7-13620H, 16 threads, git 2.56.0, Bun 1.4.5), with the run directory on `/tmp` (tmpfs), as `trunkr review` used it then. Since #27 the run directory is in `~/.cache/trunkr/runs`, on disk, so these timings may be a little low. lore had 269 commits on `HEAD`, 961 tracked files and an 826 MiB pack; HEAD equalled `origin/main`.

| Step | Run 1 | Run 2 | Run 3 |
| --- | --- | --- | --- |
| `git fetch` alone | 1.75 s | 1.79 s | 1.77 s |
| `localTree().resolve()` (fetch, snapshot, commit) | 2.12 s | 2.28 s | 2.24 s |

The private directory took 251 MiB, and was removed after each run.
