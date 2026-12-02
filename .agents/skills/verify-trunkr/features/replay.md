# trunkr replay

`trunkr replay <owner/repo> <pr>` reviews a past pull request as it was at a given time. It reads the PR, its edit history and its commits from GitHub, and gives the review only the base and head histories and the text as it read then. It records where each input came from (exact, inferred or unavailable), posts nothing, and writes `report.json` and `summary.md`.

## Sub-features

- `replay.head`: `--head <sha>` is used exactly, with provenance `exact` / `--head`.
- `replay.base`: the base is inferred from the base branch's history at the replay time, and says how.
- `replay.text`: the title and description as they read at that time, with provenance.
- `replay.readonly`: every GitHub request is a read; nothing is posted.
- `replay.selection`: the PR's changed files go through the selector at the inferred base.

## How to get to it (user POV)

- `trunkr replay <owner/repo> <pr> [--head <sha> [--at <time>]] [--base <sha>] [--saved-report <dir>] [--out <dir>]`, from any directory.
- It reads GitHub with `GITHUB_TOKEN`, `GH_TOKEN` or the gh login. Here, the guard proxy supplies the gh login's token.

## Driving it with verify.ts exec

Preconditions: the baseline state in [README.md](README.md), network access to github.com, and `gh auth status --hostname github.com` exiting 0 before launch. The target is the public PR `dhruvkelawala/dhun#1` pinned at head `f80ba3f5d34a2e633019ba6b8fe6bca50172d3da`. Use only public PRs here.

- **Mark the request log.** `n=$(cat $C/requests.log 2>/dev/null | wc -l)`. The log is in `$C`, and it doesn't exist until the first request, so `n` is 0 on a fresh run.
- **Replay the PR.** `bun $V exec --run $RUN --cwd $RD -- trunkr replay dhruvkelawala/dhun 1 --head f80ba3f5d34a2e633019ba6b8fe6bca50172d3da --saved-report $RD/saved --out $C/replay > $C/replay.txt 2>&1`. It exits 0, and `$C/replay.txt` has `Report:` and `Summary:` lines and no warning: `grep -c 'warning:' $C/replay.txt` prints `0`.
- **Check provenance and selection.** `jq -e '.snapshot.head == {value:"f80ba3f5d34a2e633019ba6b8fe6bca50172d3da",provenance:"exact",how:"--head"} and (.snapshot.base.value|test("^[0-9a-f]{40}$")) and .snapshot.title.provenance == "exact" and (.selection.selected|length) > 0' $C/replay/report.json` prints `true`. `.snapshot.base.how` reads `branch-at-time: ...`. `$C/replay/summary.md` ends with a `## Snapshot` section whose `Head:` line reads `(exact: --head)`, and its "Selected" list is not empty. `tests/spotify_client.rs` is left out as a default excluded path, which is the ported OCR table's behaviour.
- **Check that it only read.** `tail -n +$((n+1)) $C/requests.log > $C/replay-requests.log && grep -c " ALLOW " $C/replay-requests.log && ! grep " REFUSE " $C/replay-requests.log` prints a count above 0 and no `REFUSE` line. The proxy logs one `GET /api/v3/repos/.../pulls/1`, two `POST /api/graphql` queries, then the git `info/refs` and `git-upload-pack` pairs.
- **Proof.** The `jq -e` was seen failing: the same replay without `--head`, with `--out $C/replay-absent`, records head provenance `how: "the PR's current head"`, and the assertion printed `false` and exited 1. The read-only check is backed by the proxy refusing writes, which was seen with three refused requests (see [README.md](README.md#what-counts-as-a-pass)).

## Gotchas

- The saved report's finding names `app.ts`, which is not in dhun, and its coverage line ("2 of 2 selected files") is the saved report's own, not the selector's "Selected (26)". Both come from the stand-in engine. Prove replay through `.snapshot` and `.selection`.
- GraphQL needs a token. With no gh login and no `GITHUB_TOKEN` when you launch, the proxy forwards without one. GitHub answers `POST /graphql` with 403, and replay exits 0 with `trunkr: warning: review failed: GitHub POST /graphql failed (403)`. Check `$C/replay.txt` for `warning:` before you judge a replay.
- An exhausted rate limit shows up the same way: a warning naming the 403, and exit 0. Retry after the reset.
- Replaying a private repo would put private PR text in the captures. The hazards forbid it.
