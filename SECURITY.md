# Security

This is a stub. Each section will be filled in as the part it describes is built. `docs/spec.md` holds the full trust model in the meantime.

## Reporting a vulnerability

Report a vulnerability privately to the maintainer, @dhruvkelawala on GitHub. Don't open a public issue for it.

## Trust model

trunkr is advisory. It posts `COMMENT` reviews and neutral check runs, and its jobs always succeed.

### Who is trusted

Anyone who can push to a repository that runs trunkr is trusted, including coding agents that push on someone's behalf. GitHub runs the caller workflow from the pushed commit, and repository writers can read repository secrets, so trunkr does not claim to keep its credentials from writers.

### Forks and bots never reach a job that holds secrets

### Code under review runs only inside the Codex sandbox

The model's shell runs in Codex's sandbox (bubblewrap on Linux) with no network and a read-only filesystem. Codex gets a fresh `HOME` and `CODEX_HOME`, all its settings come from command-line overrides, and project docs, skills, plugins and every tool but the shell are off. A session stops at the first event that isn't a message, a reasoning step, a shell command or one of Codex's own error notices.

The endpoint key reaches Codex only through `env_key`, and the shell's environment never holds it. The shell can't read:

- your home, and your real `.git` (local review)
- the runner's work root and temp directory except the run directory, and the tool cache, whenever GitHub Actions names them, local review included
- Docker and tailscaled sockets, and `XDG_RUNTIME_DIR`
- the checkout's secret paths (`.env` files, keys and certificates, credential files), including ones inside ignored folders, and every untracked nested repository and submodule working tree whole
- for a replay, which has no checkout, any checkout at all: its shell starts in an empty folder of the run
- Codex's own `CODEX_HOME`

git can't run without the repository's config, so the sandbox can read it. Instead, trunkr refuses to start Codex when that config holds `http.*.extraheader`, `credential.*`, `include.path`, `includeIf.*` or a URL with user info in it (an ssh user name alone is allowed).

### Review policy comes from the policy commit

## What each job can reach

## What trunkr does not protect

## Secrets in git history

## Planned: a protected control plane
