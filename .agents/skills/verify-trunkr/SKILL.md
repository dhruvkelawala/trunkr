---
name: verify-trunkr
description: Prove a trunkr CLI feature works by driving it for real. Covers `trunkr review` in a scratch repo (with the saved-report engine, and the Pi engine as far as its preflight) and `trunkr replay` of a public PR through a read-only GitHub guard. Use after changing the CLI, a change source, the selector, the pipeline or the sinks, and before you call such a step done.
---

# verify-trunkr

trunkr is a CLI. Each drive is a fresh, sealed run: its own folder, a scratch git repo, a saved review report standing in for the model, and a loopback **guard proxy** that is trunkr replay's only road to GitHub. Every deterministic step is in `scripts/verify.ts`. The features and how to judge them are in [features/README.md](features/README.md). `EVIDENCE.md` says how to publish proof for a change.

Run the `verify.ts` commands from the checkout root on omatron with `export PATH=$HOME/.local/share/mise/shims:$PATH` in every shell call. The Linux harness needs `bun` (the version `package.json` pins), `git`, `jq`, `ss` (iproute2), `pgrep` and `gh` logged in to github.com. Check them with `command -v bun git jq ss pgrep gh && gh auth status --hostname github.com`. `bun .agents/skills/verify-trunkr/scripts/verify.ts --help` lists the commands, environment variables and exit codes. The Pi sandbox tests run on Linux and macOS.

## Hazards

- **Kill only what this run started.** Cleanup signals only the process group recorded in this run's `owned.json`, and only after `/proc` shows that process is this run's guard proxy. It deletes only the run's own folder.
- **Nothing ever posts to GitHub.** trunkr runs holding no token: `exec` clears the environment, points `GH_CONFIG_DIR` at an empty folder, and points `GITHUB_API_URL` and `GITHUB_SERVER_URL` at the guard proxy. The proxy adds the token itself and forwards only requests addressed to `127.0.0.1:<its port>`: GET and HEAD, GraphQL bodies holding exactly one operation that is a `query`, and `<owner>/<repo>/git-upload-pack`. It refuses everything else with 403 and logs one line per request to `$C/requests.log` in the run's captures. This fails closed: with the proxy stopped, trunkr reaches nothing.
- **The user's real repos are only read, never written.** `trunkr review` is driven only inside the run's scratch repo. `exec` refuses a `--cwd` outside the run's folder and sets `GIT_CEILING_DIRECTORIES` to it, so git never finds a repo above it. Doctor fails if the scratch repo's `.git` changed since launch. That digest is the second view of what review wrote. Never run `trunkr review` in a real repo from this skill.
- **No key is ever printed.** Drives use the dummy `TRUNKR_MODEL_KEY` that `exec` sets, and the saved-report engine needs no key. The proxy reads the gh token without printing it. `scan` checks every capture for the dummy key, your real `TRUNKR_MODEL_KEY`, `GITHUB_TOKEN` and `GH_TOKEN` if set, your gh token (raw, base64 and in the git Basic form) and any GitHub token shape, and prints only file names and what it found.
- **Gate data and private PR text never reach captures.** Replay only the public PR named in [features/replay.md](features/replay.md); never replay visaroy, lore or any private repo here. Nothing in a run reads `~/.trunkr-gate/`, because `exec` gives trunkr a scratch `HOME`. `scan` fails on any `.trunkr-gate` path in a capture.
- **Servers bind to loopback.** The proxy listens on 127.0.0.1 only, and doctor checks every listener on its port with `ss`.

## Isolation

Pick a run ID (`[a-z0-9-]{3,40}`, for example `rev-<short sha>-<n>`). Everything below is per run, recorded in `~/.cache/trunkr/verify/runs/verify-<run id>/owned.json`.

| Resource | How a run claims it | When it's busy | How it's released | What doctor checks |
| --- | --- | --- | --- | --- |
| Run folder `~/.cache/trunkr/verify/runs/verify-<id>/` (scratch repo, saved report, `home/`, `gh-config/`, `tmp/` as `TMPDIR`, `owned.json`) | `mkdir` of the folder itself, which only one run can win | launch refuses with "run <id> is busy" and changes nothing | deleted by cleanup | it exists; the scratch `.git` digest matches launch |
| Guard proxy port | the first free port in `VERIFY_PORTS` (default 47310-47339), bound by the proxy itself | takes the next free port; launch fails with "no free port" when the range is full | its process group is killed | it answers `/__verify/health` with this run ID and recorded PID, on 127.0.0.1 only |
| Guard proxy process group | started detached, its own group (PGID = its PID) | new each run | SIGINT to the group, then SIGKILL after 3 s | the recorded PGID is alive and is its own group |
| Captures `~/.cache/trunkr/verify/captures/<id>/` | made at launch | named for the run | kept by design; delete by hand when done | `scan` checks them |
| trunkr's own run folders | under the run's `home/.cache/trunkr/runs/` (trunkr's cache folder); reports without `--out` under `home/.cache/trunkr/reports/` | new each drive | trunkr removes each run folder at its end; cleanup deletes the run folder whole | none |
| GitHub read quota on your gh token | shared with everything else using that token | an exhausted quota reaches trunkr unchanged as 403/429, and replay fails soft and names it; retry after the reset | none | none |
| Simulators, devices, accounts, daemons, browsers | not used by trunkr | | | |

Two runs share the machine safely as long as their IDs differ.

## Launch

```sh
V=.agents/skills/verify-trunkr/scripts/verify.ts
RUN=<run id>
bun $V launch --run $RUN
```

Launch records the checkout's `HEAD` and a digest of its uncommitted edits and untracked files, so a run proves exactly the files on disk. It seeds a scratch repo (`origin` on `main`, `work` branch with a committed change, an uncommitted edit to `app.ts`, an untracked `helper.ts`, an untracked `.env` secret and an ignored `build/out.ts`). It writes a saved report whose one finding has the title `VERIFY-FINDING the limit goes negative`, then starts the guard proxy. Ready means launch printed `launched run <id>: proxy on 127.0.0.1:<port>` and exited 0. The build under test is the checkout holding the script.

Set `RD=$HOME/.cache/trunkr/verify/runs/verify-$RUN` and `C=$HOME/.cache/trunkr/verify/captures/$RUN` for the drives. Shell variables don't carry between an agent's separate shell calls, so set `V`, `RUN`, `RD` and `C` (and `PATH=$HOME/.local/share/mise/shims:$PATH` for bun) at the start of every call.

If launch fails, it prints why (the proxy's last line when the proxy died), cleans up after itself and exits 1.

## Doctor

```sh
bun $V doctor --run $RUN
```

It is read-only. It fails (exit 1) when the run has no ownership file, when the checkout's `HEAD`, path or uncommitted files differ from launch ("stale"), when the proxy group is not running or not its own group, when the port answers for another run, when the port listens beyond loopback, or when the scratch `.git` changed. `exec` runs doctor before every command and prints its `doctor: ... ok` line first, so that line opens each drive's terminal capture. Run doctor again after anything surprising.

## Drive

Each drive goes through `exec`, which seals the environment:

```sh
bun $V exec --run $RUN --cwd <dir inside $RD> -- <command>
```

The exact drives, assertions and how each was seen failing are in [features/review.md](features/review.md) and [features/replay.md](features/replay.md). Judge the results by [What counts as a pass](features/README.md#what-counts-as-a-pass).

## Evidence

Each drive writes `report.json`, `summary.md` and the terminal output under `$C`, and replay also writes the request-log slice it made. Each drive's command ends with a redirect, so take its exit code with `rc=$?` straight after it. Right after each drive, record the revision, the feature, the entry point and the exit code beside its captures:

```sh
echo "trunkr $(git rev-parse HEAD), $(git status --porcelain | wc -l) uncommitted paths; feature <review|replay>; entry <the exact trunkr command>; exit $rc" >> $C/run-info.txt
```
 The only stand-in is the saved-report engine, which replaces the model at the engine seam trunkr ships (`--saved-report`). Change sources, selection, rules, pipeline and sinks all run for real. Before keeping the captures, run:

```sh
bun $V scan --run $RUN
```

Then open `summary.md` and check that it shows the state the feature file asks for. Captures stay outside the repo. Publishing proof for a change is `EVIDENCE.md`'s job.

## Cleanup

Always run it, after a failure too:

```sh
bun $V cleanup --run $RUN
```

It reads `owned.json`, prints `stopping process group <pgid>`, and sends SIGINT to the proxy's process group (SIGKILL after 3 s). It prints `deleting <run folder>`, deletes it, and prints it as gone. Then it fails (exit 1) on survivors: a path still there, the group still alive, any process whose command line names the run folder, or a listener still answering as this run. A second cleanup prints "nothing left" and exits 0. Captures are kept.

## Script tests

```sh
bun test ./.agents/skills/verify-trunkr/scripts/verify.test.ts
```

The leading `./` matters, because `bun test` skips dot-folders when it searches. The tests use a fake gh and a fake GitHub upstream. They need no token and no network. Their five cases cover:

- launch, doctor, exec, scan and cleanup
- every proxy refusal, and quota pass-through
- a busy run, a busy port, an exhausted range and a proxy that never starts
- doctor against a stopped instance and against a stale one
- cleanup that leaves another run alone, keeps captures, fails on a survivor and runs twice

The pre-push gate runs them whenever `.agents/` or `.claude/` changes. If any test fails, stop: fix the script or report the failure before launching. Never drive with a helper whose tests are red.

Portability, recorded at creation:

- **Clean PATH:** passed, with `env -i PATH=<bun dir>:/usr/bin:/bin`, no shell startup files, run through a symlink to this folder from `/`.
- **Linux only.** Doctor and cleanup read `/proc` and call `ss`.
- **Quota:** an exhausted quota is passed through unchanged. Nothing falls back silently, and the test covers it.

## Pi sandbox tests on macOS

Confirm that the Mac has the Bun version in `package.json`, `git`, `/usr/bin/sandbox-exec` and `/usr/bin/perl`. Use a short, fresh throwaway folder under the Mac's cache, with the checkout, Pi install, home, cache and `TMPDIR` inside it. Transfer the source with `git archive` and pass an empty environment apart from the paths the tests need. From the extracted checkout, install Pi into that folder with `ci/install-pi.sh`, set `TRUNKR_PI` to the absolute path it prints and run the tests.

```sh
bun test test/pi-sandbox.test.ts test/pi-tools.test.ts test/pi-engine.test.ts
```

These tests drive real Pi and Seatbelt with a loopback scripted endpoint and dummy credentials. The tests also call the command sandbox directly to check operations Pi's read-only parser refuses, including file mutations and process inspection. Record the commit, macOS version, test counts and boundaries checked. Remove the throwaway folder and verify it is gone. On Linux use the same test files with the pinned Pi and bubblewrap.
