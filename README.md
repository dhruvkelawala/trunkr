# trunkr

trunkr is an advisory AI code reviewer for trunk-based development. It reviews pull requests, pushes to `main`, local work before you push, and replayed snapshots of past pull requests. Reviews never block a merge. trunkr runs in your own GitHub Actions and on your own machine.

Status: early development. Nothing here is ready to use yet. `docs/spec.md` describes what is being built.

## Local review

Put `bin/trunkr` on your `PATH` (a symlink works), then run it inside the repository you want reviewed:

```sh
trunkr review --saved-report <dir>   # replay report.json and verdicts.json (and same.json, if any) from <dir>
trunkr review --out <dir>            # where report.json and summary.md go (default: a new folder in ~/.cache/trunkr/reports)
```

It reviews `origin/main..HEAD` plus your staged, unstaged and untracked work, from a snapshot in a private git directory that is deleted afterwards. Untracked files are picked by `origin/main`'s `.gitignore` files, then your local and global excludes; credential files such as `.env` and SSH keys, and untracked files over 1 MiB, are left out. Symlinks are stored as links and never followed. Your `.git` is only read. trunkr runs from its own directory with no `.env` and no `bunfig.toml`, so nothing in your checkout loads. Once the review starts it always exits 0: a failure prints a warning with the key removed.

Each finding in `report.json` has a `tier` of `fix` or `note`. trunkr prints notes after fixes and labels them `NOTE`. Confidence uses the fix tier and review coverage. The terminal and summary show the open note count beside it. A saved finding without a tier reads as `fix`.

### Answering notes

Use a note's `key` from `report.json` to record one answer. For a follow-up, file one issue in the reviewed repository with the `edge-case` label and leave it out of the `ready-for-agent` queue. For an ignored note, give a one-line reason.

```sh
trunkr answer <report-dir> <finding-key> filed <issue-url>
trunkr answer <report-dir> <finding-key> ignored 'A one-line reason'
trunkr review --previous <report-dir> --out <next-report-dir>
```

`answer` records the choice locally. Pass the latest report directory with findings state to each subsequent review so answered notes stay out of the findings. `fix_count` counts the open high and critical fixes, the only findings an agent loop acts on. A completed report with `fix_count: 0` means the agent can stop fixing; the medium and low fixes and notes printed after `N to act on.` under `To consider:` are findings to weigh, not to fix in a loop.

### The model

trunkr's engine is [Pi](https://pi.dev), run under Bun with no Node. It reaches GPT models through the OpenAI Responses API and Claude models through Anthropic Messages at the endpoint's root. The review pass uses `TRUNKR_MODEL`. The verify pass uses `TRUNKR_VERIFY_MODEL`, which defaults to `claude-opus-5-5` after #23's bake-off. Install the pinned Pi and point trunkr at the endpoint.

```sh
ci/install-pi.sh ~/.cache/trunkr/tools            # prints the path of Pi's cli.js
export TRUNKR_PI=<that path>                      # not needed for the default ~/.cache/trunkr/tools
export TRUNKR_MODEL_URL=http://127.0.0.1:8317/v1 TRUNKR_MODEL=<model> TRUNKR_MODEL_KEY=<key>
export TRUNKR_VERIFY_MODEL=<model>                # if your endpoint has no Claude model
trunkr review
```

`TRUNKR_EFFORT` and `TRUNKR_VERIFY_EFFORT` set the review and verify effort (default `xhigh` and `medium`). Before the review, trunkr starts the platform's sandbox and sends one request per model with the real report schema. On Linux, trunkr looks for bubblewrap in `TRUNKR_BWRAP`, on `PATH`, then in Codex's install. On macOS it uses Seatbelt via `/usr/bin/sandbox-exec`, which ships with macOS. [SECURITY.md](SECURITY.md) describes what Pi's tools can reach.

`TRUNKR_TRY_FINDING_TIERS=1` enables the frequency and proportionality checks for calibration. The review names who encounters each finding, and verify estimates its `frequency` independently. Rare low or medium findings can become notes. High and critical findings and findings about security, data or concurrency stay in the fix tier after verification. Those three categories are also exempt from proportionality. The calibrated prompts need the held-out results before they become the default.

### The Codex engine

`TRUNKR_ENGINE=codex` runs Codex CLI instead, for both passes on `TRUNKR_MODEL`, against an endpoint that serves the Responses API. It needs the pinned Codex package, because its Linux sandbox uses the bundled `bwrap`. A Codex from `npm` or a version manager's shim won't do, so set `TRUNKR_CODEX` to the installed `bin/codex`:

```sh
ci/install-codex.sh ~/.local/share/trunkr     # prints the path of bin/codex
export TRUNKR_ENGINE=codex TRUNKR_CODEX=~/.local/share/trunkr/codex/bin/codex
unset TRUNKR_VERIFY_MODEL TRUNKR_VERIFY_FALLBACK_MODEL TRUNKR_REVIEW_FALLBACK_MODEL  # Codex uses TRUNKR_MODEL for both passes
trunkr review
```

## Review workflow inputs

The `review-pr` and `review-push` workflows and the review action accept these optional Pi settings.

| Input | Environment variable | Default | Use |
| --- | --- | --- | --- |
| `review-fallback-model` | `TRUNKR_REVIEW_FALLBACK_MODEL` | Empty (off) | Redo the review once with this model if the review model is unavailable at preflight, refuses, or stops without a report. |
| `review-fallback-effort` | `TRUNKR_REVIEW_FALLBACK_EFFORT` | Same as `effort` | Set the effort for the fallback reviewer. |
| `verify-model` | `TRUNKR_VERIFY_MODEL` | `claude-opus-5-5` | Choose the model for verification, rechecks, same-problem checks and walkthroughs. |
| `verify-fallback-model` | `TRUNKR_VERIFY_FALLBACK_MODEL` | Empty (off) | Switch only if the verifier is unavailable at preflight and this model passes the same check. |
| `verify-effort` | `TRUNKR_VERIFY_EFFORT` | `medium` | Set the effort for the selected verifier. |

trunkr’s measured accuracy was calibrated with `claude-opus-5-5` as verifier, so a fallback is uncalibrated and intended only for outages.

The summary names the model that reviewed and why trunkr switched. A wrong key or model name never triggers a switch, and if the fallback fails too, the review shows as failed. trunkr can't detect a review that leaves something out without saying so.

### Review rebased pull requests

`review-pr` defaults to `rebase-review: full`. To reuse a previous review when the PR patch is unchanged after a rebase, set `rebase-review: scoped` and configure a dedicated GitHub App with `app-client-id` and `app-private-key`. With only `GITHUB_TOKEN`, trunkr always runs a full review because other workflows can post as the same bot. Scoped mode assumes an immutable trunkr pin such as a release tag.

- If nothing relevant landed on main and the PR files are identical, trunkr carries the findings forward without calling a model.
- Shared files, direct relative imports, and docs or policy changes on either side trigger an interaction review. Changes to trunkr’s version, settings, rules or prompts also trigger one. The reviewer checks for defects caused by combining the PR with the changes on main. For example, the PR might shorten retention while main adds a longer guarantee to the docs. The summary says `Interaction review after rebase: overlap, docs; 2 new findings`. Earlier findings keep their keys and statuses. Only verified interactions get new inline comments.
- A rerun at the same head, a different patch, missing history, a changed file containing an earlier finding, an oversized diff or a failed interaction review leads to a full review.

When triage is enabled, both carried and interaction reviews apply the latest resolution comments. The hidden summary records the patch ID, trunkr version and configuration digest in both modes. An interaction adds `review: "interaction"`, `carried_from` (the previous head) and `scope` with the triggers and files reviewed from main.

## Refresh PR triage on comments

Enable `triage-state: true` on `review-pr` and copy [the refresh caller](examples/trunkr-refresh-triage.yml) to the default branch under `.github/workflows/`. Pin both callers to the same published release containing refresh. With an App, use the review's `TRUNKR_APP_CLIENT_ID` and repository secret `TRUNKR_APP_PRIVATE_KEY`. Set the public variable `TRUNKR_APP_SLUG` to its slug without `[bot]`. With GitHub Actions alone, leave all three unset.

After a completed review, post a line such as `trunkr: tracked 0123456789ab #42` or `trunkr: decline 0123456789ab intentional` with a key from the summary's hidden state. Trusted commands, edits and deletions update only the summary. A moved head or a summary from an older release waits for the next review. Disable the refresh caller to resume applying commands only at review time.

## Verify PRs (opt-in)

For same-repository PRs targeting the default branch, trunkr can run your tests and post a separate `trunkr verify` check and PR comment. You can require this check from your GitHub App. If you do, also turn on **Require branches to be up to date before merging**: otherwise a PASS from before the default branch changed its verification setup still counts. Keep review checks optional.

1. Install the App with **Pull requests** and **Checks** write access. Set repository variables `TRUNKR_APP_CLIENT_ID` and `TRUNKR_APP_SLUG` (without `[bot]`) and the repository secret `TRUNKR_APP_PRIVATE_KEY`. The [trusted-writer model](SECURITY.md#who-is-trusted) assumes everyone who can push can access the App key through a workflow.
2. Copy [trunkr-verify.yml](examples/trunkr-verify.yml) and [trunkr-verdict.yml](examples/trunkr-verdict.yml) into `.github/workflows/` on the default branch. Pin both callers to the same immutable trunkr release, v0.0.10 or later, or that release's commit SHA. Earlier releases don't check the runner label. The reusable workflows call trunkr's own actions by release tag. Keep the workflow names and paths as shown and give the verify caller just the one reusable job.
3. Add a `verify` object to `.trunkr/config.json` on the default branch. This example installs dependencies and runs a Node project’s tests.

```json
{
  "verify": {
    "command": "npm ci\nnpm test",
    "setupPaths": ["package.json", "package-lock.json", "scripts/verify/**"],
    "evidencePaths": ["reports/**/*.xml"]
  }
}
```

The Bash command must install whatever it needs on a fresh runner. Both path lists are optional arrays of repository-relative globs. Include every manifest, lockfile, test configuration file and script that controls verification in `setupPaths`. trunkr always includes `.github/**` and `.trunkr/**`. Land setup changes separately and rebase if your head has fallen behind. The evidence artifact includes up to 64 KiB of log output and skips files that exceed the remaining 7 MiB staging budget.

Use a fresh, isolated runner for verification. Omit `with.runs-on` for `ubuntu-latest`, set one literal label, or use `${{ vars.TRUNKR_RUNS_ON || 'ubuntu-latest' }}`. The verdict job reads the `TRUNKR_RUNS_ON` variable (repository or organization) and falls back to `ubuntu-latest` if it is empty or unset. Other expressions fail verification because the verdict job cannot evaluate arbitrary caller expressions.

GitHub can reuse a caller from a PR’s earlier target on a rerun. The pinned workflow reads the command from the default branch before checking out the PR head, so the caller cannot choose a different command. If setup or `TRUNKR_RUNS_ON` changes while the run is in flight, rerun verification.

**PASS** means GitHub recorded success for the pinned workflow’s job and the default branch’s command on this exact PR head. The requested runner labels match the live default branch’s caller, and the protected setup files match across the recorded base, live default branch and head. Labels cannot establish the machine’s state, and a PR can weaken its own tests.

## Push review

Copy [the caller](examples/trunkr-push.yml) to `.github/workflows/trunkr-push.yml` and use a published trunkr release containing push mode. Set the branch filter to the default branch. Keep review checks advisory and leave them out of required branch protection checks.

The example reads the variables `TRUNKR_RUNS_ON` and `TRUNKR_MODEL`, and the repository secrets `TRUNKR_MODEL_URL` and `TRUNKR_MODEL_KEY`. The address is a secret because GitHub prints a workflow's inputs in its log, which anyone can read on a public repo. If yours isn't private, you can pass it as the `model-url` input instead. For an App, set `TRUNKR_APP_CLIENT_ID` and the secret `TRUNKR_APP_PRIVATE_KEY` together. Otherwise the job uses GitHub Actions. For Tailscale, set `TRUNKR_TS_PUSH_CLIENT_ID` and `TRUNKR_TS_PUSH_AUDIENCE` together and [configure the push identity](docs/spec.md#workflows-and-trust-boundary).

After setting Actions retention, run `trunkr enroll` inside the repository as an admin signed in to `gh`. It sets `TRUNKR_PUSH_ENROLLED=true` on your GitHub origin and waits for the dispatched run. Confirm the baseline in its summary. If a newer push replaces the queued run, run the same command again. Enrolling twice preserves a healthy cursor. Use `trunkr enroll --reset` only to skip the unreviewed range and move the baseline to the current tip.

Pushes before enrolment do nothing. Dispatch with both inputs off to resume pending work. Set `TRUNKR_ENABLED=false` to pause reviews.

## Replay

`trunkr replay` reviews a past pull request as it was at a given time, from anywhere:

```sh
trunkr replay <owner/repo> <pr> --head <sha> --at <time> --saved-report <dir>
```

Without `--head` it replays the pull request's current head. Without `--at` it uses the later of the head's commit time and when the pull request opened. A replay whose base, inferred or given with `--base`, already contains the head stops, because there would be nothing to review. `--base <sha>` names a base you have a record of; otherwise the base is inferred from the base branch's history. The review sees only the base and head commits and their ancestors, and the title and description as they read then. `report.json` and `summary.md` record each input as exact, inferred (and how) or unavailable. Replay reads GitHub with `GITHUB_TOKEN`, `GH_TOKEN` or your `gh` login, and posts nothing.

## Development

trunkr needs [Bun](https://bun.sh) 1.4.

```sh
bun install
TRUNKR_CODEX=<install dir>/codex/bin/codex bun run test
bun run typecheck
lefthook install   # the pre-push gate; see AGENTS.md
```

The Linux suite needs the pinned Codex and Pi packages from `ci/install-codex.sh` and `ci/install-pi.sh`, plus bubblewrap and unprivileged user namespaces. On macOS, install the pinned Pi, set `TRUNKR_PI` to the printed path, and run the Pi boundary and engine tests with `bun test test/pi-sandbox.test.ts test/pi-tools.test.ts test/pi-engine.test.ts`. The tests use a local scripted endpoint and dummy credentials.

## Security

**Every writer can read the review keys.** When a `pull_request` workflow calls `review-pr`, anyone who can push a branch to that repository can change a workflow in a same-repo PR and read the repository secrets `TRUNKR_MODEL_KEY` and `TRUNKR_APP_PRIVATE_KEY`.

Only set these secrets where you trust every writer. Install the App on **selected repositories** only, all with trusted writers. Keep its private key exclusive to trunkr.

See [SECURITY.md](SECURITY.md) for the trust model and how to report a vulnerability.

## Licence

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
