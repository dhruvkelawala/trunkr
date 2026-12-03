# trunkr verification map

The user-facing behaviour of the `trunkr` CLI, driven for real. Read this index, then the feature file you are verifying. The launch, doctor, exec, scan and cleanup steps are in [../SKILL.md](../SKILL.md).

## Baseline state

- One launched run: `bun $V launch --run $RUN` exited 0, and `bun $V doctor --run $RUN` exits 0.
- `V=.agents/skills/verify-trunkr/scripts/verify.ts`, `RD=$HOME/.cache/trunkr/verify/runs/verify-$RUN` and `C=$HOME/.cache/trunkr/verify/captures/$RUN`, from the checkout root.
- The scratch repo `$RD/scratch/work` is as launch seeded it: on branch `work`, with one commit beyond `origin/main` changing `app.ts`, then uncommitted edits.

## Driving conventions

- Every trunkr command runs through `bun $V exec --run $RUN --cwd <dir> -- ...`. Never call `bin/trunkr` straight from your shell here, because your shell holds tokens and real repos.
- Commands are literal. Write each drive's terminal output to a file under `$C` and pass `--out` under `$C`.
- A drive leaves the scratch repo unchanged. A recipe that needs another state makes a new folder inside `$RD`, as the review proof does with `$RD/scratch/base`.

## What counts as a pass

A check counts only once this map has seen it fail.

- **Doctor** exits 1:
  - against a stopped instance: "guard proxy <pgid> is not running; 127.0.0.1:<port> does not answer"
  - against a stale one, when launched from one checkout and checked with `VERIFY_TRUNKR_HOME` naming a worktree at `HEAD~1`: "stale: launched on <sha> in <path>, checkout is at <sha> in <path>"
  
  Both were seen when this map was written. See them again after changing doctor.
- **The guards** were seen refusing too:
  - `exec` with no `--cwd`, and with `--cwd /home/omus/code/trunkr`: exit 1, "outside run <id>'s folder"
  - the proxy, for `POST /api/v3/repos/<o>/<r>/issues`, a GraphQL `mutation` and `POST .../git-receive-pack`: each returned 403 and logged `REFUSE`
  - `scan`, with the dummy key in a capture file: exit 1, naming the file
- **Each feature's final assertion** failed once where its effect was absent. Its `Proof.` bullet says how.
- **Exit codes:** a `jq -e` that prints `false`, or any non-zero exit in a drive, is a failure. A drive that has flaked once runs twice in a row and passes both times.
- **Unmocked recipes:** each feature has one. The saved-report engine stands in for the model at the engine seam trunkr ships (`--saved-report`), so these recipes prove everything except the model call.
- **Open each capture** before keeping it, and check that `summary.md` shows the files and finding the feature names.

## Proof and skip reporting

- Keep the command, its output file and exit code, `report.json` and `summary.md`, and for replay the request-log slice.
- Record the revision, the feature ID and the entry point with the captures.
- Report an unreachable path with the command tried and what was missing, such as no gh login or no network.

## Features

- [trunkr review](review.md): local review of `origin/main..HEAD` plus uncommitted work, from a private snapshot.
- [trunkr replay](replay.md): review a past pull request as it was, reading GitHub and posting nothing.

## Not mapped yet

- `trunkr review` with the real Codex or Pi engine reaching a model. It needs the real endpoint key, which `exec` never passes, so no recipe here drives it; `review.pi` drives the Pi engine only as far as its preflight. It is proved by the engines' boundary tests (`test/codex-sandbox.test.ts`; `test/pi-engine.test.ts`, `pi-sandbox.test.ts`, `pi-tools.test.ts`, `pi-shell.test.ts`) and by a one-off review against CLIProxyAPI run outside this skill (EVIDENCE.md), recorded in its issue's closing comment.
- Push mode and PR mode (M2): not built.
