# trunkr spec

Status: revision 5, 2026-12-02. The council ran four rounds (the usual three plus one Dhruv asked for), and all five members failed revisions 1 to 4. Revision 5 takes in every blocking finding from round 4, but no council round has reviewed it yet. See "Council revision" at the end. On 2026-12-02 Dhruv chose to start M0 and M1 on omatron without a fifth round, and settled the open gate decisions (see "Decisions settled" in Further Notes).

## Terms

- **trunkr**: this project, its CLI and its GitHub bot.
- **change**: what trunkr reviews. It comes from one of four **change sources**:
  - a pull request
  - a **push range** on the trunk branch
  - the **local tree** (`origin/main..HEAD` plus uncommitted work)
  - a frozen **replay** snapshot
- **review pass**: the model session that produces candidate findings.
- **walkthrough pass**: an independent account of what a PR changes and why. It has no findings.
- **verify pass**: a fresh model session that tries to disprove each candidate finding. Only findings that survive are reported.
- **recheck**: asking the verify model, after the change moves (new commits or pushes), whether the head still has each earlier open problem. It has its own prompt, because verify also judges whether the change introduced the problem.
- **same-problem check**: asking the verify model whether a new finding is the same problem as an earlier one. Only then does it take over the earlier key and any decision about it.
- **finding**: one reported defect, with severity, category, confidence, location, the input/operation/consequence chain, an optional suggestion, and an optional **evidence** record.
- **evidence**: a machine-checked result attached to a finding: a surviving mutant, or a failing property test with its counterexample.
- **rule pack**: path patterns mapped to Markdown review rules for one stack. The first matching rule wins.
- **base**: the commit trunkr takes its rules and context from. For a pull request it is the base SHA. For a push range it is the last reviewed trunk commit. For the local tree it is `origin/main`.
- **sink**: where results go. That is the PR summary plus an inline review, a check run plus the open-findings issue, or the terminal plus report files.
- **summary**: one comment per pull request, edited in place. It carries hidden JSON state.
- **open-findings issue**: one issue per repo, edited in place. It is push mode's equivalent of the summary.
- **engine**: the model runner. In v1 this is Pi, with Codex CLI selectable through `TRUNKR_ENGINE=codex` (#23).
- **forge**: the hosting API. In v1 this is GitHub.

## Problem Statement

Dhruv runs several personal repositories. Some merge through pull requests (repo A, repo B). Others are trunk-based, with agents' work merged locally and pushed straight to `main` (repo D, and ghoops). He wants AI code review he can trust on all of them, paid for by the ChatGPT/Codex subscription he already has. He wants it without depending on a hosted service, and without the review blocking him.

The tools available today fall short:

- Codex's own GitHub code review is the only AI reviewer actually active on his repos. In the last 30 merged PRs it reviewed 5 on repo A and 9 on repo B. It does nothing for direct pushes to `main`.
- Pullfrog is installed on repo A and repo B but made no reviews in the last 30 PRs of either. It is a broad agent platform with a hosted console and server. By default it can push code and block merges.
- Lakitu (argentlabs/ready-reviewer) has the review method he trusts: base-branch rules, a review pass then a verify pass, recheck, one summary, and fail-soft. But it is built for Argent's org and infrastructure: a token service, a broker on an Argent host, and Jira. It is also pull-request only.
- No reviewer he uses supports trunk-based work: no review of direct pushes, no local review before pushing, and no awareness of stacks.
- Every reviewer reasons only over the diff. None backs a finding with an executed check.

## Solution

trunkr is an open-source (Apache-2.0), advisory-only AI code reviewer. It treats trunk-based development as a first-class workflow and runs entirely in the user's own GitHub Actions and on the user's own machine.

- It reviews four change sources through one pipeline: pull requests, push ranges on `main`, the local tree before pushing, and frozen replay snapshots.
- It ports Lakitu's review method (with Argent's permission): rules and prompt from the base only, per-file rule packs plus repo rules and context, review then verify, recheck of open findings, one editable record of findings, and fail-soft everywhere.
- Reviews never block. They post `COMMENT` reviews and neutral check runs, and the review job stays green.
- It talks to any model endpoint that serves the OpenAI Responses API (`/v1/responses`). Dhruv's CLIProxyAPI on his Mac mini is one such endpoint, reached over Tailscale.
- It posts as a GitHub App the user creates themselves, or as `github-actions[bot]` when no App is configured.
- In later milestones it attaches evidence to findings: mutation testing on changed lines, and property and differential tests written by the model. These run in jobs that hold no secrets.
- Its first users are repo A and repo B (PR mode) and repo D (push mode and local mode), on Boat `boat-small` runners.
- **Trust model, stated plainly.** Anyone who can push to the repo is trusted, and that includes the coding agents that push for Dhruv. GitHub runs the caller workflow as it exists in the pushed commit or the PR's merge commit, and repository writers can read repository secrets. So trunkr does not claim to protect its credentials from writers. What trunkr does guarantee:
  1. Forks never reach a job that holds secrets. Neither do events whose author or sender is a bot.
  2. Code under review (PR code, pushed code, evidence artifacts, the checkout's runtime config) never runs in a job that holds secrets, except inside the engine's sandbox. Pi uses bubblewrap on Linux and Seatbelt on macOS. Codex uses its own sandbox. The sandbox has no network, writes nothing to disk, can't read any credential file, and runs without the endpoint key in its environment or process tree. The model's shell can run commands only there, and trunkr's own processes never load or run anything from the checkout.
  3. When the caller workflow calls trunkr's pinned reusable workflow, review rules, context and selection policy come from the policy commit. So an accidental or agent-made change can't quietly weaken its own review, and every change to the caller workflow, `.trunkr/`, `.gitignore` or agent docs is flagged in the summary. A caller that removes or rewrites its own call to trunkr is outside what trunkr can see. That is part of trusting writers.
  
  A mode that protects credentials from writers, using a protected control repo, is a follow-up.

## User Stories

### Pull-request review

1. As a repo owner, I want trunkr to review a pull request when it opens, leaves draft, or gets a review request, so that I get feedback before merging.
2. As a repo owner, I want draft pull requests skipped by default, so that unfinished work doesn't use my subscription.
3. As a repo owner, I want to opt into review on every push to a pull request, so that I can trade subscription usage for faster feedback.
4. As a PR author, I want high and critical findings posted as inline comments on the exact changed lines, so that I can act on them where the code is. Each inline comment shows severity, category, certainty and title, then when the issue occurs, what happens, why it matters and an optional suggested fix in a TIP. Medium and low fixes, notes and findings without a changed line get their full explanation in the summary.
5. As a PR author, I want one summary comment edited in place, with a short explanation of the change and a walkthrough by area above the findings, so that I can understand the PR at a glance.
6. As a PR author, I want each finding to state the input, the operation and the consequence, so that I can judge it quickly.
7. As a PR author, I want each finding to carry a severity, a category and a confidence, so that I can prioritise.
8. As a PR author, I want a suggested fix only when one exists that keeps the PR's stated goal, so that suggestions don't undo the change.
9. As a PR author, I want a "prompt for AI agents" fold on each inline finding, so that my coding agent can fix it directly. The summary also has one numbered prompt for all open findings. Each prompt asks the agent to check the current code at the reviewed commit and fix only findings that still hold.
10. As a PR author, I want earlier open findings rechecked on the next review after I push new commits, so that fixed findings are marked fixed. With the default triggers, that next review comes from a re-request or from leaving draft. Opting into `synchronize` makes it automatic.
11. As a PR author, I want a fixed finding to get a "Fixed in `sha`" banner, so that I can see what was resolved without reading the code again. The banner names the former severity and title. The original finding folds underneath, with any fix in plain text. The summary lists newly fixed findings in a fold that opens automatically when nothing remains open.
12. As a repo owner, I want thread auto-resolve to be opt-in, so that I only grant Contents: write when I choose to.
13. As a PR author, I want a finding that is already posted not to be posted again on the next run, so that I don't get duplicates.
14. As a PR author, I want the summary to show a 0–5 confidence score and the coverage (files reviewed out of files selected), so that a partial review never looks complete. The heading shows the score, the alert flags incomplete coverage, and Review details gives the counts. Failed or stopped reviews show a CAUTION with the reason and no score.
15. As a repo owner, I want pull requests from forks and from bots skipped, so that untrusted code never runs on a job that holds secrets.
16. As a repo owner, I want no size limit on changes, so that large risky PRs are still reviewed.
17. As a repo owner, I want each review capped by time (60 minutes, with an internal deadline just below that), so that a huge PR fails soft instead of being killed silently.
18. As a repo owner, I want a newer run for the same PR to cancel the older one, so that two reviews never race.
18a. As a repo owner, I want the summary to flag any change to trunkr's caller workflow or to `.trunkr/`, and to review those files under the agent-instructions rule, so that a change to the reviewer's own setup is visible.
18b. As a repo owner, I want trunkr to accept hidden state only from comments, issues and check runs written and last edited by its own posting identity, so that nobody without write access can plant fake findings or move its cursor, and an accidental edit by a writer is ignored rather than trusted.

### Push mode (trunk-based)

19. As a trunk-based developer, I want trunkr to review every push to `main`, so that direct pushes get reviewed too.
20. As a trunk-based developer, I want each run to review everything from trunkr's cursor (the newest commit whose range it finished) to the branch's current tip, read when the run starts, so that bursts of pushes, out-of-order queueing and failed runs leave no gaps.
21. As a trunk-based developer, I want a burst of pushes coalesced into one review: one run going and only the newest waiting, with no cancelling of a running review, so that reviews finish during a busy session and I don't pay for work that gets thrown away.
22. As a trunk-based developer, I want the cursor to be the newest trusted checkpoint that is still an ancestor of the tip, chosen from the newest record on the branch, the issue mirror's checkpoint and, after a rewrite, the merge base of the mirror's checkpoint with the tip. An amended and force-pushed tip should fall back to the last surviving checkpoint, and only a history with no surviving checkpoint should give a visible "baseline lost" state that asks me to re-enrol. That way rewrites and `git pull` merges never skip commits silently, never move the cursor backwards, and never review an abandoned branch.
23. As a trunk-based developer, I want findings shown as annotations on a neutral check run on the reviewed commit, so that I see them in GitHub's commit view without anything blocking.
24. As a trunk-based developer, I want one open-findings issue per repo, re-rendered on every run from trunkr's authoritative state, so that I have one place listing what's still open on `main`, and editing, closing or deleting it can't lose findings or break the cursor.
25. As a trunk-based developer, I want each finding to name the commit that introduced it (worked out with `git blame` over the reviewed range, not guessed by the model), so that I can fix forward quickly.
26. As a trunk-based developer, I want open findings rechecked when later pushes land, so that the issue shows what's actually still broken.
27. As a trunk-based developer, I want push mode's rules and selection policy taken from the cursor commit at the start of the range, and kept for every chunk and retry of that range, so that a push can't change the rules it is reviewed against.
28. As a trunk-based developer, I want an explicit enrolment step that records the branch's current tip as the baseline and marks the repo as enrolled in a repo variable, so that turning trunkr on doesn't review the whole history. Push runs before enrolment do nothing and say so. Once enrolled, losing every record and the issue gives "baseline lost", never a silent "not enrolled", and enrolling again on a healthy repo changes nothing unless I ask for a reset, which records the range it jumps over as a skipped gap.
28a. As a trunk-based developer, I want the cursor to advance only after a range has been reviewed and its findings stored, so that a failed or timed-out run never skips commits.
28b. As a trunk-based developer, I want a range that runs past the deadline, or keeps producing invalid output, split in half on the next run at first-parent commits that descend from the cursor (a merge with no such midpoint is one unit), down to single commits or merges, with every failed attempt recorded so the halving carries across runs. Only a single commit that itself fails three times should be recorded as "skipped", with its policy-file changes listed, before the cursor moves past it, and it should keep the policy commit of the range it came from. That way one huge push can't stall reviews, and an endpoint outage or quota limit never skips anything.
28c. As a trunk-based developer, I want a run with nothing new beyond the cursor to review nothing but still repair the open-findings issue, so that the cursor never moves backwards and a crash after a review never leaves the issue stale.

### Local mode

29. As a developer, I want `trunkr local` to review `origin/main..HEAD` plus my staged, unstaged and untracked work. Untracked files should be picked by `origin/main`'s ignore rules and secret table, not my working tree's, and captured as a snapshot commit in a private git directory that never touches my `.git`. Symlinks should be stored as links, never followed, and the model should see neither my real index nor my real object store. That way I get feedback before I push, and secrets never get written into my repo or reach the model.
30. As a developer, I want local review to use the rules and selection policy from `origin/main`, not from my working tree. The `trunkr` command should run from trunkr's own directory with `--no-env-file --config=/dev/null`, so the checkout's `.env`, `bunfig.toml` and other runtime config never load. That way my own branch can't weaken the rules or run code inside trunkr.
31. As a developer, I want local review to print findings in the terminal and write report files, so that I or my agent can act on them.
32. As a developer, I want to run local review as an agent step before merging a branch, or from a `pre-push` hook that starts it in the background and doesn't hold up the push, so that trunk-based work is reviewed before or as it reaches `main` without blocking me.
33. As a developer, I want local review to work against my own endpoint (CLIProxyAPI on `127.0.0.1`) with no CI, so that it's fast and private.
34. As another user, I want a single compiled `trunkr` binary (M3) with its prompts, rules and schemas embedded, so that I can run local review without installing Bun. It still needs Pi (or, with `TRUNKR_ENGINE=codex`, `codex`) installed.

### Replay and evaluation

35. As a maintainer, I want `trunkr replay <owner/repo> <pr> --head <sha> --at <time>` to review a past PR snapshot as it was at that time, so that I can tune prompts and rules safely and replay the exact commit another reviewer saw.
36. As a maintainer, I want replay to write the report and the exact summary that would be posted, without posting anything, so that I can compare runs.
37. As a maintainer, I want replay to see only the base and head commits and the PR text as it was then, to record where each came from (exact, inferred or unavailable), and to never invent missing history, so that later fixes and discussion can't leak in and every gate case is honest about its inputs.
38. As Dhruv, I want a go/no-go comparison against Codex code review on the same snapshots it reviewed, scored by a written rubric and blind labels (two models label in my place, decided 2026-12-03), so that I only adopt trunkr if it's clearly better.
39. As a maintainer, I want our file selector and rule resolution compared with OCR on frozen real snapshots, with a pass rule of zero unapproved omissions and zero secret-path inclusions, before trunkr rolls out, so that no file silently goes unreviewed.

### Rules and context

40. As a repo owner, I want built-in rule packs (base, typescript, swift-ios) picked automatically from the files on the base, so that review is stack-aware with no setup.
41. As a repo owner, I want to add repo-specific rules and include/exclude patterns in `.trunkr/config.json` on the base branch, so that review fits my repo.
42. As a repo owner, I want to describe my invariants, hot paths and limits in `.trunkr/context.md`, so that the reviewer judges the change against them.
43. As a repo owner, I want trunkr to read `CLAUDE.md` and `AGENTS.md` from the base, so that it respects my repo's guidance.
44. As a repo owner, I want a change to `.trunkr/`, `.github/workflows/**`, `.gitignore` or agent docs reviewed under the agent-instructions rule, so that changes to the reviewer's setup and policy get scrutiny.
45. As a repo owner, I want lockfiles, generated files, binaries and secret paths left out of selection, using policy files (`.gitignore`, `.trunkr/config.json`) from the base only, so that the review focuses on real code, never reviews credential files, and a change can't hide its own files from review.

### Setup, identity and endpoint

46. As a new user, I want a three-step quick start (endpoint, App or fallback, caller workflow), so that I can try trunkr in minutes.
47. As a new user, I want to create my own GitHub App from a manifest trunkr ships, so that reviews post under a bot identity I control.
48. As a new user without an App, I want trunkr to post with `GITHUB_TOKEN`, so that it works with zero setup.
49. As a user, I want the step summary to say which identity posted, so that I know which mode is active.
50. As a user, I want any OpenAI-compatible endpoint that serves `/v1/responses` to work, so that I'm not tied to one provider.
51. As a user, I want a preflight check of the endpoint before the review starts, so that a wrong URL, key or API shape fails fast with a clear warning.
52. As a user, I want to choose the model explicitly, so that trunkr never ships a stale default model.
53. As a user, I want Tailscale to be optional, joined through GitHub's OIDC identity with no stored secret, so that I can reach a private endpoint safely.
54. As a user, I want `runs-on` to be an input, so that I can use Boat, GitHub-hosted runners or my own.
55. As Dhruv, I want each repo to have its own CLIProxyAPI key, so that I can revoke one repo without touching the others.

### Cost and control

56. As a user, I want review effort (default `xhigh`) and verify effort (default `medium`) as inputs, so that I can tune quality against usage.
57. As a user, I want a repo variable that pauses trunkr, so that I can stop it when my subscription is tight without editing workflows.
58. As a user, I want the input and output tokens of each pass shown in the step summary, so that I can see how much each review uses.

### Failure handling

59. As a user, I want any failure (endpoint down, sandbox failure, invalid output, GitHub API error, timeout) to emit a redacted warning and exit 0, and to post or update the summary in a failed state on a best-effort basis (impossible when GitHub itself is down), so that trunkr never fails my CI.
60. As a user, I want secrets redacted from every warning and log line, so that failures never leak keys.
61. As a user, I want every record trunkr writes stamped with the SHA it reviewed, and in PR mode trunkr to stop writing as soon as it sees the head has moved, so that stale findings are never presented as current. Push mode instead writes as long as the reviewed commit is still an ancestor of the branch.
62. As a user, I want a review that read zero files when files were selected to count as a failure, so that an empty review never looks clean.

### Evidence (later milestones)

63. As a PR author, I want changed lines mutation-tested, with surviving mutants used as leads for findings, so that test gaps come with proof.
64. As a PR author, I want property tests written by the model for changed pure functions, with failing properties reported along with a shrunk counterexample, so that bugs come with proof.
65. As a refactor author, I want differential tests that feed the same generated inputs to the base and head versions, so that unintended behaviour changes are caught.
66. As a repo owner, I want evidence jobs to run on fresh runners with no secrets, no tailnet, no model key and no shared caches, and their artifacts to be size-bounded and checked against the expected run and SHA, so that running PR code can't steal credentials or poison the review job.
67. As a repo owner, I want to opt into evidence with an evidence section in `.trunkr/config.json` (setup, test and mutation commands), with common stacks auto-detected, so that trunkr knows how to build my repo.

### Stacks and trunk extras (later)

68. As a stacked-PR author, I want each layer reviewed against its parent, not `main`, so that each review sees only its own layer.
69. As a stacked-PR author, I want an unchanged layer (same patch-id after a restack) not to be reviewed again, so that restacks don't waste usage.
70. As a trunk-based developer, I want an opt-in rule pack about feature flags (new behaviour behind a flag, flags off by default, both paths tested, stale flags), so that flagged rollouts stay safe.

### Project

71. As a contributor, I want the project's own CI to run typecheck, tests, actionlint, zizmor and shellcheck, so that changes are checked.
72. As a security-minded user, I want a SECURITY.md that explains the trust model, so that I know what each job can reach.
73. As a user, I want every third-party action trunkr uses pinned to a commit SHA, and Bun and Codex installed from pinned downloads checked by sha256, so that a hijacked tag or a poisoned cache can't run in my CI.

## Implementation Decisions

### Runtime and language
- TypeScript on Bun 1.4.x. Tests use `bun:test` and run with `--parallel`. A measurement on Lakitu's suite showed the wall time is dominated by git subprocesses, so Bun was chosen for the single compiled binary and the dev loop, not for review speed.
- **trunkr itself needs no Node.** The runner-provided `node24` runtime used by third-party JavaScript actions, such as `tailscale/github-action`, is outside this promise.
- **Codex** is installed from the pinned `codex-package-<target>.tar.gz` release asset, checked against `codex-package_SHA256SUMS`, keeping its layout so the bundled `codex-resources/bwrap` and `codex-path/rg` sit next to `bin/codex`. The bare `codex-<target>.tar.gz` lacks `bwrap` and `rg`, and the sandbox fails without them.
- **Bun** in CI is installed from a pinned release download checked by sha256. No `oven-sh/setup-bun` and no Actions cache: setup-bun caches by default, and any job's code can write the cache that the job holding the key would restore.
- **Untrusted runtime config never loads.** In CI and in local mode, trunkr runs as `bun --no-env-file --config=/dev/null`, with the current directory set to trunkr's own directory (never the checkout) and the repo passed as an argument. So the checkout's `.env` and `bunfig.toml` are never read. A council member showed that `--no-env-file` alone still runs a checkout `bunfig.toml` `preload` when started from the checkout. Locally, a `trunkr` shim saves the repo path with `git rev-parse --show-toplevel` before it changes into trunkr's directory, then passes it as `--repo`. It must not pass `$PWD` after the `cd`, which would name trunkr itself. Verified: Bun loads `.env` from the current directory by default, and `--no-env-file` stops it. The M3 compiled binary is built with `--no-compile-autoload-dotenv --no-compile-autoload-bunfig`, which `bun build --help` lists.
- **The local CLI** is the `trunkr` shim over a trunkr checkout in M1–M2, and a compiled binary in M3 with prompts, rules and schemas embedded as assets.
- **OCR**, used only as the comparison oracle in M1, is installed from its Go release binary checked against `sha256sum.txt`. It is not installed through npm.
- **Pi runs under Bun, so the Pi engine needs no Node either** (#23 step 0, tested on omatron on 2026-12-03). Pi's docs ask for Node 22.19 or newer, so Bun support is unofficial. Pi 1.7.0, run as `bun cli.js` with no Node on the machine, passed with extensions, tools, abort and exit codes, on both gpt-6.2-sol and claude-opus-5-5. A pinned version and the engine's tests in CI on every push will catch a Pi release that breaks under Bun. Pi exits 0 on a wrong key or an unknown model, so the engine fails on Pi's error event, not its exit code.
- **Pi** is installed by `ci/install-pi.sh` into the tools directory. `ci/pi/bun.lock` pins Pi 1.7.0 and every package it depends on by sha512. The script refuses a lockfile whose Pi entry names another version or integrity (`sha512-opRelA1oqV/o+cByICMYU87oiHuICeCkghHMqsZsDwDz9F6qo8HFhoH4J/wZkr6tBeFor7ryOSwEmpZsusYrbA==`) before it fetches anything. Install scripts never run: Bun blocks `protobufjs`'s `node` postinstall, and Pi works without it. Pi is a tool trunkr runs, like Codex, not a dependency of trunkr's own code.
- No runtime npm dependencies. TypeScript type-checking (`tsc --noEmit`) is a dev-only dependency.

### Modules (deep modules, small interfaces)
- **Change source**: resolves a `Change`:
  - the policy commit, from which rules, context and selection policy are read
  - the reviewed range (base and head commits) and the merge base
  - the changed paths with status and line counts
  - the change's text with its origin (exact, inferred or unavailable)
  
  It has four implementations, and all of them hand the pipeline real commit SHAs:
  - **PullRequest**: the policy commit is the PR's base SHA. It owns its forge reads.
  - **PushRange**: owns the cursor algorithm described below.
  - **LocalTree**: builds a snapshot commit of the user's work in a **private git directory** inside the run directory. It never writes to the user's `.git` (no index, no split-index file, no hook, no object), and the model never sees the user's real index or object store.
    1. **Private repo.** `git init --bare` in the run directory with hooks disabled (`core.hooksPath=/dev/null`), then a local `git fetch --no-tags` of `HEAD` and `origin/main` from the user's repo. A fetch copies only objects reachable from those commits, so staged, stashed and dangling blobs never arrive. Every git command trunkr runs uses `GIT_CONFIG_GLOBAL=/dev/null` and `GIT_CONFIG_NOSYSTEM=1`. The M1 measurement records the fetch time for repo B.
    2. **Conflicts.** If the real index has unmerged entries (`git ls-files -u`), local review stops with "resolve conflicts first" and reviews nothing.
    3. **Tracked paths.** The tracked set is `git ls-files -z --stage`, a read-only listing of the real index. For each path trunkr calls `lstat` on the working tree:
       - missing: deleted
       - regular file: its bytes are read by trunkr and written with `git hash-object -w --no-filters --stdin`, mode 100755 or 100644 from the executable bit
       - symlink: the `readlink` text is written as the blob, mode 120000. A link is never followed.
       - gitlink (mode 160000): kept as listed
       - an excluded secret path: reset to `HEAD`'s entry, or left out if `HEAD` has none, so neither its staged nor its working copy reaches the snapshot
    4. **Untracked paths.** `git ls-files --others --directory -z` lists candidates, and a directory entry is not one file: trunkr walks it itself, never following links and skipping nested repos. At each level it applies every `.gitignore` blob in `origin/main` (nested ones included, read from that commit), then local `.git/info/exclude` and global excludes as extra removals, then the secret-path table and a per-file size cap. Allowed entries are written as in step 3.
    5. **Snapshot.** A standalone index in the private directory (`GIT_INDEX_FILE` there, built with `update-index --index-info`), then `write-tree` and `commit-tree` on top of `HEAD`.
    
    The `Change` carries the private environment (`GIT_DIR`, `GIT_INDEX_FILE`, `GIT_WORK_TREE` set to the repo's top level) to the selector and into the sandbox. In local mode the sandbox may read the repo's top level, the private directory and the run directory, and denies the user's real git directory (`git rev-parse --absolute-git-dir` and `--git-common-dir`, which also covers linked worktrees) and the user's home. The private directory is deleted after the run. The policy commit is `origin/main`.
  - **Replay** takes a frozen historical snapshot through the same pipeline as a new review. A PR replay records where it got the head, base and historical text. A local replay takes `--repo`, `--head` and `--base` and records the PR text as unavailable. Both build a fresh object store from the base and head, so the sandbox cannot read later commits.
    - An explicit base takes precedence. For a PR without one, `branch-at-time` uses the last first-parent commit of the historical base branch at the review time. If that branch was deleted, `stack-merge-base` uses the closest ancestor shared with a recorded head of a lower PR that existed at the review time. It looks at the ten newest PRs from that branch and reads each one's last 100 commits and first 100 force-push events. The final fallback, `merge-base`, uses the common ancestor with the PR's current base commit.
- **PushRange cursor algorithm.** The authoritative state is the **push record**: hidden JSON in the `output.text` of trunkr's check run on a commit. A check run counts only if its check suite belongs to trunkr's App ID. Check runs can only be created by a GitHub App, which includes the `github-actions` app in the fallback mode. There are two kinds of record.
  - A **checkpoint record** sits on the commit it checkpoints. Its outcome is `baseline`, `complete` or `skipped`, with `external_id` `trunkr:v1:checkpoint:<sha>:<outcome>`. It holds:
    - the enrolment SHA
    - the range it closes (`<base>..<head>`) and that range's policy commit
    - the **plan**: the target `P_end` and policy commit `P` that the next chunk must keep while the range that started before this checkpoint is unfinished. A plan ends when a checkpoint reaches `P_end`.
    - the open-findings state and the list of skipped gaps, either inline or, when they don't fit, as a reference to **state parts** (below)
  - An **attempt record** sits on the chunk's start commit, which is always the cursor, so the cursor's own lookup finds every attempt made from it. It is created `in_progress` with `external_id` `trunkr:v1:attempt:<base>..<head>:<run id>:<first-chunk|later-chunk>` and ends as `failed:deadline`, `failed:invalid-output`, `failed:infra`, `deferred` or `succeeded` (the checkpoint then holds the result). On a workflow rerun, append `.<GITHUB_RUN_ATTEMPT>` to the run ID so that retries within one execution deduplicate and separate executions retain their own attempts.
- **State parts.** A record's `output.text` is capped by GitHub at 65,535 characters. When the open findings don't fit, trunkr first writes them as trunkr-authored comments on the open-findings issue, each stamped with the checkpoint SHA, a generation number, its part number and the part count. Only then does it write the checkpoint, which lists the comment IDs, the count and a SHA-256 digest of the parts. A reader accepts parts only when the whole generation is present, trusted and matches the digest, so a crash between part writes leaves only ignored orphans. Retry network and 5xx read failures with the GitHub retry. A missing part or a digest mismatch is permanent. Fall back to the newest complete generation listed by a trusted checkpoint or the mirror, without rolling the cursor back.
  - If none is complete, continue reviewing new ranges with an empty backlog. Store `findings_lost: { at: <checkpoint sha>, on: <ISO date> }` in push state. On the first run that detects the loss, start the issue and the check-run summary with a `> [!CAUTION]` alert saying “Open findings from before `sha7` were lost; trunkr keeps reviewing new commits.” On later runs keep that single line in Review details. Carry the loss until re-enrolment with `reset: true`.
- **The issue mirror** holds a copy of the newest checkpoint record, with the same part references. The mirror is trusted only if the issue and comments were written by trunkr's identity (compared by the Bot's `databaseId`, since GraphQL and REST spell bot logins differently) and are either never edited (GraphQL `editor` is null) or last edited by trunkr.
  1. **Enrolment.** `trunkr enroll`, run by a repo admin, sets the repo variable `TRUNKR_PUSH_ENROLLED=true` and then triggers `workflow_dispatch` on `review-push` with `enroll: true` (user tokens can't create check runs). It waits for that run and reports if a newer push replaced it in the queue. The run writes a `baseline` checkpoint on the branch's current tip and creates the issue.
     - `enroll: true` on a repo that already has a usable cursor does nothing and says so. Replacing a healthy baseline needs `enroll: true` with `reset: true`, which records the range from the old cursor to the tip as a skipped gap. In "baseline lost", `enroll: true` alone is enough.
     - With the variable unset, a push run does nothing except log "not enrolled". With it set, a missing cursor is always "baseline lost".
  2. **Start.** Each run fetches the branch and reads its current tip `T`, rather than the event's `after`.
  3. **Lookup.** trunkr walks `T`'s first-parent history with local `git rev-list --first-parent` (the clone is full), in batches of 100 commits. It queries their check runs by object ID in batched GraphQL aliases, using `checkSuites` filtered to trunkr's App ID and `checkRuns(filterBy: {checkType: ALL, checkName})`, with paging. The walk stops at the first commit with a checkpoint record (`W`), at the mirror's checkpoint `K`, or at the start of history. It has no fixed window, so a checkpoint whose mirror update failed is still found however many commits land after it.
  4. **Reconcile.** trunkr reads the mirror's checkpoint `K`. A candidate whose object is missing locally is fetched by SHA with the job's token, outside the sandbox. If it is still missing, it is dropped.
     - The candidates are `W`, `K` and, when `K` is not an ancestor of `T`, `merge-base(K, T)`. trunkr keeps those that are ancestors of `T`, and drops any older than the enrolment SHA when the enrolment SHA is itself an ancestor of `T`.
     - If the kept candidates are ordered by ancestry, the cursor `C` is the newest. If two are unrelated, `C` is their merge base.
     - Examples: a `git pull` merge that puts `K` on a second parent keeps `K`. Amending `K` to `T` in `W–K` gives `W`, since `W` is the parent of both tips. In `W–B–K`, with checkpoints only at `W` and `K`, amending `K` gives `B = merge-base(K, T)`. The review through `K` already covered `B`, so trunkr reviews `B..T` and takes the findings from the mirror. A deep rewrite gives `merge-base(K, T)`, so rewritten commits may be reviewed twice but none are skipped.
     - If no candidate survives, or the repo is enrolled and no record or trusted mirror exists, trunkr enters "baseline lost": it writes a visible check run and an issue notice, reviews nothing, and waits for re-enrolment.
     - The findings for `C` come from `C`'s own record if it is still there, otherwise from the mirror. If neither holds them, apply the state-parts recovery and loss rules above.
  5. **Nothing new.** If `C == T`, the run reviews nothing. It re-renders the issue from `C`'s findings and, if `C` came from recovery, writes a fresh checkpoint record on `C`.
  6. **Plan and policy.** If `C`'s record carries an unfinished plan and `P_end` is still an ancestor of `T`, the next chunks run inside `C..P_end` under policy `P`. Otherwise, including when a force-push keeps `C` but abandons `P_end`, a new plan starts: `P_end = T`, and `P` is `C` (or `C`'s range policy if `C` is `skipped`). The plan is copied into every checkpoint until `P_end` is reached, so a crash or a completed half never resets the policy or loses the other half.
  7. **Chunks.** Split points are first-parent commits in `C..P_end` that descend from the cursor. Intersect `git rev-list --first-parent C..P_end` with `git rev-list --ancestry-path C..P_end`, since combining the flags can hide a merge when the cursor is behind its second parent. A merge with no such midpoint is one unit.
     - After a rewrite, attempts whose heads are no longer ancestors of `T` count for neither halving nor strikes. Attempts still on the first-parent path from `C` to `T` keep counting.
     - The first chunk is `C..P_end`, unless `C`'s attempt records show failures: then it is the smallest failed range from `C`, halved. A `failed:deadline` halves on the next run, and a multi-unit range halves after two `failed:invalid-output` records.
     - Chunks run oldest first, one at a time, and each success writes a checkpoint that advances the cursor.
     - Reserve five minutes for publication, or half the job for jobs shorter than ten minutes. Each chunk gets half of the original internal review window (27 minutes 30 seconds for a 60-minute job). Setup and forge calls consume the window without shrinking the chunk budget. An early finish can leave time for another chunk.
     - A chunk that would start with less than its full time budget is not started: its attempt record ends `deferred`, which counts for nothing, and the tip's check run and the issue show "pending `C..T`".
     - An attempt still `in_progress` from a run that is no longer running was killed by the job timeout or a runner loss. It is completed as `neutral` "superseded", and it counts as `failed:deadline` for halving if it was its run's first chunk. It never counts as a strike, so a commit can't be skipped because runners died.
     - Strikes are `failed:deadline` and `failed:invalid-output` records on a single commit or merge unit. An invalid-output failure counts only if the same run's preflight passed with the real strict schema, so an endpoint that breaks the schema for every request gives `failed:infra` instead. `failed:infra` covers preflight, endpoint, quota, forge and runner failures, and never counts or splits.
     - A unit with three strikes gets a `skipped` checkpoint that lists its policy-file changes and, for a merge, every commit the merge brought in.
     - Leftover chunks wait for the next push or a manual `workflow_dispatch` re-run.
- **Check-run retention.** Since 2026-10-01 GitHub deletes check runs once they pass the repo's Actions retention, which is 90 days on all three repos today. M2 setup raises it to 400 days before enrolment, because the setting applies only to new objects. Public repos are capped at 90 days, which is why the mirror holds the full record.
- **Rules**: given the policy commit and the selected paths, returns each file's resolved rule text and the repo context. It merges repo rules, then stack packs, then the base pack with its catch-all, and the first match wins.
  - Stack packs are detected from the policy tree, or set explicitly in `.trunkr/config.json` at the policy commit, never by a workflow input. swift-ios detection also matches `\.swift$`, because repo B keeps its Swift under Expo CNG with no Xcode project tracked.
  - It reads only from the policy commit (`git show <policy>:…`). This module is ported from Lakitu's rule assembly.
  - The setup and policy paths (`.trunkr/**`, `.github/workflows/**`, `.gitignore`, `.gitattributes`, `CLAUDE.md`, `AGENTS.md`) resolve to the agent-instructions rule. That takes precedence over repo rules and stack packs, and replaces Lakitu's separate workflows rule for those paths.
- **Selector** (trunkr's own, used in production from the first rollout): decides which changed files are reviewed and records why each other file is left out (binary, secret path, user exclude, unsupported extension, default excluded path, deleted, gitignore).
  - All policy inputs are read from the policy commit: `.gitignore`, `.trunkr/config.json`, and the built-in tables (ported from OCR under Apache-2.0, with attribution).
  - It never reads the head's or the working tree's policy files.
  - Binary detection is trunkr's own: a NUL byte in the first 8 KB of the blob. Every git command trunkr runs, and the sandboxed shell through `shell_environment_policy.set`, gets `GIT_ATTR_SOURCE=<policy commit SHA>` (a resolved SHA, because a ref that doesn't resolve is fatal), so `.gitattributes` comes from the policy commit. Startup probes that the installed git honours the variable. `.git/info/attributes` still applies; in CI it is the fresh checkout's, and in local mode the private directory has none. Checked locally: with `*.ts binary` added in the head, `git diff --numstat --text` still prints `-	-`, and `GIT_ATTR_SOURCE=<base>` gives the real counts.
  - The setup and policy paths are always selected, including deletions, even where the extension table would drop them (OCR drops `.gitignore`). Secret paths never are.
  - In a deletion-only pull request, eligible deleted source files are selected from the merge base. The same secret, binary, ignore and file-type rules apply.
  - **OCR does not run in production.** It runs only as the oracle in the M1 selector gate. The selector must pass that gate before M2. If the gate can't be passed in time, the fallback is OCR run against a synthetic commit (the head tree with the policy commit's `.gitignore` and `.opencodereview` overlaid). That fallback needs Dhruv's OK. Running stock OCR on the head is not an option: it loads `.gitignore` from the `to` ref and `.opencodereview/rule.json` from the working tree, so a change could hide its own files.
- **Engine**: `preflight() → ok | reason`, `review(prompt, schema) → report`, `verify(findings, context) → verdicts` and `walkthrough(prompt, schema) → walkthrough`. The Codex implementation is ported from Lakitu's hardened launcher:
  - fresh temporary HOME and CODEX_HOME, read-only permission profile, no network
  - the key passed through `env_key` and never in the shell environment
  - a kill switch on event types that aren't allowed
  - a strict output schema
  - a custom provider configured with `-c` overrides and `wire_api=responses`
  - token usage collected from `--json` events
  - project docs disabled (`project_doc_max_bytes=0`), so the model reads agent docs only through the prompt, which takes them from the policy commit
  
  The sandbox's filesystem profile denies the following. Paths are resolved to their real paths first (`/var/run` is a symlink to `/run`, and bubblewrap can't mount over a symlink), missing paths are skipped, and the runner root comes from `RUNNER_TEMP` and the workspace's parent, not `$HOME`.
  - the runner's home, the runner root and temp, except the run directory
  - Docker sockets, and the tailscaled socket and state
  - the user's cache folder (`XDG_CACHE_HOME`), which holds trunkr's other runs and reports
  - the machine's `/tmp`, `/var/tmp`, `/run` and `TMPDIR`, which hold other programs' sockets (a read-only folder still lets a socket in it be connected to)
  - the checkout's excluded secret paths

  Neither Codex nor bubblewrap can keep a path readable inside a denied folder, so the profile denies every entry beside the way down to each kept path instead. The whole profile travels in one argument of at most 120 KiB, so kept paths stay out of crowded folders: each run's directory is a new folder in `${XDG_CACHE_HOME:-~/.cache}/trunkr/runs`, removed when the run ends, and without `--out` the report goes in a new folder in `trunkr/reports` beside it, so old reports never lengthen the list. The cache folder itself is denied too, wherever it is. When the cache folder can't be written (no HOME, or an unwritable one), the run directory falls back to `TMPDIR`. A checkout inside a crowded denied folder, such as a busy `/tmp`, makes Codex refuse to start and say to move it.
  
  The sandbox does **not** deny `.git/config`: git can't run without it. Instead, before launch, trunkr parses the config keys of the common git dir and `config.worktree`, using `git config --list` rather than a text search. It refuses to start the engine on `http.*.extraheader`, `credential.*`, `include.path`, `includeIf.*` or a URL with user info. A clean `persist-credentials: false` checkout passes, because checkout's `removeAuth()` strips these.
  - The sandboxed shell gets `GIT_NO_LAZY_FETCH=1`, `GIT_ATTR_SOURCE`, `GIT_CONFIG_GLOBAL=/dev/null`, `GIT_CONFIG_NOSYSTEM=1` and, in local mode, `GIT_DIR`, `GIT_INDEX_FILE` and `GIT_WORK_TREE` for the private directory, through `shell_environment_policy.set`, because `inherit="core"` drops them.
  - Codex, its bundled `bwrap` and `rg`, and git are installed in the run directory, outside the denied roots. Codex starts itself again inside bubblewrap and needs to read its own path.
  - On macOS, local mode uses Lakitu's real-git `PATH` fix, because the `/usr/bin/git` shim can't create its cache file in the sandbox. Boundary tests through the real launcher, with inert dummy credentials, check two things:
  - git reads (`log`, `show`, `diff`, `blame`) work inside the sandbox, in CI mode and in local mode, where the snapshot commit must be readable
  - a program from the checkout, if run, sees no key, no network and no credential file
  
  SECURITY.md notes that secrets already committed to history reachable from the reviewed commits stay readable through git. In local mode nothing else in the user's object store is reachable.
- **The Pi engine** (#23) runs each pass as one Pi session in RPC mode under Bun. It is the default engine since the bake-off; `TRUNKR_ENGINE=codex` selects the Codex engine, and any other value is refused. Pi comes from `TRUNKR_PI` (default: the tools directory), bubblewrap from `TRUNKR_BWRAP`, `bwrap` on `PATH` or the one bundled with Codex, and the verify model from `TRUNKR_VERIFY_MODEL` (default `claude-opus-5-5`, the bake-off's choice). The Codex engine uses `TRUNKR_MODEL` for all passes, so it refuses either Pi verifier setting. GPT models go through the Responses API with strict function calling; Claude models go through Anthropic Messages at the endpoint's root, with `supportsStrictTools: false`, because the report schema exceeds Anthropic's grammar size limit. Pi has no sandbox of its own, and its process holds the key, so:
  - Pi starts as `bun --no-env-file --config=/dev/null cli.js`, because it runs in the checkout, with `--no-builtin-tools`, no extensions, MCP, skills, prompt templates, themes or context files, `--no-approve` and `--offline`, a fresh `HOME`, and the key only in its environment through `models.json`'s `$TRUNKR_ENGINE_KEY`.
  - trunkr's extension (`src/pi/extension.ts`) registers the only tools: `read`, `ls`, `grep`, `find`, `bash` and `submit_output`, and blocks every other call. A startup handshake proves it loaded. A tool that isn't trunkr's and still runs kills the session.
  - `read` and `ls` run in Pi's process. A path is refused when written as a shortcut (`@`, `~`, a URL) or with an invisible or non-ASCII space; otherwise its real path must be in the checkout and outside every hidden path. The check runs when Pi accepts a call and again just before the read. `read` takes only regular files, opens them with `O_NOFOLLOW`, and returns at most 2000 lines or 50 KiB per call.
  - `bash` passes a quote-aware restricted shell parser twice (on accept and before running): a pipeline of allowlisted read-only commands whose literal arguments are checked, with no variables, substitutions, globs, redirections other than `2>/dev/null`, git global flags or flags that make git, rg, sort, uniq or file run a program or write a file.
  - `bash`, `grep` and `find` run in the platform's sandbox with no network, a read-only filesystem and an allowlisted environment. Both use the shared denied paths and also hide Pi's own folder. On Linux, bubblewrap unshares every namespace, gives the command its own `/proc` and clears its environment before setting the allowlist. On macOS, `/usr/bin/sandbox-exec` loads a generated Seatbelt profile with default deny. It permits reads outside the denied paths and writes to `/dev/null` for git and shell redirection. Commands can't inspect other processes, access their task ports or leave their process group. The supervisor stops the group when Pi exits or the command times out. The real git binary comes first on the command's `PATH` because the macOS shim needs to write a cache file. Output reaching the model is the last 50 KiB or 2000 lines.
  - `submit_output` takes the strict schema; Pi checks the arguments and the extension checks them again against the pipeline's schema. A model that stops without a valid submission is reminded twice, and three refused submissions end the session.
  - A failed model call fails the pass with Pi's own error, and a startup failure reports Pi's stderr. Preflight checks Pi's version, starts the platform's sandbox and runs one real session per model.
- **Walkthrough** (#42) runs in a fresh session with the verify model and effort. It uses the same sandbox, change, selection, policy rules and fenced PR text as review. The two sets of sessions cannot read each other's working files. Only the walkthrough receives `prompts/walkthrough.md`. It receives no findings and its strict schema accepts no findings. The review, verify and Pi system prompts and both finding schemas stay byte-identical to v0.0.5.
  - The model explains what changed and why in one or two plain sentences, using the description when available and avoiding praise. It groups files into at most eight rows with an area, paths and one sentence about the change. A flow across several parts can include a Mermaid flowchart of up to 12 nodes. Only simple identifiers, plain bracketed labels and arrows are allowed. Drop an unsafe diagram alone.
- **Pipeline**: `run(changeSource, config, engine, sink, clock)` does the following:
  1. engine preflight
  2. select files
  3. resolve rules
  4. render the prompt
  5. review and, in parallel, recheck previous open findings and start the walkthrough for PRs and PR replays
  6. verify and, in parallel, the same-problem check. It checks a repeated key (same path, category and normalized title) when any of `input`, `operation` or `consequence` differs and the gap between the two line ranges exceeds 15 lines. A missing start line counts as an infinite gap. A repeated key with identical problem text or a gap of at most 15 lines matches directly. For findings without a direct match, it also checks earlier findings within 15 lines in the same file and category. The model sees both findings but no decision about either. Unless it answers that they are the same, the new finding gets its own key and the earlier one stays. A missing or contradictory answer counts as different. If the session itself fails, the review fails, as with verify. Interaction reviews discard repeated keys and skip this check.
  7. format
  8. hand off to the sink

  - If the selector chose files and the review reports zero reviewed, discard that report and retry the review pass once within the original deadline. Reuse the same snapshot, rules and prompt. Recheck and walkthrough run only once. A second zero fails the review before verification.
  - The walkthrough has at most five minutes or half the remaining deadline, whichever is shorter. The pipeline takes only a result ready when the findings are done and cancels outstanding work without waiting. A failed, late or invalid walkthrough leaves the review, score and state intact. Local reviews and local range replays skip this pass.
  - `TRUNKR_TRY_FINDING_TIERS=1` enables the calibration prompts and schemas for review and replay. The review names the affected caller in `input` and records `frequency` as `common` for ordinary use, `plausible` for a realistic but less common setup, or `rare` for unusual configuration, platforms or inputs. For `performance`, `correctness`, `operations` and `tests`, a candidate's fix must demand a level of rigor already present in the rest of the repo. The proportionality check exempts `security`, `data` and `concurrency`.
  - The fifth verify check estimates frequency independently for the worth-fixing decision. After the earlier checks pass, trunkr assigns `note` to a `rare` low or medium finding outside `security`, `data` and `concurrency`. High and critical findings and the three exempt categories stay in the fix tier at every frequency. Judge concurrency at realistic load. Readers accept earlier reports and verdicts without a `frequency` field. The new prompts stay opt-in until Dhruv sees the held-out results.
  - Replay records for the gate include the active frequency-check setting. Earlier records without the setting count as baseline. Resuming a gate with a different setting is refused.
  
  The forge is held by the GitHub-backed change sources and sinks. LocalTree and TerminalSink need none. Fail-soft is a single top-level guard here: any error becomes a best-effort failed record in the sink, a redacted warning (redacting raw and base64-encoded secrets) and exit 0. The internal deadline lives here too.
- **Findings state**: stable finding keys (a hash of path, category and title), proximity matching (same path and category within 15 lines, confirmed by the same-problem check), statuses (open, fixed), and the render/parse round-trip of hidden state (`<!-- trunkr:state … -->` with `-->` escaped).
  - Each finding in `report.json` and the hidden state carries a `tier` of `fix` or `note`. Readers treat a missing tier as `fix` so older saved reports and summaries still work.
  - The confidence score is 5 with complete coverage and an empty fix tier. The worst open fix sets the score otherwise: low is 4, medium is 3, high is 2 and critical is 1. Incomplete coverage caps it at 3. Local output shows the open note count beside the score. The PR summary groups open notes with low fixes.
  - An implementing agent answers a note by its key with `filed <issue URL>` or `ignored: <one-line reason>`. A filed answer points to one issue in the reviewed repo with label `edge-case`. Keep follow-up issues out of the `ready-for-agent` queue. Subsequent reviews carry answers forward using the same key and proximity rules as recheck. An answered note stays in state and is skipped by recheck and omitted from open findings. If it later qualifies as a fix, it is reported under the same key.
  - Comment markers are fixed internal IDs (`trunkr:summary`, `trunkr:state`, `trunkr:finding`).
  - **State is accepted only from trunkr's own writes.** Check runs count if their check suite belongs to trunkr's App ID. Issues and comments count if authored by trunkr's identity (compared by the Bot's `databaseId`) and either never edited (GraphQL `editor` null) or last edited by trunkr. Anything else carrying the marker is ignored. PR state is then rebuilt from trunkr's own inline finding comments, and push state from the push record or the mirror.
  - **Rebased PRs** (#51). Every successful PR summary keeps the version 1 envelope and adds `patch_id` when computable (the pinned `ship-verdict:v1` SHA-256 fingerprint, using only the base tip’s Git attributes and isolated from local diff settings), `trunkr_version` (action ref or package version) and `config_digest` (SHA-256 of effective review settings, selection policy, rules, context and prompt files). Older summaries remain readable. Inline state stays unchanged.
    - The digest includes stacks, include and exclude patterns, and the paths and blob IDs of all root and nested `.gitignore` files the selector reads from the base tree. It excludes commit IDs, credentials, per-PR file selection and PR text. Editing the PR title or description alone does not prevent carry-forward on a pure rebase.
    - Scoped mode requires a dedicated GitHub App identity. With only `GITHUB_TOKEN`, run a full review because other workflows share the `github-actions[bot]` identity. Scoped mode assumes an immutable trunkr pin because a moving ref can keep the same version string.
    - With `scoped`, check the trusted previous summary before engine preflight. A rerun on the same head, a summary missing an inline finding, a missing field, different patch ID, missing object or comparison error requires full review. If necessary, fetch the previous head by validated SHA from this repository without checking it out.
    - In default or explicit `full` mode, drop fixed findings if the summary exceeds its comment budget. After a switch from `scoped`, read the summary and ignore `compact_fixed` and `incomplete_baseline`. Recover missing findings from trusted inline threads for normal key and proximity matching. A compact finding without a thread has no remaining detail to recover.
    - Only in `scoped` mode, when the summary would exceed its comment budget, replace fixed findings with `compact_fixed` entries containing only `key`, `status: "fixed"` and `path`. Each key must be unique across both lists. These entries count toward completeness, take precedence over stale inline comments and participate in the file comparison. Never recheck them or reopen them during an interaction. A full review can reopen an exact key. If the compact list still does not fit, preserve the non-fixed findings and set `incomplete_baseline: true`. The next scoped run requires a full review even if there are no inline comments.
    - Every completed full review requested in scoped mode records one `rebase_fallback` in the summary state. Ordinary full mode, carries and successful interactions omit it. The reasons are
      - `no-app` for a shared identity, `no-baseline` for no trusted prior state, or a review that left selected files unread (`partial: true` in its state, which then leaves out `config_digest` so the mark takes no extra room), `incomplete-baseline` for missing metadata or findings, and `same-head` for a rerun.
      - `patch-unavailable` or `config-unavailable` when the current fingerprint or configuration digest cannot be computed, and `patch-changed` for different fingerprints.
      - `fetch-failed` when the prior merge base cannot be recovered, `comparison-failed` for a failed tree comparison, and `import-scan-failed` when imports cannot be read or parsed. Ignore a leading shebang while preserving any initial byte order mark and the line ending.
      - `finding-file-changed` for a changed prior finding path before interaction, and `blob-mismatch` for a changed PR object before carry.
      - `delta-too-large` for either diff exceeding the interaction limits and `interaction-failed` for other errors preparing, running or validating the interaction.
    - For equal patches, compare the PR files with the changes between the previous and current merge bases. The triggers are `overlap` (shared paths or direct relative JS/TS imports, requires or re-exports either way), `docs` (either side changes Markdown including AGENTS.md or CLAUDE.md, `docs/**` or `.trunkr/**`, except `docs/spec.md`) and `trunkr` (version or digest changed). All three triggers request an interaction review. Record all applicable triggers in `rebase_triggers` on a full review, including a fallback.
    - With no triggers, require identical git objects for every PR path at both heads. Otherwise run a full review. Carry the findings and keys to the new head and base, with `review: "carried"` and `carried_from` set to the previous head SHA. Explain the carry in one line alongside the standard heading, alert and advisory footer. Update only the summary. Skip preflight and all model calls.
    - Before an interaction review, compare every previous finding’s file between the two heads. If any changed, run a full review and record `rebase_fallback: "finding-file-changed"` to explain why the previous anchors could not be reused.
    - For any trigger, use `prompts/interaction.md` with just the reasons, the selected PR diff and the relevant delta on main. Include shared and directly linked files and changed docs or policy from main. When the PR changes docs or policy or the `trunkr` trigger fires, also include all eligible code changes on main. Respect secret exclusions. Bound each diff to the review tool limits of 50 KiB and 2,000 lines. Use a full review if a diff exceeds either limit or cannot be built safely. Never truncate it.
    - Report only defects caused by combining the changes, including docs and code mismatches in either direction. With only `overlap`, discard candidates outside shared and directly linked PR paths before verification. With `docs` or `trunkr`, any selected PR path is eligible. With no eligible main delta, discard all candidates. Use the review engine, preflight, sandbox and report schema. Give verification the same main delta and triggers with `prompts/interaction-verify.md`. Require `new_in_change: "yes"` for the combined changes at every severity. Skip the walkthrough. A failed or invalid interaction, including zero coverage of a nonempty selection, falls back to full review within the original deadline.
    - Keep prior keys and statuses. On both carried and interaction runs apply live triage comments at delivery, including edits and deletions. Skip recheck during interaction reviews and discard repeated keys before verification. Add verified interaction findings without replacing a nearby finding or reposting an old one. New inline comments follow the usual eligibility rules.
    - An interaction summary keeps the standard confidence heading and alert and says `Interaction review after rebase: <triggers>; N new findings`. Its state has `review: "interaction"`, `carried_from` (previous head), `patch_id` and `scope`, for example `{"triggers":["overlap","docs"],"files":["guide.md","src/api.ts"]}`. The files are the paths in the supplied main delta.
  - **Opt-in PR triage** (`triage-state: true`, `TRUNKR_TRIAGE_STATE=true`). The summary and inline comments keep the version 1 envelope `<!-- trunkr:state {"version":1,"head":"…","base":"…","findings":[…]} -->`. The summary is the complete view for this PR. Check its posting identity, last editor and reviewed head before consuming it. A failed review can carry earlier state. If comment reads fail, the previous trusted snapshot keeps its original head and resolutions.
    - Each finding keeps its 12-character lowercase hexadecimal `key`, `path`, optional `start_line` and `end_line`, `severity`, `category`, `confidence`, `tier`, `title`, `input`, `operation`, `consequence` and optional `suggestion` and `frequency`. It gains `bucket`, computed by the same `actOn` rule as inline eligibility and `fix_count`. Only an `open`, `fix`-tier `high` or `critical` finding has `"bucket":"act"`. Every other finding has `"bucket":"consider"`.
    - `status` is `open`, `fixed`, `tracked` or `declined`. Only `fixed` carries `fixed_in` (full SHA). Both resolution statuses carry `resolved_by` (for example `{"login":"river","databaseId":21}`), `resolved_at` (GitHub's UTC last-edit or creation timestamp) and `comment_url` (the ordinary PR comment URL). Only `tracked` carries `issue` (positive integer) and only `declined` carries `reason` (nonempty single-line text). Switching off triage removes these extra fields and reopens resolutions. Legacy states remain readable.
    - A command occupies a whole line in an ordinary PR conversation comment, starting in column one. Use `trunkr: tracked <key> #<issue>` or `trunkr: decline <key> <reason>` exactly, with one or more spaces or tabs between tokens. The issue number is decimal without leading zeros. Trim surrounding whitespace from the argument. Only a verified issue in the same repo counts. A pull request, redirect or failed lookup (including 403 and 404) cannot resolve a finding. A one-line notice names the unverifiable reference. Unknown keys are ignored and noted in the summary.
    - Accept users only with `author_association` (GraphQL `authorAssociation`) of `OWNER`, `MEMBER` or `COLLABORATOR`. The only bot allowed is the configured trunkr App, matched by its verified `databaseId`. The shared GitHub Actions bot cannot resolve. A comment must be unedited or last edited by its own author, verified by ID. Commands grant no authority to supply hidden state.
    - Re-read live comments each run. Per key the latest valid command wins by last edit time (creation time if unedited), then higher comment ID, then later line. Deleting a command removes its effect. Resolutions appear with the resolver in a separate **Resolved findings** fold and leave the open counts, score, prompts and new inline review. Full reviews still recheck the underlying findings at the next head, without resolution data. A finding found fixed becomes `fixed` regardless of commands. A new finding cannot inherit a fixed key by proximity, including a key just confirmed fixed by recheck. An exact key match can still reopen a finding. Only a fix can trigger optional thread auto-resolution. All output remains advisory.
    - **Comment refresh** (opt-in caller). A completed triage summary adds a separate hidden `trunkr:refresh-v1` marker after the unchanged state envelope. Its base64 JSON preserves the display inputs for the same-head renderer, including coverage, file selection for links and counts, walkthrough, setup paths, inline placement keys, review details including recheck attribution, and notices. It excludes the PR description, git environment and checkout. Reserve space for the marker when deciding whether to compact fixed findings. If the marker still cannot fit, keep as much fixed history as fits without it, record `refresh_unavailable: "state-too-large"` in the summary state and show “Triage refresh is unavailable on this PR: the review state is too large” on its own line. A trusted summary with missing or unreadable refresh inputs gets an Actions warning and a step summary explaining the skip. Without a trusted summary, skip quietly. Both skips exit successfully and leave triage to a regular review.
    - Refresh checks the summary author and editor, rereads live commands and verifies issues through the same triage path as review. It skips unchanged resolutions and notices. A changed result uses the same-head review delta, inline eligibility saved from the reviewed diff and original review inputs. It edits only that summary after checking it is still trusted and unchanged and that the live same-repo head still matches the stored head. It never creates a comment, runs a model, rechecks findings or changes inline threads.
  - Every SHA in the state is validated.
  - Push-mode state prunes fixed findings after they are reported once. Open findings that don't fit in a record go to state parts (see the cursor algorithm), so a large backlog never stops the cursor from advancing. The issue display truncates with a count if needed.
- **Sinks**:
  - **PrSink:** one summary edited in place, one advisory `COMMENT` review of inline findings, fixed banners and optional thread resolution. Only open high and critical fixes go inline, anchored to changed lines. Every write is stamped with the reviewed head SHA, the head is checked before each write group, and writing stops once the head has moved.
    - The summary starts with `## trunkr review · Confidence 3/5` and a GitHub alert based on the worst open fix. Critical or high gives CAUTION, medium WARNING, low or notes alone NOTE, and no open findings TIP. Failed and stopped reviews give CAUTION with a reason and omit the score. Setup changes get a separate IMPORTANT alert. When there is previous state, a delta line links the previous commit and counts new, still open and newly fixed findings.
    - After the alerts and delta, **What this PR does.** stays visible. A Walkthrough fold shows the area count and a table of Area, Files and What changed, with up to three linked code paths per row and a +n more count. Only selected paths get links, pinned to the reviewed head or the merge base for deletions. A fenced Mermaid diagram follows when present. A missing walkthrough gets one line in Review details instead.
    - The findings table lists fixes worst first, with a literal emoji and severity label, a **new** prefix for new findings since the previous review, the title, category and a line link pinned to the reviewed head. A second table folds low fixes and notes together. Each finding without an inline thread gets a fold with **When.**, **What happens.**, **Why it matters.** and an optional **Suggested fix.** Unanchored high and critical fixes say *outside the diff*.
    - Inline comments use the same fields under a severity, category, certainty and title heading, with the suggestion in a TIP. They include an individual agent prompt and a short reviewed SHA. A fixed banner names the seven-character fix SHA, original severity and title, then folds the original finding with a plain suggestion. The summary's fixed list gives title, location link and fix SHA, expanded only when nothing remains open.
    - The summary folds a numbered agent prompt for all open findings, then Files and Review details. Files groups paths with findings by count and worst mark, counts the other reviewed files and gives exclusions, unreviewed files and context limits. Review details gives short head and base SHAs, engine and model, coverage and verify drops, then input, cached and output tokens by pass (Recheck, Review, Walkthrough, Verify). An advisory footer repeats the short SHAs.
    - Escape model fields individually and guard mentions. Keep the hidden markers and state compatible with earlier comments. To fit 65,536 characters, preserve open state and remove whole sections starting with the Walkthrough fold, Files, the agent prompt and outside-the-diff explanations, in that order. Never split a tag.
  - **PushSink:** each attempt creates its attempt record on the chunk's start commit. On success, trunkr writes any state parts, then creates the checkpoint record on the chunk's head in one call that carries the record in `output.text` and sets its `external_id`. That single write advances the cursor. The attempt record is then completed as `succeeded`.
    - **Introducing commit.** Run `git blame` on the finding’s line span at the reviewed head. Count only first-parent commits in `base..head` that descend from the base, using the same two walks as chunk selection. The newest by ancestry is the last change that could have produced the flagged state. With no such commit or no line numbers, store `introduced: null` and show “introduced in `base7..head7`”. Keep the finding in the issue and preserve its original attribution across rechecks.
    - **Annotations.** A path and start line qualify a finding regardless of attribution. At most 50 annotations, sent in the create call of a separate findings check run (`trunkr:v1:findings:<sha>`) on the checkpoint commit, because GitHub appends annotations on every update. The issue lists the rest. Before any create, trunkr looks the `external_id` up, and after an ambiguous error it looks again before retrying, so retries never duplicate a record or an annotation.
    - Then, on every run including no-op runs, trunkr re-renders the open-findings issue from the cursor's checkpoint. It finds the issue by label and author with `state=all`, reopens or recreates it as needed, and refreshes the mirror.
    - A failed issue update loses nothing: the next run repairs it, and the lookup walk finds the checkpoint however far behind the mirror is.
  - **TerminalSink:** printed findings plus `report.json` and `summary.md`. Notes follow fixes, with severity ordering within each tier. The terminal labels each note and the local summary shows its full text. A completed PR replay previews the summary and inline comments against the frozen diff, followed by snapshot provenance. When the open state exceeds the comment limit it explains why and keeps the full local review. A saved engine can supply an optional `walkthrough.json` alongside its report and verdicts.
    - `trunkr answer <report-dir> <key> filed <issue-url>` or `trunkr answer <report-dir> <key> ignored <reason>` writes the answer under `note-answers/<head>/` in the chosen report directory. The implementing agent files and labels the issue. The command records the URL supplied by the agent. Each note has its own file. An identical retry succeeds. An answer that conflicts with a recorded answer fails.
    - `trunkr review --previous <report-dir>` reads that directory's summary and answers. It copies the answers into its new hidden state for the next review. Use a different output directory. The report gives the number of open high and critical fix-tier findings as `fix_count`, with `null` for a stopped or failed review. The local output prints the findings to act on, then that count as `N to act on.`, then the open medium and low fixes and notes under `To consider:`, left out when empty. Local `summary.md` keeps the same two plain groups as the terminal. An agent loop acts only on the `fix_count` findings.
- **Forge**: a GitHub REST and GraphQL client, plus an in-memory fake for tests (ported from Lakitu's dry-run client).
- **Evidence** (M4–M5): EvidencePlan (which commands, which changed lines or functions), EvidenceRunner (runs in a job with no secrets and writes a JSON artifact), and EvidenceReader (the review job reads the artifact as untrusted data and turns entries into leads for the review and verify passes).
  - The artifact is validated against the expected run ID and SHA, and its size is bounded.
  - In M5, tests written by the model need three jobs: generate tests (holds the model key, runs no repo code), run evidence (no secrets, fresh runner), then verify and publish (holds the key, reads the evidence artifact as data).

### Workflows and trust boundary
- **Five reusable workflows.** `review-pr` and `review-push` use the review action. `refresh-triage` and `verify-post` each use a Bun-only action. `verify-run` uses the pinned config action before running the default branch’s command.
  - They are split because a caller must grant the union of every job's permissions in a called workflow, even for skipped jobs.
  - The caller owns the trigger events. The examples ship `pull_request` with `opened`, `ready_for_review` and `review_requested` (adding `synchronize` is a one-line change), and, for push mode, `push` to the default branch plus `workflow_dispatch` with Boolean `enroll` and `reset` inputs forwarded to `review-push`.
  - Never `pull_request_target`.
- **Eligibility is split by event:**
  - `review-pr` runs only when:
    - the head repo exists and equals the base repo
    - neither the PR author nor the event sender (`github.event.sender.type`) is a bot
    - the PR is not a draft, unless opted in
    - `vars.TRUNKR_ENABLED != 'false'`
  - `review-push` runs for a push to the default branch that isn't a branch deletion, or for a `workflow_dispatch` on the default branch (enrolment with `enroll: true`, or a manual resume), when the event sender is not a bot and `vars.TRUNKR_ENABLED != 'false'`. The push payload's `pusher` has no type field, so the check uses the sender. Push and dispatch runs share the serialized concurrency group.
  - `refresh-triage` runs on the default branch for a caller’s `issue_comment` events when `TRUNKR_ENABLED` is not false. A read-only job checks the PR and comment before the App key is used. A creation requires a valid command line. Edits and deletions can remove the last command. The commenter must be a trusted user or the configured App, whose public slug identifies its bot for the ID check. The summary itself cannot trigger a refresh. The live head and base repositories must both match the caller. No checkout, Tailscale or model credentials are involved.
  - Eligibility tests use real-shaped event payloads.
- **Opt-in PR verification** (#47) uses two callers. `TRUNKR_ENABLED=false` pauses both.
  - GitHub can reuse a merge commit’s caller after a PR changes target, and several PRs can share a head. The caller cannot supply the command or paths. The default branch’s `.trunkr/config.json` holds `verify.command` (required Bash string), `verify.setupPaths` and `verify.evidencePaths` (optional arrays of repository-relative globs).
  - `verify-run` accepts only same-repo `pull_request` events targeting the default branch. On a fresh runner it checks out that branch first. A pinned trunkr action records the commit B and reads its config, failing on a missing or invalid config. The job then checks out the PR head. The timed `Run verify command (base <B>)` step receives the command through the environment and runs Bash with error and pipeline failure checks.
  - Even on failure the job attempts to upload `trunkr-verify-evidence` with root `evidence.json` and optional evidence files. The manifest records head, B, command, exit code, times and up to 64 KiB of log output. Staging allows 7 MiB including overhead. The reader limits the ZIP to 8 MiB and the manifest to 256 KiB.
  - `verify-post` runs on the default branch for a completed `workflow_run`. It accepts success or failure from the configured PR workflow path in this repository. Exactly one open same-repo PR must still have that head and target the default branch. Recheck that match immediately before posting. An unexpected App slug fails the job.
  - Read the caller at the live default tip T. Its sole job must pin `dhruvkelawala/trunkr/.github/workflows/verify-run.yml`. GitHub must report only that workflow for the matching run attempt, with the same full SHA or exact immutable release tag ref. Require a single job on the attempt and on the original run, and exactly one command step bearing B. Use git objects to compare `.github/**`, `.trunkr/**` and T’s setup globs between B and T and between T and the head. Recompute if T moves.
  - Require exactly one job label on the judged attempt. It must match the live caller’s `with.runs-on` string (default `ubuntu-latest`). Accept a literal label or exactly `${{ vars.TRUNKR_RUNS_ON || 'ubuntu-latest' }}` with optional whitespace between expression tokens. For this expression, use the `TRUNKR_RUNS_ON` variable (repository or organization) or `ubuntu-latest` when empty or unset. Reject all other expressions.
  - PASS means trunkr’s pinned workflow ran the default branch’s command on this head with matching runner labels and protected files, and GitHub recorded success for both the command step and job. Require one valid evidence artifact bound to the run ID, head and GitHub digest. Its contents are untrusted display data. Runner state can vary and a PR can weaken its own tests, so PASS cannot prove correctness.
  - The App posts the check (default `trunkr verify`) and a `ship-verdict:v1` comment. A repeated verdict for the same head, base and patch skips the duplicate comment. The App key is a repository secret under the same trusted-writer model as review.
- **Where things come from:** the prompt and rule packs come from the trunkr ref the caller pins. Repo config, context, agent docs and selection policy come from the policy commit.
  - Because the caller workflow itself comes from the change (see the trust model), the summary flags any change to the caller workflow, and the selector reviews it under the agent-instructions rule.
  - SECURITY.md states exactly which guarantees hold against which party.
- **Checkout:**
  - always `persist-credentials: false`, so no token lands in `.git/config` for the sandbox to read
  - `fetch-depth: 0` with **no** partial-clone filter. A blobless clone would need to fetch blobs lazily, which fails once checkout credentials are removed and inside the networkless sandbox; three council members reproduced the failure.
  - the Boat canary measured trunkr's full checkout time and disk use on `boat-small`. Repo A's full checkout measurement is still pending.
  - a workflow test enforces `persist-credentials: false` and no filter
  - a boundary test runs the pipeline with the remote unreachable
- **No cache in a job that holds credentials.** No `actions/cache` and no caching setup action restores anything there. A workflow test enforces this.
- **Concurrency:**
  - PR mode: one group per repo and PR. A review cancels in-progress work. A triage refresh joins the same group without cancelling a running review.
  - Verification posts serialize by repository and head SHA without cancelling a running post.
  - Push mode: one group per repo and branch, without cancel-in-progress. GitHub then keeps one run going and only the newest waiting, so bursts coalesce and running reviews finish.
- **Job permissions:**
  - `review-pr`: `contents: read`, `pull-requests: write`, `id-token: write`
  - `review-push`: `contents: read`, `checks: write`, `issues: write`, `id-token: write`
  - `refresh-triage`: `contents: read`, `pull-requests: write`, `issues: read`. Eligibility uses only `contents: read` and `pull-requests: read`.
  - `verify-run` has only `contents: read`. It has no secrets, App token, tailnet or cache.
  - `verify-post` has `actions: read` and `contents: read`. Its App token has only `pull-requests: write` and `checks: write`.

  With an App, the installation token is minted with `actions/create-github-app-token`, scoped to this repo and these permissions only, and revoked at job end.
- **Thread auto-resolve** needs Contents: write (GitHub requires it for `resolveReviewThread`), so it is opt-in and documented as a privilege increase. It is only offered with an App token.
- **Evidence jobs (M4+):**
  - `contents: read` only, a fresh runner, no secrets, no tailnet, no App token and no cache
  - an artifact validated against the run ID and SHA is the only path into a job that holds credentials
- **Tailscale is optional.** It joins through workload identity federation (client ID plus audience, no secret) and tags the node `tag:trunkr-ci`.
  - Tailscale's custom claim rules map each claim to one pattern with `*` wildcards and no alternatives, so one identity can't admit exactly `push` and `workflow_dispatch`. There is one federated identity per repo and workflow, and none binds `event_name`:
    - Each subject starts with the repo's own `sub_claim_prefix` (`gh api repos/<owner>/<repo>/actions/oidc/customization/sub`), written `<prefix>` below. A repo with immutable subject claims has a prefix holding the owner and repo IDs, such as `repo:dhruvkelawala@50968441/trunkr@1480752982`; a repo without them has `repo:<owner>/<repo>` (https://github.blog/changelog/2026-04-23-immutable-subject-claims-for-github-actions-oidc-tokens/). Checked on 2026-12-08: three of Dhruv's four repos use immutable subjects. Renaming a repo changes its prefix, so its identities need the new one.
    - `review-pr`: subject `<prefix>:pull_request` and `job_workflow_ref` matching `dhruvkelawala/trunkr/.github/workflows/review-pr.yml@*`
    - `review-push`: subject `<prefix>:ref:refs/heads/<default>` (the subject for both a push and a dispatch on the default branch) and `job_workflow_ref` matching `…/review-push.yml@*`
    - the Boat canary (M2 setup, step 1): trunkr's subject `<prefix>:ref:refs/heads/main` and `job_workflow_ref` matching `dhruvkelawala/trunkr/.github/workflows/boat-canary.yml@*`, through the variables `TRUNKR_TS_CANARY_CLIENT_ID` and `TRUNKR_TS_CANARY_AUDIENCE`
    - each workflow's eligibility check, which runs before Tailscale connects, admits only its own events
  - The `@*` wildcard means trunkr upgrades need no console edit. The cost is trusting any ref of the trunkr repo, which only Dhruv writes to. The subject still names the calling repo and its branch, so a commit from a fork of trunkr can't join from anywhere else.
  - Council members checked Tailscale's documented wildcard claim matching. The live M2 federation check is still pending.
  - The tailnet policy grants the tag only the endpoint's port.
- **Advisory always.** Review checks are never required. A repo may require the verify check.
- **Self-reference.** A reusable workflow can't pin its own repo's action by its own commit. Each release updates the reusable workflows that call composite actions to use that same tag. CI checks every self-reference. M2 uses pre-release tags (`v0.0.x`). Immutable releases are turned on for trunkr. This was checked on 2026-12-09: `gh api repos/dhruvkelawala/trunkr/immutable-releases` returned `enabled: true`. A published release's tag therefore can't be moved under a caller. The setting covers only releases published after it is on. The first `v0.0.1` was published before Dhruv turned it on, so it was deleted and republished at the same commit (`6d1210c`), and the release now shows `immutable: true`.

### Inputs and secrets (names use the TRUNKR_ prefix)
- Inputs:
  - `model`, required for reviews only, and `model-url`, required there unless the secret of the same name is set
  - `verify-model` (Pi only, empty defaults to `claude-opus-5-5`) and `verify-fallback-model` (Pi only, empty disables fallback). Only a verifier preflight outage (HTTP 429 or 503, explicit quota or capacity exhaustion, or `target_unavailable`) permits a switch after the backup passes preflight. Authentication, unknown models and mid-run failures never trigger a switch. Verification, rechecks and walkthroughs share the selection. Reports and state record the selected verifier, and review and job summaries disclose any switch. Calibration runs require a fixed verifier.
  - `review-fallback-model` (Pi only, empty disables it) and `review-fallback-effort` (empty uses `effort`), decided by Dhruv on 2026-12-22. trunkr switches the review pass at most once per run:
    - at preflight, for the same outages as the verifier, after the fallback passes the same probe;
    - mid-run, when the session leaves no report because the model's safety filter refused, the model call failed, or the model stopped without submitting. A fallback that preflight didn't try gets the same probe first. If it fails, the review fails as `infra`, never as this change's invalid output.
    - Authentication and permission errors, unknown models, forbidden tools, three rejected submissions, and trunkr's own deadline or cancellation never switch. A safety refusal counts as one whatever its HTTP status.
    - The fallback redoes the whole review within the original deadline. Reports and state record `review_fallback` and the model that reviewed, and every summary discloses the switch, including a carried review's. If the fallback also fails, the review fails.
    - The reviewer's stated context limits always appear in the summary, even when it read every file. An omission the reviewer does not state is undetectable.
  - `effort` (default `xhigh`) and `verify-effort` (default `medium`)
  - `runs-on` (default `ubuntu-latest`)
  - `enroll` and `reset` (default false; `review-push` only)
  - `review-drafts` (default false)
  - `rebase-review` (`full` by default, or `scoped`, PR only) maps to `TRUNKR_REBASE_REVIEW`. Only `scoped` enables carry-forward and interaction review.
  - `dry-run` (default false for `review-pr`). It writes the proposed summary and inline comments to the Actions step summary without changing the pull request.
    - `review-pr --dry-run` prints one `trunkr: dry-run ` line followed by JSON. `head` is the validated event SHA or `null` before a target is accepted. Only a review that covered files and wrote its preview reports `status: "complete"`. It reports `reviewed_files`, open findings by tier (`fixes` and `notes`), and the number of proposed `inline_comments`. Counts are `null` for `skipped` (ineligible event or no fresh review), `stopped` (the live PR became ineligible) or `failed` (including delivery errors). A missing line gives no evidence of completion.
  - `resolve-threads` (default false)
  - `triage-state` (default false, PR only). When enabled with an App, the minted token requests `permission-issues: read` to [verify tracked issues](https://docs.github.com/en/rest/issues/issues#get-an-issue). The job permissions stay unchanged. With only `GITHUB_TOKEN`, private issues may be unverifiable and the finding stays open. With the input off, no additional permissions are requested and state and comments retain their original bytes.
  - `timeout-minutes` (default 60)
  - `app-client-id`, `app-slug` (paired with the client ID for refresh), `ts-client-id` and `ts-audience`, all optional
- Secrets: `model-key` (required for reviews only), `app-private-key` (required when using an App) and `model-url` (optional, wins over the input). GitHub prints inputs in the run log, so a private endpoint goes in the secret. The workflow masks its host on its own too, and trunkr hides both in everything it posts, because GitHub masks only the log. A host shorter than six characters is left alone in posts, because it would match ordinary text.
- Dhruv's repos:
  - Variables: `TRUNKR_MODEL`, `TRUNKR_RUNS_ON=boat-small`, `TRUNKR_ENABLED`, `TRUNKR_APP_CLIENT_ID`, `TRUNKR_APP_SLUG` (for refresh with an App, without the `[bot]` suffix), `TRUNKR_PUSH_ENROLLED` (set only by `trunkr enroll`), and a Tailscale client ID and audience per workflow: `TRUNKR_TS_PR_CLIENT_ID`/`TRUNKR_TS_PR_AUDIENCE` and `TRUNKR_TS_PUSH_CLIENT_ID`/`TRUNKR_TS_PUSH_AUDIENCE`.
  - Secrets: `TRUNKR_MODEL_URL` (the Mini's tailnet HTTPS name on port 8445, `/v1`; a variable until 2026-12-28), `TRUNKR_MODEL_KEY` (a per-repo CLIProxyAPI client-profile key, not limited by provider; see M2 setup step 4) and `TRUNKR_APP_PRIVATE_KEY`.

### M2 setup and prerequisites (split between Dhruv and the agent)
1. **Boat canary, the first M2 task.** The [manual workflow](../.github/workflows/boat-canary.yml) runs on `boat-small`. If a sandbox can't start on Boat, Dhruv decides whether to use `ubuntu-latest` for the review job.
   - The 2026-12-07 canary passed in 33 seconds. The full checkout of private trunkr took 1.397 seconds and used 2,236 KiB, including 808 KiB in `.git`. [Boat canary run](https://github.com/dhruvkelawala/trunkr/actions/runs/47905701086)
   - Pinned Codex 0.173.0 and Pi 1.7.0 installed in about 10.4 and 0.7 seconds, respectively. The user namespace setting `kernel.apparmor_restrict_unprivileged_userns` was already `0`, and Lakitu's `check-sandbox` probe passed in under a second.
   - `git log`, `git show`, `git diff` and `git blame` passed in both sandboxes, taking about 0.9 seconds in Codex and 1.2 seconds in Pi with Codex's bundled bubblewrap.
   - The real review skipped because `TRUNKR_MODEL_URL` and `TRUNKR_MODEL_KEY` were missing.
   - The 2026-12-08 canary, after steps 3 and 4, passed in about 2 minutes 10 seconds. [Boat canary run](https://github.com/dhruvkelawala/trunkr/actions/runs/48140207284)
     - The runner joined the tailnet as `tag:trunkr-ci`, saw the Mini as a peer, and got an answer to `tailscale ping`.
     - Port 8445 was open. Port 443 on the Mini timed out, so the tailnet policy blocks it.
     - The model list returned 401 with no key and with a wrong key. The root path and both management API paths returned 404.
     - Pi's live preflight checked `gpt-6.2-sol` and `claude-opus-5-5`, and a real review with the default engine completed with at least one file reviewed.
2. **Private workflow sharing.** While the trunkr repo is private, set `actions/permissions/access` to `user`, so Dhruv's other private repos can call its workflows. Personal repos default to `none`. A public repo can't call a private repo's workflows at all.
2a. **Retention.** Raise Actions retention to 400 days on each enrolled repo, so the check runs holding push records outlive long pauses.
2b. **Enrolment.** After 2a, once everything above works, run `trunkr enroll` on repo D. It sets `TRUNKR_PUSH_ENROLLED` and dispatches `review-push` with `enroll: true`.
3. **Dhruv does these in the Tailscale console:**
   - tailnet policy: `tagOwners` plus a grant from `tag:trunkr-ci` to the Mini on port 8445 only
   - one federated identity per repo and workflow (PR mode, push mode), with the claim rules above
4. **The agent does these, showing each change first and verifying it after:**
   - `tailscale serve` on port 8445 to CLIProxyAPI's `127.0.0.1:8317`
   - one CLIProxyAPI client profile and key per repo. A key isn't limited by provider: every profile sets Codex, Claude and Antigravity to `automatic`, and the CI keys share the same account pool as Dhruv's own clients.
     - Why: the Mini's CLIProxyAPI build (sumo-v8.0.79-20261123.1) has only the `automatic` and `only` modes. `only` pins a provider to one account, and a profile that leaves out Antigravity gets `automatic` filled in. No setting blocks one provider for a key, and no setting limits a key to certain models. On 2026-12-08 Dhruv accepted this, because port 8445 is served only inside the tailnet, so a key leaked from GitHub is useless without a tailnet device. CI nodes join as `tag:trunkr-ci`, which the policy grants port 8445 on the Mini and nothing else. This doesn't limit which of Dhruv's own devices reach 8445.
     - The proxy accepts a profile key only after the raw key is in its `access.api-keys` list.
   - the repo secrets and variables, through `gh`
   - Done on 2026-12-08:
     - `tailscale serve` exposes only `/v1` on 8445, because requests arriving through serve look local to CLIProxyAPI. Through serve, `/v1/models` with no key or a wrong key returns 401. The root path and the management API return 404.
     - The four profiles and keys exist. Each key file on the Mini is mode 600.
     - `TRUNKR_MODEL_KEY` and `TRUNKR_MODEL_URL` are set on trunkr, repo A, repo B and repo D. Each key was piped from its file and never printed.

### Licensing
- Apache-2.0.
- `NOTICE` credits Argent Labs for the ported Lakitu code (with permission) and Alibaba's open-code-review for any ported selection tables.
- Never ported from Lakitu: the token service, sign-in, broker, Jira follow-up, bench data and the Lakitu avatar.

### Naming
- The name is `trunkr` everywhere: the repo, the directory (`~/code/trunkr`), the CLI, the config directory (`.trunkr/`), comment markers and variable prefixes.
- GitHub App names are global, so the manifest suggests `trunkr-<owner>` for other users.

## Testing Decisions

- A good test drives behaviour through the pipeline's public entry point and checks what a user would see: what is posted, what is skipped, and what exit code and warning result. It doesn't assert internal calls. Tests use real git (temporary repos) and replace only the two external boundaries: the engine (a fake returning scripted reports and verdicts) and the forge (the in-memory GitHub).
- **Seams (confirmed by Dhruv).** The main seam is `Pipeline.run`, with a change source, engine and sink injected. The GitHub sources and sinks take the in-memory forge. The second seam is each sink's render/parse round-trip for state. Unit tests at a lower level are kept only where the logic is dense and pure: glob matching and rule precedence, diff-hunk anchoring, finding matching, the cursor algorithm's ancestry decisions, and the score.
- **Boundary tests** run the real launcher and the real workflow files, because pipeline tests can't prove credential isolation.
- Modules and what their tests protect:
  - **Pipeline:**
    - every fail-soft path (endpoint down, preflight refused, engine error, invalid JSON, zero files read, forge 5xx, deadline reached) exits 0 with a redacted warning, raw and base64, and a best-effort failed record
    - in PR mode, once the head has moved, nothing more is written
  - **PullRequest source:**
    - fork and bot skips, draft handling
    - rules and selection policy read from the base even when the head changes `.trunkr/`, `.gitignore` or the caller workflow
    - the change to the caller workflow is flagged
  - **PushRange source** (these tests span several runs, with a fake clock and a tip that moves between runs):
    - a push run on a branch that isn't enrolled does nothing; enrolment through `workflow_dispatch` writes the baseline on the tip
    - with `TRUNKR_PUSH_ENROLLED` set, expired check runs plus a deleted issue give "baseline lost"; `enroll: true` on a healthy repo changes nothing; `reset: true` records the jumped range as a skipped gap
    - runs cover the tip read at start even when queued events run out of order
    - a run with nothing new repairs the issue, and after recovery writes a fresh checkpoint
    - a `git pull` merge that puts the last tip on a second parent doesn't move the cursor back
    - a force-push where the checkpoint is an ancestor, amending `K` in `W–K` (cursor `W`) and in `W–B–K` (cursor `B`), a deep rewrite that needs the merge base, a candidate object missing from the clone, and "baseline lost"
    - an expired check run is recovered from the full mirror, findings included
    - a trunkr issue edited by a person gives "baseline lost", never "not enrolled"
    - a never-edited trunkr issue (`editor` null) is trusted
    - a check run from another app is ignored
    - a deadline failure halves the range on the next run, even after the tip moves by more than 200 commits
    - after the first half completes and the run crashes, the next run finishes the second half under the original policy commit
    - rewriting the unfinished tail starts a fresh plan, ignores failures on the abandoned tail and skips no replacement commit
    - after a `git pull` merge, no chunk ends at a commit that doesn't descend from the cursor, and the merge is one unit
    - a checkpoint whose mirror update failed is still found after 300 more commits land
    - a chunk that would start late is `deferred` and counts for nothing
    - a killed first-chunk attempt halves but never strikes
    - an endpoint that breaks the strict schema on every request gives `failed:infra`, not strikes, and so does a fallback model that fails its probe at a mid-review switch
    - open findings larger than 65,535 characters go to state parts, and a half-written generation is ignored
    - a retried create after an ambiguous error makes no duplicate record or annotation
    - repeated invalid output halves a multi-commit range
    - `failed:infra` never strikes or splits
    - a single commit with three strikes is `skipped` and keeps its range's policy commit
    - a failed run never advances the cursor
    - an attempt killed by the job timeout is identified from its attempt record on the cursor commit
  - **LocalTree source:**
    - staged, unstaged and untracked work is included; tracked deletions are included
    - a working-tree clean filter or line-ending attribute doesn't change the snapshot's bytes
    - untracked files are filtered by `origin/main`'s nested `.gitignore` files, local excludes, the secret table and the size cap, and a new folder of source files is walked file by file
    - an untracked or modified symlink to a dummy secret, inside or outside the repo, and a symlink to a directory are stored as links, with no target bytes in the snapshot
    - a staged dummy secret can't be read inside the sandbox through `git diff --cached`, `git show :<path>` or `git cat-file --batch-all-objects`
    - an unmerged index stops with "resolve conflicts first"
    - the user's `.git` is unchanged byte for byte, including with `core.splitIndex=true` and a `post-index-change` hook installed
    - review from a linked worktree works
    - the snapshot commit can be read inside the sandbox
    - rules and policy are taken from `origin/main`
    - the shim reviews the caller's repo, not trunkr's directory
  - **Replay source:** a snapshot uses only its frozen head, base and text, and records provenance for each. A file that exists only in a later commit can't be read from the sandbox. A base, inferred or given exactly, that already contains the head stops the replay with nothing to review.
  - **Selector:**
    - each reason a file is left out, renames and deletions
    - an exclusion added to `.gitignore` or `.trunkr/config.json` in the same change does not hide that change's files
    - secret paths are never selected
    - setup and policy paths, including deletions and `.gitignore`, are always selected
    - a `.gitattributes` that marks a source file binary or `-diff` doesn't hide it from the selector or from git inside the sandbox
  - **Rules:** first-match order across repo, packs and base; stack detection, including `.swift` with no Xcode project; a rules file that exists only on the head is ignored; setup and policy paths resolve to the agent-instructions rule.
  - **Engine (Codex launcher), as boundary tests with dummy credentials:**
    - network off and a read-only filesystem
    - the key absent from the shell environment
    - the sandbox can't read the runner home or root, the Docker socket, the tailscaled socket or excluded secret paths
    - git `log`, `show`, `diff` and `blame` work inside the sandbox, with `GIT_NO_LAZY_FETCH=1` and the remote unreachable
    - a program from the checkout, run inside the sandbox, sees no key, no network and no credential file
    - the engine refuses to start when `.git/config` holds a credential key, but doesn't refuse a branch whose name contains "credential"
    - Codex's own path, `bwrap` and `rg` can be read inside the sandbox
    - a disallowed event kills the run
    - strict schema conversion
    - preflight reports a refused or Responses-less endpoint, and one that rejects or breaks the real strict output schema
  - **Engine (Pi), as boundary tests with dummy credentials** (`test/pi-engine.test.ts`, `pi-sandbox.test.ts`, `pi-tools.test.ts`, `pi-shell.test.ts`): the Codex boundary tests above, through Pi's tools, plus a test for each hole #23 lists in the path check, the shell parser, the sandbox, the output format, the error reporting and the size limits, each seen failing without its fix.
  - **Launcher config:** a `.env` or a `bunfig.toml` with `preload`, placed in the checkout or in an evidence artifact, has no effect on trunkr. This is tested in CI mode, with the local `trunkr` shim run from inside the repo, and with the compiled binary.
  - **Findings state:** the render↔parse round-trip, escaping, key stability, proximity matching, the same-problem check (a different or unclear answer never passes on a key or decision), recheck verdict mapping (fixed only when the premise fails), state from a non-trunkr author ignored, fixed findings pruned under the size limit.
  - **Sinks:**
    - one summary and no duplicate inline findings across runs
    - the check-run conclusion is always neutral
    - more than 50 findings give 50 annotations and the rest in the issue
    - a run interrupted mid-attempt, then retried, ends with one checkpoint, and the earlier attempt is labelled superseded with conclusion `neutral`
    - a crash after the check run completes but before the issue update is repaired by the next run
    - the open-findings issue is updated in place, recreated after a person closes or deletes it, and rebuilt after a person edits it
  - **Workflows:**
    - every third-party `uses:` is pinned to a SHA
    - permissions are minimal for each workflow
    - `pull_request_target` never appears
    - every checkout has `persist-credentials: false`
    - no cache is restored in a job that holds credentials
    - evidence jobs reference no secrets
    - eligibility conditions are tested against real-shaped PR, push and `workflow_dispatch` payloads, including a bot sender on a human's PR
    - the self-reference tag matches
- **Prior art:** Lakitu's `node:test` suites (run-review end to end with the dry-run client, post-review head checks, codex-launch hardening, assemble-rules order, recheck mapping). These port to `bun:test`. A trial port took only mechanical changes: removing the `t` parameter so Bun doesn't treat it as a done callback, and replacing `t.after` with `afterAll`.
- **Go/no-go gate (M1).** This is a frozen, scored comparison with Codex code review.
  - **Corpus.** A manifest lists every snapshot at which Codex code review posted a review on repo A and repo B, including reviews that found nothing. Each entry has:
    - repo, PR, the review's `commit_id` and `submitted_at`
    - the base as it was then, with its provenance (exact, or inferred and how)
    - the PR title and body as they were then, from edit history, or "unavailable"
  - **Where the manifest lives.** It holds private PR text, so it is kept outside the trunkr repo, in `~/.trunkr-gate/` on omatron. trunkr commits only the manifest's schema, its sha256 and sanitized fixtures.
  - **Deciding cohort.** Only snapshots with an exact base and available text count towards the pass rule. Flagged snapshots are reported separately.
    - The saved GitHub events were saved on 2026-12-02 to `~/.trunkr-gate/events/` on omatron, with checksums: 15 Codex review events, 11 on repo B and 4 on repo A, and the push events on `main` around them. The Events API is losing older entries.
    - A review event's PR object shows the PR as it was later, not at the review, so its base SHA is not the review-time base (see "Facts this spec relies on").
    - A base is exact only when recorded data shows `main`'s tip at `submitted_at`: an unbroken chain of saved push events on `main` (each push's `before` is the previous push's `head`) covering that time. The base is that tip. A merge base computed afterwards is never exact either. Snapshots without recorded data are "inferred" and reported outside the deciding cohort.
    - The rule applies to every snapshot in the corpus, not only the saved review events. On the corpus frozen on 2026-12-02 (1,034 snapshots), 40 have an exact base and exact text and form the deciding cohort: 5 where Codex posted a review (5 Codex findings in all) and 35 completed reviews that posted nothing. Of the 15 saved review events, 5 are among them. 984 are inferred (934 have no saved push before the review and 50 fall in a gap in the push chain), and 10 are merged PRs Codex didn't review. With so few Codex findings, the gate is likely to report "inconclusive". This is stated in the report.
    - A completed review that posted nothing counts as a review that found nothing, even when the summary's `has_any_findings` flag is true. Across the 675 such reviews in the corpus, the flag is true only on PRs where Codex had already posted findings, so it points back to those findings, not to new ones held back:

      | `has_any_findings` | Codex posted earlier on the PR | Reviews |
      | --- | --- | --- |
      | false | no | 480 |
      | false | yes | 166 |
      | not recorded | no | 4 |
      | true | yes | 25 |
      | true | no | 0 |

    - The inferred cohort is too large to replay twice (984 snapshots). A seeded random sample of 40, split between the repos in proportion to the cohort, is frozen into the manifest with its seed and replayed twice, outside the pass rule. The whole inferred cohort is reported as counts.
    - Codex reviews that found nothing are read from the edit history of the PR's `codex-pull-request-review-summary` comment (`codex-review-state:v1` entries, with the state JSON nested under `code_review`).
  - **Freeze.** The corpus and the production prompt are frozen before any scoring run. Any tuning uses PRs outside the corpus.
  - **Runs.** trunkr replays each snapshot twice with the production settings (for the inferred cohort, each snapshot of its frozen sample). A failed replay counts as a run with no findings and is listed.
    - Each run records the inputs that decide its review besides the snapshot: the prompts' sha256, one sha256 over trunkr's source, rules and lockfile, Codex's version, and the engine (Codex, or Pi with its version and verify model). The report confirms every run recorded the same inputs, and records the prompts' sha256.
    - Each run's `report.json` records the tokens (`usage`) and the wall time in milliseconds (`timings`) of each pass.
    - The report lists each deciding snapshot whose exact base already contains its head, since its replay stops with nothing to review, and each one that couldn't be checked.
  - **Matching.** A trunkr finding is a candidate match for a Codex finding when it is in the same file within ±15 lines. The labellers record "same defect: yes or no" for each candidate pair.
    - **Caught** is credited only for a match at the same snapshot.
    - A Codex match at any snapshot of the same PR, earlier or later, stops a finding counting as extra. A trunkr finding that Codex reports only at a later snapshot is reported as "earlier than Codex", outside the pass rule. While labelling, the labellers also see each unmatched trunkr finding beside that PR's earlier Codex findings and mark "same defect as an earlier Codex finding", which covers lines that moved.
    - Findings from the two runs with the same finding key, or the same file and category within ±15 lines, are only **candidates** for being shared. The labellers confirm "same defect" for each, and each confirmed group is labelled once and counted once per snapshot in the pooled noise rate.
  - **Labels.** Every distinct finding from both tools is labelled real, not real or unsure, with the tool hidden and the order shuffled. Findings the two runs share are labelled once. "Unsure" counts as not real in the pass rule and is reported separately.
  - **Model labellers (decided by Dhruv on 2026-12-03).** Dhruv does not label. Two models from families other than the tools being compared answer the packet's questions instead: same defect, real / not real / unsure, and same as an earlier finding. Neither trunkr's review nor Codex code review grades itself, so no GPT or Codex-family model labels. The labellers are Claude Opus 5.5 and Gemini 4 Neon, each at high effort.
    - That held for the gate's run, when trunkr ran the Codex engine. With Pi as the default, trunkr's verify pass is Opus 5.5. Dhruv decided (2026-12-07) that later gate runs keep Opus 5.5 and Gemini 4 Neon as labellers and report each labeller's numbers alone beside the combined result.
    - They see only what the packet shows Dhruv: each finding under its opaque id, in the packet's shuffled order, with the code around its lines at the PR's head. They are not told which tool wrote it. They are reached only through the local CLIProxyAPI endpoint, and their prompts, replies and answers stay in `~/.trunkr-gate/`.
    - The steps run in the page's order. The pair answers are combined before labelling, so both labellers label the same groups.
    - "Same defect" (a pair, or an earlier finding) counts only when both say yes. A label they disagree on counts as "unsure". The report gives their agreement rate for each step beside the result.
    - Model labels are not ground truth. The pass rule, the 0.80 mark and "inconclusive: Dhruv decides from the numbers" are unchanged.
- **Pi engine bake-off (#23).** Three arms replay the go/no-go gate's frozen snapshots (deciding, the inferred sample, not reviewed) twice each at production settings, from one trunkr commit and in the same windows: the Pi engine with Codex review and an Opus 5.5 verify, the Pi engine with Codex for both passes, and the native Codex engine. Each run records the gate's inputs plus the tokens and wall time of each pass. `src/gonogo-bakeoff-cli.ts` judges and scores them; its data stays in `~/.trunkr-gate/bakeoff/`.
  - **Judges (decided by Dhruv on 2026-12-03).** Lakitu's final pair, Opus 5.5 at high and Astra (`gpt-6.2-astra`) at high, replace the go/no-go labellers here. Opus runs through the Claude CLI with Lakitu's read-only tools less `git grep` (its `-O` runs a program; the Grep tool searches instead), inside bubblewrap with a read-only filesystem and the home, the runtime folder and the checkout's secret files hidden; Astra runs in trunkr's Codex sandbox. Each works in a checkout of the snapshot.
  - **Blind check.** Per snapshot, each judge sees every arm's findings and Codex code review's, shuffled under opaque ids, plus Codex's findings on other commits of the PR that a match or an earlier question could name. It groups the findings by defect, labels each group real, not real or unsure, and names the findings on other commits that are the same defect. Those answers fill the gate's questions for each arm, and the gate's own scoring runs on them: a same-defect answer needs both judges, and a label they split on is unsure. The report gives the judges' agreement per step and each judge's numbers alone, since Opus is also arm A's verify model.
  - **Rubric.** Each judge rates every run's review 0 to 10 on Lakitu's five weighted measures. There is no list of later-fixed defects for this corpus, so coverage is against the defects the judge confirms. An arm's score averages its two runs (a failed run scores 0), then the judges, then the snapshots every judge rated.
  - **Default.** Pi becomes the default engine unless it is clearly worse than the native Codex engine on caught or noise. The bake-off reports the numbers; the switch is a separate change Dhruv approves.
  - **Result (2026-12-04).** All three arms ran from one commit, with 5 failed or stopped runs of 540 counted as runs with no findings. Caught (both judges): A 0.54, B 0.43, C 0.46. Noise: A 0.20, B 0.23, C 0.24, almost all from Opus, since Astra labels nearly every finding real. Rubric: A 7.60, B 7.85, C 7.64. Wall time per run: A 348 s, B 380 s, C 411 s. Neither Pi arm is clearly worse, and each judge alone ranks the arms the same on caught. There were only 14 real Codex findings, so the gaps are 1 to 2 findings per run. Dhruv chose arm A as the default.
  - **Metrics** (deciding cohort, same snapshots for both tools):
    - caught = real Codex findings matched by trunkr ÷ real Codex findings, as the mean over the two runs
    - extra = real trunkr findings with no Codex match on that PR, as the mean over the two runs
    - noise rate = findings labelled not real ÷ all findings, per tool, pooled over both runs for trunkr. A tool with zero findings has noise rate 0, and the report gives the counts.
    - "Acted on" (the line changed later) is reported as context only and plays no part in the pass rule.
  - **Pass:** caught ≥ 0.80, extra ≥ 1, and trunkr's noise rate ≤ Codex's. If fewer than 10 Codex findings in the deciding cohort are labelled real, the gate reports "inconclusive" with all the numbers above, and Dhruv decides go or no-go from those numbers. There is no automatic default either way. About 10 PRs that Codex didn't review are replayed and reported separately, outside the pass rule.
  - **Result (2026-12-03): inconclusive, and Dhruv decided GO.** Only 1 Codex finding in the deciding cohort was labelled real. From the reported numbers (on #10), Dhruv decided go.
- **Selector gate (M1).**
  - **Corpus:** frozen snapshots (SHAs) of the last 100 PRs of repo A and repo B and of repo D's recent push ranges.
  - **OCR setup:** a pinned OCR release binary with `OCR_HOME` set to a fresh, empty directory at an absolute path (an empty string falls back to `~/.opencodereview`) and a controlled checkout with no `.opencodereview`. It is given the same `rule.json` that trunkr's packs produce at each snapshot's policy commit, runs `ocr delegate preview` (range mode, no token ceiling) and `ocr delegate rule`, and both commands and their inputs are recorded in the manifest.
  - **What is compared:** the selected file set and the resolved rule for each file.
  - **Pass:**
    - zero files selected by OCR but left out by trunkr, and zero files selected by trunkr but not by OCR, apart from an enumerated list of approved deviations in each direction. Each deviation has a reason and an expected outcome. Two examples:
      - "policy files are read from the base, not the head"
      - "setup and policy paths are always selected" (OCR drops `.gitignore`)
    - zero secret-path inclusions
    - zero rule mismatches outside the approved list
  - **Fixtures (decided: keep).** OCR's default `**/fixtures/**` exclusion would drop a fixture file Codex commented on in repo A. trunkr keeps fixtures. This is an approved deviation: reason "fixture files carry real review findings", expected outcome "fixture paths selected by trunkr and not by OCR".
  - **A wider secret-path table (decided: keep, everywhere).** trunkr's one secret-path table also names key stores and credential files (`*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.jks`, `*.keystore`, `.git-credentials`, `credentials`, `credentials.json`). The selector, LocalTree's snapshot and the Codex sandbox all use it. This is an approved deviation: reason "trunkr's secret table names key stores and credential files beyond OCR's", expected outcome "those paths are left out by trunkr and may be selected by OCR".
  - **Case-sensitive rule matching (decided: keep).** OCR lowercases path and pattern before matching rules, so swift-ios's `**/*Tests/**` also claims lowercase `tests/` folders of other stacks. trunkr matches rule patterns as written. This is an approved deviation: reason "trunkr matches rule patterns with their case", expected outcome "files where trunkr's case-sensitive first match differs from OCR's, and matching without case gives exactly OCR's rule".
  - **Fallback:** if the gate isn't passed before M2, trunkr uses the OCR-on-synthetic-commit fallback, with Dhruv's OK.

## Out of Scope

- Blocking merges, approving, or requesting changes.
- A hosted service, shared App, or any server that holds users' keys.
- Chat Completions-only endpoints. That would need trunkr's own tool loop and sandbox, and is deferred.
- Engines other than Pi and Codex in v1.
- Pushing code or opening fix PRs. trunkr only reads and reports.
- Jira or other ticket follow-ups.
- Fuzzing. Swift mutation testing on Boat (Boat has no macOS runners).
- Making the repo public, a Marketplace listing, and an avatar. They come after M3.
- Changes to Pullfrog or Codex code review settings on Dhruv's repos, beyond an optional toggle after the go/no-go gate.
- ghoops for now. Most of its pushes are tens of thousands of lines of release-style updates. Where it is actually developed needs confirming first.
- **Follow-ups** (raised by the council, deferred):
  - a "protected control plane" mode that keeps credentials out of writers' reach (a separate protected repo running the privileged job), for repos with collaborators who aren't trusted
  - a Rust rule pack (repo D is about 27% Rust and is covered by the base pack until then)
  - a Python pack
  - replacing Codex's general shell in credentialed reviews with bounded, trusted read tools. Two members raised it in round 2, and all five accepted the rebuttal in round 3.

## Further Notes

- **Milestones:**
  - **M0:** scaffold the repo (LICENSE, NOTICE, brand, CI skeleton, SECURITY.md).
  - **M1:** core pipeline with the LocalTree and Replay sources; the launcher boundary tests; both gates (Codex review comparison, selector vs OCR).
  - **M2:** the Boat canary first; then PR mode on repo A and repo B, push mode on repo D, private workflow sharing, the Mini setup.
  - **M3:** ready for OSS but still private (README, App manifest, examples, the compiled binary, v0.1.0).
  - **M4:** evidence part 1, mutation testing on changed lines.
  - **M5:** evidence part 2, property and differential tests.
  - **Later:** stack-aware review, the trunk rule pack, going public.
- **Decisions settled** (Dhruv, 2026-12-02):
  - Next step: start M0 and M1 on omatron; no fifth council round first.
  - Go/no-go pass mark: caught ≥ 0.80, unchanged.
  - An "inconclusive" Codex gate: Dhruv decides from the reported numbers.
  - Fixtures: kept, as an approved selector deviation.
  - The wider secret-path table: kept everywhere (selector, LocalTree, snapshot and sandbox), as an approved selector deviation.
  - Rule matching: case-sensitive, as an approved selector deviation.
  - Replay: an exact `--base` that already contains the head stops with "nothing to review" and runs no review, as an inferred one does.
  - Repo: private `dhruvkelawala/trunkr`. Making it public still needs his OK.
- **Decisions settled** (Dhruv, 2026-12-03):
  - Go/no-go gate: inconclusive (1 real Codex finding in the deciding cohort). Go, decided from the reported numbers.
  - Labels: two model labellers in place of his blind labels (see "Model labellers").
  - Pi engine (#23): the scripted adversarial tests, which send every attack through the real Pi and the real bubblewrap, are the proof that a session can't read the key, reach the network or read denied paths. No live-model attack run is required: both providers' safety filters refuse one.
  - Pi engine bake-off: judged by Opus 5.5 high and Astra high, starting from Lakitu's calibrated bench. Pi becomes the default only after Dhruv has seen the numbers.
- **Decisions settled** (Dhruv, 2026-12-04):
  - Default engine: Pi with a Codex review and an Opus 5.5 verify (the bake-off's arm A), after he saw its numbers. Codex stays selectable.
- **Decisions settled** (Dhruv, 2026-12-07):
  - Bake-off: the judges' own confirmed defects stand as the coverage baseline, and its 5 failed or stopped runs count as runs with no findings.
  - Later go/no-go gate runs: labelled by Opus 5.5 and Gemini 4 Neon, with each labeller's numbers also shown alone.
  - Calibration (#31) comes first: `fix` and `note` tiers, notes answered by the implementing agent (`filed <issue URL>` with label `edge-case`, or `ignored: <reason>`) and never raised again once answered, frequency (`common`, `plausible`, `rare`) and proportionality checks, and a "worth fixing" verify question. `security`, `data` and `concurrency` findings never move down for being rare. Judges: Opus 5.5 and Gemini 4 Neon at high, each also reported alone. Budget: up to 15 hillclimb attempts, stopping after 3 in a row with no gain. Issue #31 holds the details.
    - The guardrail requires trunkr to keep every high or critical baseline defect both judges confirmed in the fix tier. The mean number of baseline defects caught per replay repetition, confirmed by both judges, may fall by at most one. The report gives the count for each repetition alongside both means.
  - M2's Boat test run (M2 setup, step 1) runs alongside #31. M2's posting work (#24) and the repo A and repo B rollout wait for #31.
  - The Pi engine's macOS sandbox (Seatbelt, #28) is built for v0.1. Its proof is the same scripted attack tests as bubblewrap, with no live-model attack run; they run on the Mac Mini in a throwaway folder, and nothing else on the Mini is installed or changed.
  - #17 waits until after v0.1.
  - v0.1 path: #31, the Boat test, M2 (posting, rollout, Mini setup), Seatbelt, M3 (README, App manifest, compiled binary, fork guard #16), then `v0.1.0`.
- **Decisions settled** (Dhruv, 2026-12-08), calibration (#31):
  - Snapshots a judge can't finish are left out of every judge's score, in the baseline, every hillclimb attempt and the final run; a snapshot that fails later is left out of that attempt and of the baseline it is compared with. Opus's score on all snapshots is also reported, marked as a side check.
  - Guardrail 2 counts caught as the gate and the bake-off do: Codex's real findings on the deciding snapshots that trunkr also found, judged by Opus and Neon. The candidate's mean count across repetitions must be at least the baseline's mean minus one. The report shows both means and each repetition's count.
  - "Worth fixing" counts only when Opus 5.5 (high) and Fable 5.2 (`claude-fable-5-2`, medium) both answer `yes`; that is fix-tier precision. Gemini 4 Neon stays a judge of whether a finding is real, beside Opus, and its worth-fixing answer is reported alone, as is each judge's. If Fable isn't served or fails on a large share, the work stops for Dhruv; no other model replaces it.
- **Decisions settled** (Dhruv, 2026-12-09), calibration (#31):
  - Fable judges only the findings Opus calls worth fixing, starting with attempt 2's judging. Opus judges each finding first, and Fable judges a finding only when Opus answered `yes`. Fix-tier precision needs both to say `yes`, so Fable's answer matters only there. The metric is unchanged, and Fable sessions drop by about two thirds, which cuts Claude usage.
    - A snapshot Fable can't finish is still left out. A snapshot with no Opus `yes` needs no Fable session, and isn't left out for lacking one.
    - Fable's own worth-fixing precision and the Opus–Fable agreement figure are no longer reported. The baseline's figures for them are baseline-only.
  - From attempt 3 on, each hillclimb attempt runs and judges its 40 tuning replays first. If Opus + Fable precision doesn't beat the best so far, the attempt counts as no gain, and its 80 deciding replays are skipped. If it gains, the deciding replays and both guardrails run as before. An attempt is kept only if it gains and passes both guardrails.
  - The hillclimb pauses after attempt 2, and resumes from its log when Dhruv says. Posting on repo A and repo B stays off until he has seen the final held-out numbers.
  - Guardrail 1 protects a severe fix-tier defect only when both baseline runs found it. A protected defect that is missing, or moved to a note, still fails the attempt.
    - The deciding set uses its two baseline runs. The tuning set gets a second baseline run of its 40 replays, with the baseline prompts and judging. This is the first step when the hillclimb resumes, before attempt 3. Until then, the scorer refuses to compare against a one-run baseline.
    - Why: a check of saved data found that the deciding baseline loses one severe defect against itself (in repo B), so guardrail 1 had been counting run-to-run noise. Allowing one loss per set was rejected. Attempt 1 lost a defect both baseline runs had found (in repo A), which is a real regression, and that allowance would have let it through.
    - Re-scored on the deciding set under the new rule, from saved data: attempt 1 still fails, because it misses that repo A defect, and attempt 2 passes. Attempt 2's tuning loss is protected only if the second tuning baseline run also finds it, so its verdict waits for that run. The original verdicts stay in the attempt log.
  - Attempt 3's prompt change targets severe defects being rated lower. "High and critical stay fixes" must not be escapable by rating a severe defect medium, as happened in attempt 1.
- **Pi reviewer instructions** (Dhruv, 2026-12-16):
  - Every Pi preflight, review and verify session passes trunkr's own `prompts/pi-system.md` through `--system-prompt`. This replaces Pi's general coding instructions and harness documentation. The pass prompts, tools, sandbox, schemas and effort settings stay the same.
  - The reviewer treats repository material, change descriptions, rules, findings and tool results as untrusted data. Inspection is read-only. Finish with exactly one valid `submit_output` call, explicit `null` for each omitted optional field and no trailing text.
  - The gate freezes the system prompt with the other prompt hashes. Keep earlier manifests and runs intact. For the new prompt, freeze a separate manifest over the same snapshots and replay both baseline repetitions and any candidates in fresh directories. Calibration requires matching system prompt hashes for baseline comparisons and `advance`. Two historical reports without that hash remain comparable to each other.
- **Decisions settled** (Dhruv, 2026-12-16), calibration (#31):
  - Use `--protocol screen` (the default) for the second baseline repetition, tuning and deciding. Opus alone decides whether each fix is worth fixing. This screening precision drives the tuning gain check. Re-score the baseline and any previous best under this protocol before comparing. Screening never asks Fable or reads its answers.
  - Opus and Neon still decide reality together. Both guardrails stand. Retain every severe fix confirmed across both baseline repetitions in the fix tier, and keep the mean number of real Codex defects caught on deciding snapshots within one of baseline or better. Apply the same snapshot exclusions on both sides. Keep the held-out set sealed.
  - Only confirm the surviving winner against baseline. For each side, finish Opus and Neon judging, including `--stage caught` on deciding snapshots, before `judge --protocol confirm` and `score --protocol confirm`. Confirm the baseline first and use its confirmation report as the winner's `--baseline`. Confirmation precision counts a fix only when both Opus and Fable say `yes`. Ask Fable only about that side's Opus-approved fixes on eligible snapshots. Skip notes, baseline examples shown for matching, and snapshots excluded by the baseline or either judging stage. No eligible fixes means no dispatch.
  - Keep `report-screen.json` and `report-confirm.json` separate and label each score with its protocol. Leave historical `report.json` files intact. Comparison requires matching protocols, and `advance` accepts only screening reports. Across scoring protocols, reuse a saved judge answer only for an exact session hash match, including the frozen range, blinded inputs and source mapping, judge settings, schema and instructions.
  - Before using a baseline or comparing tuning reports, verify the latest successful score against the current manifest, replay records, relevant judge sessions and any baseline it used. Starting a rescore invalidates the previous result for comparison, even if the rescore fails and the original inputs later return. Keep the previous report available for inspection.
  - Five consecutive failures across judges or on one judge route put that stage on hold across restarts. A Fable outage leaves screening available. Exclude isolated failures, but hold scoring if no usable snapshots remain or if every required Fable session failed. A run where Opus approved no fixes still needs no Fable answers.
  - The initial calibration window has **20 Fable dispatches total** across baseline and winner, all attempts, directories, workers and resumes. Each call to the Claude judge, including each retry, reserves one permanent slot under `~/.trunkr-calibration-31/` before it starts. Interrupted calls still count. Exact cache hits cost nothing. If another dispatch would exceed the limit or a reservation cannot be secured, pause for Dhruv. Leave the missing judgement pending so no partial confirmation can score. Never reset the budget automatically or substitute another judge.
- **Decisions settled** (Dhruv, 2026-12-17), calibration (#31):
  - The prompt hillclimb ends. Attempt 3 (finding tiers plus "rate severity from the consequence before frequency") screened at 36.6% Opus worth-fixing precision (26/71) against the v0.0.2 baseline's 37.5% (75/200), and moved one protected severe defect to a note. Three prompt changes in a row have not moved the worth-fixing share.
  - Why: trunkr's review and verify prompts are ported from Lakitu, and run on the same models. Lakitu works well because it is measured against the defects a team acted on, and because it handles noise in delivery (low findings only in the summary). It was never tuned for an Opus worth-fixing share, which Opus and Neon themselves agree on for only about half of the findings.
  - #31's pass mark becomes Lakitu's bench (ready-reviewer `bench/README.md`), per repository:
    1. **Real findings:** at least as many real findings as Codex on the same snapshots. Caught (guardrail 2) measures this.
    2. **Wrong rate:** Opus and Neon, judging blind, call at most 10% of trunkr's findings not real.
    3. **Live usefulness:** on repo C's live reviews, at least 60% of findings are fixed or judged useful, as tracked in that repository's pilot notes.
  - Opus worth-fixing precision is still reported beside the pass mark, as a side figure only.
  - Noise is handled in delivery. See PrSink and TerminalSink: only high and critical fix-tier findings go inline, get an individual agent prompt and count in `fix_count`.
  - `TRUNKR_TRY_FINDING_TIERS` stays off by default. The final held-out measurement runs on v0.0.2's default prompts under this pass mark.
- **Decisions settled** (Dhruv, 2026-12-28):
  - trunkr goes public before M3 is done, because a public repo can't call its workflows otherwise. This spec no longer names Dhruv's private repos (they are repo A to repo D), and earlier revisions stay in git history.
  - The model endpoint's address is a secret, not a variable.
- **Facts this spec relies on**, each checked on 2026-12-01/02:
  - The PR object in a saved `PullRequestReviewEvent` shows the PR as it was later, not at the review: its head differs from the review's `commit_id` in 14 of the 15 saved Codex review events, and its base reached `main` only after the review in 5 of them. An unbroken chain of saved push events gives the review-time tip of `main` for 5 of the 15. Checked on 2026-12-02.
  - Codex CLI accepts only `wire_api = "responses"` (openai/codex#41816, discussion #7782).
  - `resolveReviewThread` needs Contents: write (github/gh-aw#35726).
  - Boat runners are full Linux VMs. The $20 plan includes 200 starts a day. The 2026-12-07 M2 canary passed on `boat-small` with the user namespace restriction already disabled.
  - Codex's Linux sandbox needs `bwrap`, which only the `codex-package-*` asset bundles. Three council members confirmed this on rust-v0.172.0.
  - Bun loads `.env` from the current directory unless `--no-env-file` is passed, and `bun build` has `--no-compile-autoload-dotenv` and `--no-compile-autoload-bunfig`. Checked locally on Bun 1.4.4.
  - `oven-sh/setup-bun` caches by default (`no-cache: false`).
  - A partial clone (`filter: blob:none`) can't read historical blobs once checkout credentials are removed or inside the networkless sandbox. Three council members reproduced `could not fetch … from promisor remote`.
  - Denying `.git/config` makes every git command fail (`unable to access '.git/config'`). Two council members reproduced it.
  - Since 2026-10-01 GitHub deletes check runs once they pass the repo's Actions retention, which is 90 days on repo A, repo B and repo D.
  - Tailscale workload identity federation supports custom claim rules with `*` wildcards, one pattern per claim, so `job_workflow_ref` can be bound but one rule can't list two event names.
  - GitHub caps a check run's `output.text` at 65,535 characters and appends annotations on every update.
  - `git hash-object <path>` follows symlinks, and fails on a directory (`Unable to add (null) to database`); `git ls-files --others --directory` collapses every wholly untracked folder, not only ignored ones. Reproduced by several council members on git 2.54.
  - Writing a temporary `GIT_INDEX_FILE` can still create `sharedindex.*` in the real `.git` when `core.splitIndex` is on. Reproduced by two council members.
  - `git diff --text` doesn't override a `.gitattributes` `binary` marking in `--numstat`; `GIT_ATTR_SOURCE=<commit>` does. Checked locally on git 2.54.
  - GraphQL `Commit.history` has no first-parent option, so first-parent lists come from local `git rev-list --first-parent`.
  - GraphQL `editor` is null on issues and comments that were never edited, and `CheckRun` has no `editor` field. Check runs are attributed through their check suite's app.
  - Only GitHub Apps can create check runs, not user tokens.
  - Actions retention changes apply only to new objects, and public repos are capped at 90 days.
  - `actions/checkout` with `persist-credentials: false` removes the extraheader, `includeIf` entries and its credentials file (`removeAuth()`).
  - `tailscale/github-action` v4 supports workload identity federation.
  - Pullfrog has no diff-size limit and a 1-hour default timeout.
  - The `@alibaba-group/open-code-review` licence is Apache-2.0, and so are Codex CLI and Stryker; fast-check is MIT.
- **Name check (2026-12-02):** `trunkr` is free on npm, crates.io and Homebrew. Existing uses:
  - a GitHub org `trunkr`, unrelated (a growth/review platform with 2 repos)
  - `disintegrator/trunkr`, a small Herdr plugin for Worktrunk, in a nearby agent-tooling niche
  - Trunk.io, an established devtools company in the merge-queue and CI space
  
  None blocks a personal project. The last two matter if trunkr goes public.
- **Related:** argentlabs/ready-reviewer#15 makes Lakitu use a time limit instead of the changed-lines skip, matching this spec.
- **Seams:** confirmed by Dhruv on 2026-12-02. Revision 5 keeps them.
- **Council revision (round 1 → revision 2).** All five members failed revision 1. Accepted changes:
  1. **Trust model.** The model is stated plainly: writers are trusted, the caller workflow comes from the change, changes to setup files are flagged, and federation is bound to `job_workflow_ref`.
  2. **No untrusted runtime config.** `--no-env-file`, the current directory set outside the checkout, compile flags for the binary, no setup-bun cache, `persist-credentials: false`, and sandbox deny paths.
  3. **Selection policy from the base.** OCR is the comparison oracle only, because stock OCR reads `.gitignore` from the head and `.opencodereview` from the working tree.
  4. **Push mode rebuilt.** The cursor comes from trunkr's own check runs, enrolment writes a baseline, push mode doesn't cancel in-progress runs, stale runs do nothing, ancestry is checked on rewrites, the cursor advances only on completion, big ranges are chunked, and publication can be retried safely.
  5. **State.** Only trunkr's own identity is trusted, and the issue size is capped.
  6. **LocalTree** snapshots into a temporary commit.
  7. **Codex package asset** named.
  8. **Both gates** given frozen corpora and pass rules that can be computed.
  9. **Workflows** split by event, with private sharing and the Boat canary as M2 prerequisites.
  10. **Smaller corrections:** Engine `preflight()`, honest wording for best-effort and Node, a background pre-push hook, the default-trigger recheck caveat, deterministic introducing-commit attribution, Swift detection, and the M5 three-job graph.
- **Council revision (round 2 → revision 3).** All five members failed revision 2. Accepted changes:
  1. **Three regressions in revision 2 undone:**
     - no partial-clone filter
     - no `.git/config` deny; a credential check on `.git/config` replaces it
     - the strike rule now counts only failures the chunk itself caused, with chunks halved on a deadline
  2. **LocalTree** picks untracked files with `origin/main`'s ignore rules and secret table, and writes to a temporary object store.
  3. **Selector:** binary detection is trunkr's own, so `.gitattributes` can't hide files; setup and policy paths are always selected; the agent-instructions rule takes precedence.
  4. **Push mode:**
     - explicit enrolment
     - each run reads the tip at start
     - the push record in the check run's `output.text` is the authoritative store for findings
     - an issue mirror (trusted only if trunkr is creator and last editor) survives rewrites and check-run expiry
     - bounded GraphQL lookup with `filter=all`
     - "baseline lost" instead of silent re-enrolment
     - the policy commit is fixed per range
     - `skipped` is distinct from `complete`
     - every run repairs the issue
     - superseded attempts use `neutral`
     - 400-day retention in M2
  5. **Local `trunkr` shim** with `--no-env-file --config=/dev/null` from trunkr's own directory.
  6. **Gates:**
     - an exact-provenance deciding cohort
     - corpus and prompt frozen before scoring
     - aggregation defined for all three metrics
     - matching against earlier snapshots of the same PR
     - clean Codex reviews included
     - the manifest kept private
     - OCR fed the same `rule.json`, with commands recorded
     - the fixtures deviation flagged for Dhruv
  7. **Workflows:**
     - the bot check uses the event sender
     - a guard for a deleted head repo
     - a `job_workflow_ref` wildcard for the trunkr workflow path
     - `v0.0.x` pre-release tags and immutable releases
  8. **Wording:**
     - guarantee 2 now says code may run only inside the Codex sandbox, which has no network, no writes, no credential files and no key
     - guarantee 3 is scoped to a caller that actually calls trunkr
     - four change sources
     - "excluded secret paths"

  Rebutted: "disable Codex's general shell in credentialed reviews" (two members). Evidence:
  - The sandbox has no network and a read-only filesystem.
  - The endpoint key is held by Codex's parent process, outside the sandbox's PID namespace and environment. Two members confirmed `--unshare-pid` and a fresh environment.
  - Credential paths are denied.
  
  So a program the model runs there can read only what the model could already read. Revision 3 instead narrows guarantee 2 to say exactly that, and adds a boundary test that an executed checkout program sees no key, no network and no credential file. Replacing the shell with bounded read tools stays a follow-up.
- **Council revision (round 3 → revision 4).** All five members failed revision 3, at the end of the council's three rounds. Every member accepted the shell rebuttal, and each cleared most of their earlier blocking findings. Revision 4 takes in each remaining blocking finding (no council round has reviewed it yet):
  1. **Durable chunk state.** `:attempt` IDs, `failed:<cause>` records, halving across runs, late-started chunks never struck, splitting on repeated invalid output, and a skipped commit keeping its range's policy commit.
  2. **Cursor.** A first-parent list from local `git rev-list`, check runs queried by object ID with `checkType: ALL`, reconciliation between the window record and the mirror's checkpoint (fixing the `git pull` merge case), and "baseline lost" instead of "not enrolled" when a trunkr issue exists.
  3. **Mirror and recovery.** The mirror holds the full record, with continuation comments for overflow. Recovery renders findings from it, or shows a "findings state lost" notice.
  4. **Provenance fields that exist.** Check runs are attributed through their check suite's app. Issues and comments are trusted when written by trunkr and never edited or last edited by trunkr.
  5. **`workflow_dispatch`** for enrolment and resume, in eligibility, inputs, federation claims and tests. `trunkr enroll` triggers the workflow.
  6. **LocalTree.**
     - a temporary object store inside the run directory, passed to the selector and the sandbox
     - blobs written with `--no-filters`, deletions applied, and excluded staged secrets removed
     - untracked files listed with `--directory` and filtered by nested `origin/main` ignores
  7. **`.gitattributes`.** `GIT_ATTR_SOURCE=<policy>` everywhere, including the sandbox.
  8. **Sandbox environment and paths.** Variables are passed through `shell_environment_policy.set`, Codex, `bwrap`, `rg` and git are installed in the run directory, the macOS git fix is ported, and `.git/config` keys are parsed.
  9. **Replay isolation.** A fresh object store holding only the frozen histories.
  10. **Policy inputs.** The workflow `stacks` input is removed, and stack choice comes only from `.trunkr/config.json` at the policy commit.
  11. **Gates.**
      - caught credited only at the same snapshot
      - earlier-snapshot and moved-line matches stop a finding counting as extra
      - shared findings defined
      - exact base from the saved events, with a reconstruction rule for Dhruv to confirm
      - clean reviews read from comment edit history
      - OCR run with an empty `OCR_HOME` and compared in both directions
  12. **Smaller fixes.** The shim captures the repo path before `cd`, PR state can be rebuilt from inline comments, retention must be raised before enrolment, the change-source count is fixed, and story 22 now matches the algorithm.
- **Council revision (round 4 → revision 5).** Dhruv asked for a fourth round. All five members failed revision 4. Fable cleared all of its round-3 findings, and the others cleared most of theirs. GraphQL fields, `shell_environment_policy.set`, `GIT_ATTR_SOURCE` and the clean-review edit history were confirmed live. Revision 5 takes in each blocking finding (no council round has reviewed it yet):
  1. **LocalTree in a private git directory.** A local fetch brings only reachable objects, so staged secrets, stashes and dangling blobs never reach the sandbox. A standalone index means no split-index or hook writes to the user's `.git`. Each path is classified with `lstat`, so symlinks are stored as links and untracked folders are walked. An unmerged index stops the run. The sandbox denies the real git directory, which also covers linked worktrees.
  2. **Reconcile rule.** The candidates are `W`, `K` and `merge-base(K, T)`, kept if they are ancestors of `T`; the newest wins, or the merge base if two are unrelated. An amend plus force-push now falls back to `W`, and a missing object is fetched by SHA.
  3. **Durable plans.** Attempt records sit on the cursor commit, so the cursor's lookup always finds them. Checkpoints carry the plan (`P_end`, `P`) until it finishes. Split points use `--ancestry-path`, and a merge is one unit. Killed attempts halve but never strike, late chunks are `deferred`, and invalid output strikes only after a strict-schema preflight passed.
  4. **Lookup without a fixed window.** The walk goes back to the first checkpoint or the mirror's `K`, so a stale mirror can't replay a completed range.
  5. **Bounded records.** Overflow goes to digest-checked state parts written before the checkpoint. Annotations go in one create call, with lookup before retry.
  6. **Enrolment marker.** `TRUNKR_PUSH_ENROLLED` survives deleted issues and expired check runs. Re-enrolment is idempotent, and `reset: true` records the jumped range.
  7. **Dispatch end to end.** The caller example forwards `workflow_dispatch` with `enroll` and `reset`. There is one Tailscale identity per workflow, bound by subject and `job_workflow_ref`, because a claim rule takes one pattern.
  8. **Gates.**
     - A base is exact only with recorded data for `main`'s tip; a merge base computed later is never exact.
     - A later Codex match also stops a finding counting as extra.
     - Shared findings need a "same defect" confirmation.
     - `OCR_HOME` must be an absolute empty directory.
  9. **Smaller fixes.**
     - `baseline` is an outcome with its own `external_id`.
     - Bots are compared by `databaseId`.
     - `GIT_ATTR_SOURCE` takes a resolved SHA, and startup probes that git honours it.
     - Global and system git config are off for trunkr's git calls.
     - The stale "revision 3" line is fixed.
