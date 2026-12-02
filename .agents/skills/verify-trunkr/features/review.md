# trunkr review

Run inside a repository, `trunkr review` reviews `origin/main..HEAD` plus staged, unstaged and untracked work. It reviews from a snapshot in a private git directory, picks files by `origin/main`'s policy, prints the findings, and writes `report.json` and `summary.md`. It never writes to the repository and always exits 0 once the review starts.

## Sub-features

- `review.committed`: a commit beyond `origin/main` is reviewed.
- `review.uncommitted`: an unstaged edit is reviewed in its working-tree form.
- `review.untracked`: an untracked source file is reviewed as added.
- `review.secret`: an untracked `.env` never reaches the snapshot.
- `review.ignored`: a file ignored by `origin/main`'s `.gitignore` is left out.
- `review.readonly`: the repository's `.git` is byte-for-byte unchanged.
- `review.findings`: the engine's verified findings are printed and written to both files.

## How to get to it (user POV)

- `trunkr review [--saved-report <dir>] [--out <dir>]` from anywhere inside the repository (`bin/trunkr` on `PATH`).
- Without `--saved-report`, review uses the Codex engine from `TRUNKR_MODEL_URL`, `TRUNKR_MODEL` and `TRUNKR_MODEL_KEY`. Through `exec`, only the dummy key is set, so review stops at preflight with `trunkr: warning: review failed: engine preflight refused: TRUNKR_MODEL_URL and TRUNKR_MODEL are not set` and exits 0.

## Driving it with verify.ts exec

Preconditions: the baseline state in [README.md](README.md).

- **Review the seeded work.** `bun $V exec --run $RUN --cwd $RD/scratch/work -- trunkr review --saved-report $RD/saved --out $C/review > $C/review.txt 2>&1`. It exits 0, and `$C/review.txt` shows `MEDIUM app.ts:1 VERIFY-FINDING the limit goes negative` and `1 finding.`
- **Check the selection.** `jq -e '.selection == {selected:[{path:"app.ts",status:"M"},{path:"helper.ts",status:"A"}],leftOut:[]} and .coverage.status == "complete" and (.findings|length) == 1' $C/review/report.json` prints `true`. `.env` and `build/out.ts` are absent from both lists, because LocalTree never snapshots them.
- **Check the summary.** `grep -c VERIFY-FINDING $C/review/summary.md` prints `1`, and `summary.md` lists `app.ts` and `helper.ts` under "Selected (2)".
- **Proof.** `bun $V doctor --run $RUN` exits 0 afterwards. Its scratch `.git` digest check is the second view that review wrote nothing to the repository. It was seen failing: a clean clone with no change, `git -C $RD/scratch clone -q origin base` reviewed the same way with `--out $C/review-absent`, gave `{"selected":[],"leftOut":[]}`, and the `jq -e` above printed `false` and exited 1.

## Gotchas

- The saved report's finding is printed whatever the change is. Prove the change source through `.selection`, not through the finding.
- `--out` must not be the `--saved-report` directory; trunkr refuses that with exit 2.
- Without `--out`, trunkr leaves its output in a `trunkr-*` folder under `TMPDIR`, which is the run's `tmp/` here, and cleanup deletes it.
- Staged, uncommitted secrets are dropped silently: `leftOut` won't list them. That is LocalTree's design (spec, LocalTree step 3).
