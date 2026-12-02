# trunkr

trunkr is an advisory AI code reviewer for trunk-based development. It reviews pull requests, pushes to `main`, local work before you push, and replayed snapshots of past pull requests. It never blocks a merge, and it runs in your own GitHub Actions and on your own machine.

Status: early development. Nothing here is ready to use yet. `docs/spec.md` describes what is being built.

## Local review

Put `bin/trunkr` on your `PATH` (a symlink works), then run it inside the repository you want reviewed:

```sh
trunkr review --saved-report <dir>   # replay report.json and verdicts.json from <dir>
trunkr review --out <dir>            # where report.json and summary.md go (default: a temporary directory)
```

It reviews `origin/main..HEAD` plus your staged, unstaged and untracked work, from a snapshot in a private git directory that is deleted afterwards. Untracked files are picked by `origin/main`'s `.gitignore` files, then your local and global excludes; credential files such as `.env` and SSH keys, and untracked files over 1 MiB, are left out. Symlinks are stored as links and never followed. Your `.git` is only read. trunkr runs from its own directory with no `.env` and no `bunfig.toml`, so nothing in your checkout loads. Once the review starts it always exits 0: a failure prints a warning with the key removed. No model engine is wired in yet, so without `--saved-report` the review stops at preflight with a warning.

## Replay

`trunkr replay` reviews a past pull request as it was at a given time, from anywhere:

```sh
trunkr replay <owner/repo> <pr> --head <sha> --at <time> --saved-report <dir>
```

Without `--head` it replays the pull request's current head. Without `--at` it uses the later of the head's commit time and when the pull request opened. A replay whose inferred base already contains the head stops, because there would be nothing to review. `--base <sha>` names a base you have a record of; otherwise the base is inferred from the base branch's history. The review sees only the base and head commits and their ancestors, and the title and description as they read then. `report.json` and `summary.md` record each input as exact, inferred (and how) or unavailable. Replay reads GitHub with `GITHUB_TOKEN`, `GH_TOKEN` or your `gh` login, and posts nothing.

## Development

trunkr needs [Bun](https://bun.sh) 1.4.

```sh
bun install
bun run test
bun run typecheck
lefthook install   # the pre-push gate; see AGENTS.md
```

## Security

See [SECURITY.md](SECURITY.md) for the trust model and how to report a vulnerability.

## Licence

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
