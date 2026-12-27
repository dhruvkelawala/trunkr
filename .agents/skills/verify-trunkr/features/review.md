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
- `review.tiers`: earlier reports default to `fix`. Local output prints open high and critical fixes, then `N to act on.` (`fix_count`), then `To consider:` with medium and low fixes and notes. `summary.md` gives `- Findings: N to act on, M to consider` and groups the rest under `## To consider`.
- `review.score`: the worst open fix sets the 0–5 confidence score, capped at 3 when coverage is incomplete. The terminal and summary show the open note count beside the score.
- `review.pi`: review runs the Pi engine by default, and the Codex engine with `TRUNKR_ENGINE=codex`; a Pi preflight failure is reported in Pi's own words.
- `review.state`: `summary.md` carries the same findings state and stable keys as `report.json` in a hidden `<!-- trunkr:state … -->` comment. `--previous` loads that state from a chosen report directory.
- `review.answers`: `trunkr answer` records a filed issue or a reason to ignore a note. A later review carries forward both answers and skips the notes.
- `review.frequency`: the opt-in verify method can assign rare low and medium findings to the note tier. High, critical, security, data and concurrency findings stay fixes.

## How to get to it (user POV)

- `trunkr review [--previous <dir>] [--saved-report <dir>] [--out <dir>]` from anywhere inside the repository (`bin/trunkr` on `PATH`).
- Without `--saved-report`, review uses the Pi engine (or Codex, with `TRUNKR_ENGINE=codex`) from `TRUNKR_MODEL_URL`, `TRUNKR_MODEL` and `TRUNKR_MODEL_KEY`. Through `exec`, only the dummy key is set, so review stops at preflight with `trunkr: warning: review failed: engine preflight refused: TRUNKR_MODEL_URL and TRUNKR_MODEL are not set` and exits 0.

## Driving it with verify.ts exec

Preconditions: the baseline state in [README.md](README.md).

- **Review the seeded work.** `bun $V exec --run $RUN --cwd $RD/scratch/work -- trunkr review --saved-report $RD/saved --out $C/review > $C/review.txt 2>&1`. It exits 0, and `$C/review.txt` shows `0 to act on.`, then `To consider:` and `MEDIUM app.ts:1 VERIFY-FINDING the limit goes negative`, because a medium fix is not counted in `fix_count`.
- **Check the selection.** `jq -e '.selection == {selected:[{path:"app.ts",status:"M"},{path:"helper.ts",status:"A"}],leftOut:[]} and .coverage.status == "complete" and (.findings|length) == 1' $C/review/report.json` prints `true`. `.env` and `build/out.ts` are absent from both lists, because LocalTree never snapshots them.
- **Check the summary.** `grep -c '^## medium: VERIFY-FINDING' $C/review/summary.md` prints `1`, `grep -Fxc -e '- Findings: 0 to act on, 1 to consider (0 dropped by verify)' -e '## To consider' $C/review/summary.md` prints `2`, and `summary.md` lists `app.ts` and `helper.ts` under "Selected (2)".
- **Check the score.** `grep -Fxc '**Confidence 3/5** · 0 open notes · 1 medium finding open. Tests not run.' $C/review/summary.md` prints `1`.
- **Check the state.** `jq -e '.score == {score:3,reason:"1 medium finding open",scope:"Tests not run."} and .state.head == .head and .state.findings == [.findings[0] + {status:"open"}] and (.findings[0].key|test("^[0-9a-f]{12}$"))' $C/review/report.json` prints `true`, and `sed -n 's/^<!-- trunkr:state \(.*\) -->$/\1/p' $C/review/summary.md | jq -e --slurpfile r $C/review/report.json '. == $r[0].state'` prints `true`.
- **Proof.** `bun $V doctor --run $RUN` exits 0 afterwards. Its scratch `.git` digest check is the second view that review wrote nothing to the repository. It was seen failing: a clean clone with no change, `git -C $RD/scratch clone -q origin base` reviewed the same way with `--out $C/review-absent`, gave `{"selected":[],"leftOut":[]}`, and the `jq -e` above printed `false` and exited 1. The score and state checks were seen failing on the parent of the commit that added them (4b23ca4): the score `grep` printed `0`, the state `jq -e` printed `false`, and the hidden-state comparison exited 4 because `summary.md` had no state.

### Finding tiers

Make a second saved report with a high note before the original medium finding, which has no tier.

```sh
mkdir "$RD/saved-tiers"
jq '.findings = [(.findings[0] + {tier:"note", severity:"high", title:"VERIFY-NOTE the limit can wrap"}), .findings[0]]' \
  "$RD/saved/report.json" > "$RD/saved-tiers/report.json"
jq '.verdicts += [(.verdicts[0] + {index:1})]' "$RD/saved/verdicts.json" > "$RD/saved-tiers/verdicts.json"
bun "$V" exec --run "$RUN" --cwd "$RD/scratch/work" -- trunkr review \
  --saved-report "$RD/saved-tiers" --out "$C/review-tiers" > "$C/review-tiers.txt" 2>&1
```

The `sed` command should print `MEDIUM app.ts:1 VERIFY-FINDING the limit goes negative` followed by `NOTE HIGH app.ts:1 VERIFY-NOTE the limit can wrap`. Each `grep` prints `1`. Both `jq` commands print `true`.

```sh
sed -n '/^MEDIUM .* VERIFY-FINDING/p; /^NOTE HIGH .* VERIFY-NOTE/p' "$C/review-tiers.txt"
grep -Fxc 'Confidence 3/5 · 1 open note.' "$C/review-tiers.txt"
grep -Fxc '**Confidence 3/5** · 1 open note · 1 medium finding open. Tests not run.' "$C/review-tiers/summary.md"
grep -Fxc '## Note · high: VERIFY-NOTE the limit can wrap' "$C/review-tiers/summary.md"
jq -e '[.findings[].tier] == ["fix", "note"] and [.state.findings[].tier] == ["fix", "note"] and .score.score == 3' "$C/review-tiers/report.json"
sed -n 's/^<!-- trunkr:state \(.*\) -->$/\1/p' "$C/review-tiers/summary.md" |
  jq -e --slurpfile r "$C/review-tiers/report.json" '. == $r[0].state'
```

The summary shows the full note after the fix. On `2e52433`, the tier check printed `false` and the note came first without a `NOTE` label.

### Answer notes and review again

Seed a report with two notes and review it. Both notes appear, and the terminal prints `0 to act on.`

```sh
mkdir "$RD/saved-notes" "$RD/saved-next"
jq '.findings = [(.findings[0] + {tier:"note", title:"VERIFY-IGNORED unusual limit"}),
  (.findings[0] + {tier:"note", title:"VERIFY-FILED stale limit", start_line:40, end_line:40})]' \
  "$RD/saved/report.json" > "$RD/saved-notes/report.json"
jq '.verdicts += [(.verdicts[0] + {index:1})]' "$RD/saved/verdicts.json" > "$RD/saved-notes/verdicts.json"
bun "$V" exec --run "$RUN" --cwd "$RD/scratch/work" -- trunkr review \
  --saved-report "$RD/saved-notes" --out "$C/review-notes" > "$C/review-notes.txt" 2>&1
```

Record both answers. Each command exits 0 and prints `Recorded answer for` followed by the note key.

```sh
ignore_key=$(jq -r '.findings[0].key' "$C/review-notes/report.json")
file_key=$(jq -r '.findings[1].key' "$C/review-notes/report.json")
bun "$V" exec --run "$RUN" --cwd "$RD" -- trunkr answer "$C/review-notes" "$ignore_key" \
  ignored 'The counter is bounded' > "$C/answer-ignored.txt" 2>&1
bun "$V" exec --run "$RUN" --cwd "$RD" -- trunkr answer "$C/review-notes" "$file_key" \
  filed https://github.com/example/counter/issues/8 > "$C/answer-filed.txt" 2>&1
```

Start a review without a saved report or a configured model. Preflight refuses, but the result carries the answers. The `jq` check prints `true`.

```sh
bun "$V" exec --run "$RUN" --cwd "$RD/scratch/work" -- trunkr review \
  --previous "$C/review-notes" --out "$C/review-refused" > "$C/review-refused.txt" 2>&1
jq -e '.status == "failed" and .fix_count == null and ([.state.findings[].answer] | length == 2)' \
  "$C/review-refused/report.json"
```

Resume from that result in a changed copy of the scratch repo. The moved note still matches by key. Without a same-problem verdict, only the reworded note stays open. The `jq` check prints `true`.

```sh
cp -a "$RD/scratch/work" "$RD/scratch/next"
printf '\n// second review\n' >> "$RD/scratch/next/app.ts"
jq '.findings[0] += {start_line:80,end_line:80} |
    .findings[1] += {title:"VERIFY-FILED limit value is no longer current",start_line:42,end_line:42}' \
  "$RD/saved-notes/report.json" > "$RD/saved-next/report.json"
cp "$RD/saved-notes/verdicts.json" "$RD/saved-next/verdicts.json"
bun "$V" exec --run "$RUN" --cwd "$RD/scratch/next" -- trunkr review \
  --previous "$C/review-refused" --saved-report "$RD/saved-next" --out "$C/review-no-verdict" > "$C/review-no-verdict.txt" 2>&1
jq -e '[.findings[].title] == ["VERIFY-FILED limit value is no longer current"]' "$C/review-no-verdict/report.json"
```

Use the original saved report's single positive verdict to confirm that the reworded note describes the same problem. Repeat the review from the same previous state. The terminal prints `0 to act on.` and `Confidence 5/5 · 0 open notes.` The report keeps both answers and lists zero open findings.

```sh
cp "$RD/saved/verdicts.json" "$RD/saved-next/same.json"
bun "$V" exec --run "$RUN" --cwd "$RD/scratch/next" -- trunkr review \
  --previous "$C/review-refused" --saved-report "$RD/saved-next" --out "$C/review-after-answers" > "$C/review-after-answers.txt" 2>&1
jq -e --slurpfile first "$C/review-notes/report.json" \
  '.head != $first[0].head and .status == "complete" and .fix_count == 0 and .findings == [] and
    [.state.findings[].answer] == ["ignored: The counter is bounded", "filed https://github.com/example/counter/issues/8"]' \
  "$C/review-after-answers/report.json"
```

The `jq` command prints `true`. Check doctor after the review to confirm the original scratch repository kept the same `.git` digest. On `1a0b8d9`, the `answer` command printed usage and exited 2.

### Frequency and the fix tier

Seed six rare findings and verdicts. Run the same snapshot with and without the calibration switch.

```sh
mkdir "$RD/saved-frequency"
jq '.findings[0] as $f | .findings = ((["correctness", "security", "data", "concurrency"] |
  map(. as $category | $f + {category:$category, frequency:"rare", title:("VERIFY-RARE " + $category)})) +
  (["high", "critical"] | map(. as $severity | $f + {severity:$severity, frequency:"rare", title:("VERIFY-RARE " + $severity + " correctness")})))' \
  "$RD/saved/report.json" > "$RD/saved-frequency/report.json"
jq '.verdicts[0] as $v | .verdicts = ([0,1,2,3,4,5] | map(. as $index | $v + {index:$index, frequency:"rare"}))' \
  "$RD/saved/verdicts.json" > "$RD/saved-frequency/verdicts.json"
bun "$V" exec --run "$RUN" --cwd "$RD/scratch/work" -- trunkr review \
  --saved-report "$RD/saved-frequency" --out "$C/review-frequency-default" > "$C/review-frequency-default.txt" 2>&1
bun "$V" exec --run "$RUN" --cwd "$RD/scratch/work" -- env TRUNKR_TRY_FINDING_TIERS=1 trunkr review \
  --saved-report "$RD/saved-frequency" --out "$C/review-frequency" > "$C/review-frequency.txt" 2>&1
```

The default has six fix-tier findings and the calibration run five, but both count only the high and critical ones: each prints `2 to act on.`, and the calibration run lists `NOTE MEDIUM app.ts:1 VERIFY-RARE correctness` last under `To consider:`. Both `jq` commands print `true`.

```sh
jq -e '.fix_count == 2 and ([.findings[].tier] | all(. == "fix"))' "$C/review-frequency-default/report.json"
jq -e '.fix_count == 2 and ([.findings[] | [.severity, .category, .frequency, .tier]] ==
  [["critical","correctness","rare","fix"],["high","correctness","rare","fix"],
   ["medium","security","rare","fix"],["medium","data","rare","fix"],
   ["medium","concurrency","rare","fix"],["medium","correctness","rare","note"]])' \
  "$C/review-frequency/report.json"
```

On `f687d78`, the calibration drive reported six fixes and the five-fix check printed `false`.

### Engine choice

- `exec` passes no engine settings, so name them through `env`, with Pi as `ci/install-pi.sh` installs it and an endpoint nothing listens on: `PI=$HOME/.cache/trunkr/tools/pi/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js; bun $V exec --run $RUN --cwd $RD/scratch/work -- env TRUNKR_PI=$PI TRUNKR_MODEL_URL=http://127.0.0.1:9/v1 TRUNKR_MODEL=gpt-6.2-sol trunkr review --out $C/review-pi > $C/review-pi.txt 2>&1`. It exits 0 and prints `trunkr: warning: review failed: engine preflight refused: gpt-6.2-sol: pi failed in the preflight pass: Connection error.: bad port`. `jq -e '.engine == "pi" and .status == "failed" and (.reason | test("engine preflight refused: gpt-6.2-sol: pi failed in the preflight pass: "))' $C/review-pi/report.json` prints `true`. The same drive with `TRUNKR_ENGINE=codex TRUNKR_CODEX=$HOME/.cache/trunkr/tools/codex/bin/codex` added after `env` and `--out $C/review-codex > $C/review-codex.txt` runs Codex, which gets as far as the endpoint: it prints `trunkr: warning: review failed: engine preflight refused: could not reach http://127.0.0.1:9/v1/responses: ECONNREFUSED: …`, and `jq -e '.engine == "codex" and .status == "failed" and (.reason | test("could not reach http://127.0.0.1:9/v1/responses"))' $C/review-codex/report.json` prints `true`. **Proof.** It was seen failing (53477bb, before Pi became the default): the first drive ran Codex, and its `jq -e` printed `false` and exited 1. A review that reaches a real model is EVIDENCE.md's live run.

## Gotchas

- The finding's title appears twice in `summary.md`: in its heading and in the hidden state. Count the heading, not the title.
- The saved report's finding is printed whatever the change is. Prove the change source through `.selection`, not through the finding.
- `--out` must not be the `--saved-report` directory; trunkr refuses that with exit 2.
- Without `--out`, trunkr leaves its output in a `trunkr-*` folder under `~/.cache/trunkr/reports`, which is the run's `home/.cache/trunkr/reports` here, and cleanup deletes it.
- Staged, uncommitted secrets are dropped silently: `leftOut` won't list them. That is LocalTree's design (spec, LocalTree step 3).
