# Evidence

This is how to prove a change works in trunkr. trunkr is trunk-based with no PRs, so proof goes in the comment that closes the ticket's issue, and in the lead's report to Dhruv. Each claim there needs a capture made the way this document says. A passing test is not evidence.

Launching and driving belong to the verify skill, [`.agents/skills/verify-trunkr/SKILL.md`](.agents/skills/verify-trunkr/SKILL.md). Its feature map is [`features/README.md`](.agents/skills/verify-trunkr/features/README.md). This document owns what to capture, the privacy checks and where proof is published.

## Surfaces

| Surface | Path | Launch | Drive (tier) | Capture |
| --- | --- | --- | --- | --- |
| `trunkr review` (CLI) | `bin/trunkr`, `src/` | `bun $V launch --run $RUN` (a scratch repo and a saved report) | harness: `verify.ts exec` plus `jq -e` assertions, from [review.md](.agents/skills/verify-trunkr/features/review.md) | terminal transcript, `report.json`, `summary.md` |
| `trunkr replay` (CLI) | `bin/trunkr`, `src/replay.ts`, `src/forge.ts` | the same launch, whose guard proxy is replay's only road to GitHub | harness: `verify.ts exec` plus `jq -e` assertions, from [replay.md](.agents/skills/verify-trunkr/features/replay.md) | the above, plus the guard's request-log slice |
| `trunkr review` with the Pi engine | `src/pi-engine.ts`, `src/pi-launch.ts`, `src/pi/` | the same launch with Pi from `ci/install-pi.sh` | `review.pi` in [review.md](.agents/skills/verify-trunkr/features/review.md) and the platform's sandbox tests | terminal transcript, `report.json`, sandbox results |
| GitHub Actions workflows (M2) | `.github/workflows/` | not built yet | | |

`V=.agents/skills/verify-trunkr/scripts/verify.ts`. The harness commands run from the checkout root on omatron. Run Seatbelt proof on the Mac Mini.

## Launch

Follow the verify skill's Launch and Doctor sections. A run never touches your real repos, holds no GitHub token, and uses a dummy model key, so the model is stood in for by `--saved-report`, the engine seam trunkr ships. Say so in the proof.

## Capture recipes

### trunkr review and trunkr replay

Each drive in the feature files already writes its captures to `$C=$HOME/.cache/trunkr/verify/captures/$RUN/`:

- `review.txt` or `replay.txt`: what the command printed, with exit 0.
- `review/report.json` and `review/summary.md`, or `replay/...`: the outcome, the selection and the provenance.
- `review-tiers.txt` and `review-tiers/` show fix and note order, matching tiers in the report and hidden state, and the score and open note count.
- `answer-filed.txt`, `answer-ignored.txt`, `review-refused/` and `review-after-answers/` show both answers carried through a preflight refusal into the next review. `review-after-answers.txt` shows the `to act on` count.
- `review-frequency.txt` and `review-frequency/` show the rare medium correctness note and the five fixes protected by severity or category. `review-frequency-default/` shows the same saved findings before opting in.
- `replay-requests.log`: one line per GitHub request the replay made, all `ALLOW`, with no `REFUSE`.

Add a transcript of the assertions. Run the feature's `jq -e` and `grep` lines, then `bun $V doctor --run $RUN`, and keep their output with the commands as `$C/assertions.txt`. Before keeping or publishing anything:

```sh
bun $V scan --run $RUN
```

It fails when a capture holds the dummy key, your `TRUNKR_MODEL_KEY`, your gh token, any GitHub token, a `.trunkr-gate` path or the scratch repo's `.env` secret. Open each `summary.md` and check that it shows what the claim says.

### The Pi engine's command sandbox

Use the scripted Pi tests for bubblewrap and Seatbelt. The [macOS recipe](.agents/skills/verify-trunkr/SKILL.md#pi-sandbox-tests-on-macos) runs the same scenarios on the Mini. Report the commit, operating system, pass and fail counts, and whether the tests denied network and filesystem writes, protected the key and denied paths, and allowed git reads. Put those results in the issue's closing comment. No live-model attack run is required.

### The Pi engine against a real model

The skill's runs hold only the dummy key, so they prove the Pi engine is chosen and fails soft, not that it reviews. A live run does that, outside the skill, on omatron: run `trunkr review` in a scratch repo against the local CLIProxyAPI, through a loopback proxy that logs request and response bodies, never headers, under `~/.cache/trunkr/`. Read the key into a variable from its file; never print it. Before keeping anything, count the key's occurrences in every file of the run with `grep -cF "$KEY"` and keep only the count, which must be 0. Report the outcome, the findings' titles, the token usage per pass and the tools each model called; the body log itself stays on omatron.

## Privacy

- **Never capture** data from `~/.trunkr-gate/`, PR text from visaroy, lore or any other private repo, or any key or token. Replay only public PRs in captures. The skill pins `dhruvkelawala/dhun#1`.
- **Gate results** (the go/no-go and selector gates) are published as counts, statuses and booleans only.

## Publish

Captures go on the `evidence` orphan branch of this repo, under `<issue>/<UTC time>/`:

```sh
~/.claude-cliproxyapi/skills/evidence/scripts/publish-evidence.sh --repo dhruvkelawala/trunkr --label <issue> $C/review.txt $C/review/summary.md $C/assertions.txt
```

It prints one `https://github.com/dhruvkelawala/trunkr/blob/evidence/...?raw=true` link per file. The pre-push gate skips pushes that only touch `evidence`. The repo is private, so the links work only for people with access. Put them in the issue's closing comment beside the commit SHAs they came from.

## Exemptions

- Pure refactors and test-only or docs-only steps: no capture, because the gate's checks are their proof. Say so in the closing comment.
- Workflows: none until M2 builds them. Their proof will be an Actions run URL.

## Per-step checklist

1. Launch a run from a checkout at the commit you are proving, and run doctor.
2. Drive each acceptance criterion's behaviour through its feature file. When the step changes existing behaviour, drive it on the parent commit too.
3. Capture the transcript, the reports and the assertions. Then run `scan`, and open `summary.md`.
4. Publish, and link each capture with its SHA from the issue's closing comment.
5. Run Cleanup. Captures stay under `~/.cache/trunkr/verify/captures/`.
