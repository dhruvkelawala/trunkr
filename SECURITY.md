# Security

This is a stub. Each section will be filled in as the part it describes is built. `docs/spec.md` holds the full trust model in the meantime.

## Reporting a vulnerability

Report a vulnerability privately to the maintainer, @dhruvkelawala on GitHub. Don't open a public issue for it.

## Trust model

Reviews are advisory. trunkr posts `COMMENT` reviews and neutral review checks. A repository may require the separate opt-in verification check.

### Who is trusted

Anyone who can push to a repository that runs trunkr is trusted, including coding agents that push on someone's behalf. GitHub runs the caller workflow from the pushed commit on a push and from the PR's merge commit on `pull_request`. Every writer can change a workflow in a same-repo PR and read the repository secrets `TRUNKR_MODEL_KEY` and `TRUNKR_APP_PRIVATE_KEY` before the PR merges.

The App private key lets its holder read code and post as the App across every repository where the App is installed, even though trunkr requests a token for just one repository. Only store these secrets where you trust every writer. Limit the App installation to selected repositories where you trust every writer, and never share its private key with another service.

Local review treats the directory named by `--previous` as trusted findings state. Use a trunkr report directory you control. `trunkr answer` records answers there. The review, verify, recheck and same-problem prompts omit the answers.

### PR review and triage

The reusable PR workflow requires the head and base to be in the caller's repository. It skips bot authors and bot senders before checkout, token creation, or a Tailscale join. trunkr checks the live PR again before publishing and stops if the head has moved.

The optional comment workflow runs on the default branch. A read-only job checks the comment author, event and live PR repositories before the writer can use the App private key. The configured App is the only bot that can issue commands. The writer uses the pinned triage action and never checks out PR code, uses a model key or passes comment text to a shell. It trusts only the posting bot’s own summary, checks the last editor and reviewed head, and applies commands from the current conversation.

### Opt-in PR verification

GitHub loads a `pull_request` caller from the merge commit and can reuse it after the PR target changes. Two PRs can also share a head commit. Job A therefore accepts no command or path inputs. For same-repository PRs targeting the default branch, a pinned trunkr action reads `verify.command` and optional `verify.evidencePaths` from that branch’s committed `.trunkr/config.json` before checking out the PR head. The command step’s name records the default branch SHA.

Job A runs PR code with `contents: read`, no repository secrets, no tailnet and no cache. Both checkouts discard their credentials. Use a fresh disposable runner isolated from jobs that hold secrets. Treat command output and files as untrusted.

Job B runs through `workflow_run` from the default branch. It checks out only that branch and fetches git objects for comparison. It uses the Actions token to check GitHub’s run, job and artifact records. The only referenced workflow must match the default branch caller’s full SHA or immutable release tag. Job B compares `.github/**`, `.trunkr/**` and the live config’s `verify.setupPaths` between the recorded base, the live default branch and the head. Its repository-scoped App token reads the PR and writes the comment and check. The App key remains a repository secret accessible to writers under the [trusted-writer model](#who-is-trusted).

Job B checks the workflow references and job for the same run attempt. GitHub must record exactly one label matching the live default branch caller’s `with.runs-on` (default `ubuntu-latest`). Job B accepts a literal label or `${{ vars.TRUNKR_RUNS_ON || 'ubuntu-latest' }}`, using `ubuntu-latest` when the variable (repository or organization) is empty or unset. It rejects other expressions because it cannot evaluate arbitrary caller expressions. This check runs after Job A and cannot prevent a caller from scheduling work on another runner. Restrict runner access separately.

PASS means GitHub reported success for the pinned workflow’s sole job and the default branch’s command on this exact head, with matching runner labels and protected files. Labels do not identify a particular machine or guarantee a clean environment. The validated artifact supplies escaped display data and cannot override GitHub’s result. A PR can weaken its tests or change setup outside the declared paths.

### Review engine sandbox

With the Codex engine (`TRUNKR_ENGINE=codex`), the model's shell runs in Codex's sandbox (bubblewrap on Linux) with no network and a read-only filesystem. Codex gets a fresh `HOME` and `CODEX_HOME`, all its settings come from command-line overrides, and project docs, skills, plugins and every tool but the shell are off. A session stops at the first event that isn't a message, a reasoning step, a shell command or one of Codex's own error notices.

The endpoint key reaches Codex only through `env_key`, and the shell's environment never holds it. The shell can't read:

- your home and cache folder (`XDG_CACHE_HOME`, wherever it is), and your real `.git` (local review)
- the runner's work root and temp directory except the run directory, and the tool cache, whenever GitHub Actions names them, local review included
- Docker and tailscaled sockets, `XDG_RUNTIME_DIR`, and the machine's `/tmp`, `/var/tmp`, `/run` and `TMPDIR`, where other programs keep their sockets
- the checkout's secret paths (`.env` files, keys and certificates, credential files), including ones inside ignored folders, and every untracked nested repository and submodule working tree whole
- for a replay, which has no checkout, any checkout at all: its shell starts in an empty folder of the run
- Codex's own `CODEX_HOME`

**The Pi engine**, the default (the Codex engine needs `TRUNKR_ENGINE=codex`), runs code under review only inside its own sandbox instead. Pi has no sandbox of its own, and its process holds the endpoint key in its environment. trunkr starts it with no built-in tools, extensions, skills or context files, and with no `.env` or `bunfig.toml` from the checkout, and gives it six tools of its own:

- `bash`, `grep` and `find` run in bubblewrap on Linux and Seatbelt on macOS. Both block network access and filesystem changes, pass only the environment variables trunkr names, and apply the denied paths above plus Pi's own folder. Bubblewrap gives commands their own `/proc`. Seatbelt permits filesystem reads outside the denied paths and blocks process inspection, access to other processes' task ports, and changes to the command's process group or session. The sandbox stops the command group on timeout or when Pi exits. `bash` first passes a restricted shell parser that allows only read-only commands with checked arguments.
- `read` and `ls` run in Pi's process, so they take only paths whose real path is in the checkout and not hidden, checked when the call is accepted and again just before the read. Shortcuts (`@`, `~`, `file://`) and invisible or non-ASCII spaces in a path are refused.
- `submit_output` takes the review's output, checked against the strict schema. Any other tool call is refused, and one that runs anyway stops the session.

git can't run without the repository's config, so the sandbox can read it. Instead, trunkr refuses to start Codex or Pi when that config holds `http.*.extraheader`, `credential.*`, `include.path`, `includeIf.*` or a URL with user info in it (an ssh user name alone is allowed).

### Review policy comes from the policy commit

## What each job can reach

## What trunkr does not protect

## Secrets in git history

## Planned: a protected control plane
