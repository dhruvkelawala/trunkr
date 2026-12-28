# Measurements

## LocalTree private-repo fetch on a large private repo

LocalTree's step 1 copies `HEAD` and `origin/main` from the user's repo into a fresh bare repository with a local `git fetch --no-tags`. A local fetch copies objects rather than hard-linking packs, so its cost grows with the reachable history.

Measured on 2026-12-02 on omatron (Intel Core i7-13620H, 16 threads, git 2.56.0, Bun 1.4.5), with the run directory on `/tmp` (tmpfs), as `trunkr review` used it then. Since #27 the run directory is in `~/.cache/trunkr/runs`, on disk, so these timings may be a little low. The repo had 269 commits on `HEAD`, 961 tracked files and an 826 MiB pack; HEAD equalled `origin/main`.

| Step | Run 1 | Run 2 | Run 3 |
| --- | --- | --- | --- |
| `git fetch` alone | 1.75 s | 1.79 s | 1.77 s |
| `localTree().resolve()` (fetch, snapshot, commit) | 2.12 s | 2.28 s | 2.24 s |

The private directory took 251 MiB, and was removed after each run.

## Replay base-branch fetch on a large private repo

Measured on 2026-12-04 on omatron with Git 2.56.0 and Bun 1.4.5. The sample was the 49th of 98 merged PRs to `main`, ordered by creation time with the newest first. Replay used the PR's recorded head and set `--at` to one second before merge.

The same replay source that the CLI calls fetched the head into a fresh bare store on disk. Immediately before it fetched the full base branch, the measurement copied that head-only store. It then fetched just the historical base SHA that replay inferred into the copy. Both timed commands used `git fetch -q --no-tags` through the same read-only GitHub guard.

| Fetch after the head | Wall time | New Git objects | Compressed object bytes added on disk |
| --- | ---: | ---: | ---: |
| Full base branch | 7.10 s | 2,044 | 188,432,063 |
| Historical base SHA | 0.37 s | 7 | 6,548 |

The full fetch brought in 64 commits beyond the head's history. The frozen replay store needed one of them. The other 63 were outside the historical base's history. This count follows Git ancestry, so it includes any older commits merged after the cutoff.

The two fetches differed by 6.73 s, or 94.8% of the full fetch time, on this one sample. The historical fetch started with the base SHA already known. An end-to-end comparison also needs to time finding that SHA.

### Replay after #29

Measured again on omatron with the same sample and tools. Both versions ran the replay source through the read-only GitHub guard. The revised replay started with a copy of the original replay's head-only store, which held 3,381 objects and 77,202,398 compressed object bytes. Both replays selected the same base SHA.

| Base resolution after the head fetch | Base lookup | Git fetch | Combined | Git objects added | Compressed object bytes added |
| --- | ---: | ---: | ---: | ---: | ---: |
| Fetch full branch, then walk Git first parents locally | 0.006 s | 7.941 s | 7.947 s | 2,044 | 188,432,124 |
| Walk first-parent metadata through GitHub GraphQL, then fetch by SHA | 0.607 s | 0.402 s | 1.009 s | 7 | 6,548 |

Base resolution took 6.94 s less (87.3%) on this sample. The combined times exclude PR reads, the head fetch, and preparation of the review's Git store. The revised lookup used one GraphQL request.

A separate check kept the same pinned head and set the cutoff to one second before the oldest of the 98 PRs was merged. The first-parent lookup took 1.45 s across three GraphQL requests.
