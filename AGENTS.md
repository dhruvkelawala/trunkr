# trunkr

trunkr is an advisory AI code reviewer for trunk-based development. `docs/spec.md` is the source of truth for what it does; read the sections your change touches before you start.

The owner, Dhruv, does not read code. Commit and push straight to `main` (`git pull --rebase origin main` first); there are no PRs. Proof that a feature works comes from tests and the verification harness, not from a human reading the diff.

## Who decides

- **The lead** is the orchestrator thread Dhruv talks to about trunkr. It scopes each piece of work, hands it to delegates, gets each step independently reviewed, and tells Dhruv in plain words what landed and why.
- **Delegates** each work in their own worktree, made from `origin/main`, and push to `main` under the trunk rules below. Never work in another agent's checkout.
- **Implementers build what the spec says.** When the spec leaves a question open, record it in the ticket's run record and stop; the lead answers it, or asks Dhruv.
- **Dhruv decides** anything outward-facing or hard to undo: repo settings, runners, secrets, making the repo public, posting to any repo other than this one, and the human gates the spec names (his blind labels in the go/no-go gate, his OK for the OCR synthetic-commit fallback).
- **Security-critical code** (the engine and its sandbox, LocalTree, the selector's secret rules, anything that handles a key) gets one independent agent review, standards and spec, before its final push. Every other step gets one too unless it is docs only.

## Trunk-based development

`main` is the trunk. Every commit on it must pass its checks.

- **Small and often.** Commit one finished step at a time, test first, and push it to `main` straight away: `git push origin HEAD:main`. A branch is only for a short experiment, such as a CI change that must run in CI before it lands; it lives hours, not days.
- **Before every push.** Run `lefthook install` once per clone; its worktrees share the hook. The pre-push hook (`lefthook.yml` → `scripts/pre-push.sh`) runs CI's checks on a clean worktree of the pushed commit: `bun run test`, `bun run typecheck`, shellcheck, actionlint and zizmor, with CI's pinned tools installed into `~/.cache/trunkr/tools`. A change under `.agents/` or `.claude/` also runs the verify skill's script tests. A push that changes only `docs/`, `AGENTS.md`, `CLAUDE.md` or `EVIDENCE.md` skips them. The gate runs on Linux only (omatron); CI's pinned tools are Linux builds. Never bypass the gate (`--no-verify`, `LEFTHOOK=0`) unless Dhruv says so.
- **After every push.** GitHub `CI` (`.github/workflows/ci.yml`) runs on every push, on the runner the repo variable `CI_RUNS_ON` names (`boat-small`, Boat's hosted runners). Check that your SHA's run passed (`gh run list -c <sha>`) before you start the next change or hand back.
- **Red trunk.** Run `gh run list -b main -L 1` before starting work. If `main` is red, your next commit fixes it, or you `git revert` the breaking commit. Never stack unrelated work on a red trunk.
- **Unfinished work ships dark.** A user-visible change built over several commits stays off by default, behind a `TRUNKR_TRY_<NAME>=1` environment variable or a CLI flag left out of `--help`, until its last step removes the switch. `trunkr` with no such switch shows only finished work.
- **Repo settings are Dhruv's.** Only he changes branch rules, repo variables (`CI_RUNS_ON` and the `TRUNKR_*` ones), secrets, runners, collaborators or visibility. If CI routing looks wrong, stop and tell the lead.

## Private data

trunkr's gates use real data that must never enter this repo, its CI logs, test fixtures, evidence captures, issues or commit messages:

- `~/.trunkr-gate/` (the go/no-go corpus, saved GitHub events, PR text). The repo holds only the manifest's schema, its sha256 and sanitized fixtures.
- Real PR titles, bodies and review text from any repo, including what `trunkr replay` reads.
- Any key or token: the CLIProxyAPI key (`TRUNKR_MODEL_KEY`), GitHub tokens, App private keys. Pass keys through the environment, print only whether one is set, and use inert dummy keys in tests.

When a check needs real data, it runs on omatron and reports counts, statuses and booleans only.

## Working here

- Run the checks through `bun run test` and `bun run typecheck`. Tests use real git in temporary repos; `test/temp-root.ts` gives each test process one temporary root, and `bun run test` (`scripts/test.sh`) removes them all when the run ends, so create temporary directories with `tempDir()` from `test/support.ts` or under `tmpdir()`.
- To prove a CLI feature works, drive it with the `verify-trunkr` skill (`.agents/skills/verify-trunkr/`).
- Each ticket's run record and deferred follow-ups live in `~/.agent/issue-to-pr/trunkr/<issue>.md` on omatron. File a deferred follow-up as an issue rather than fixing it silently.
- Commit messages say what changed and why. They carry no AI co-author trailer and no "Generated with" line.
