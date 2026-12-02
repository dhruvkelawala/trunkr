#!/bin/sh
# Pre-push gate for trunk-based development: nothing reaches main unless CI's
# checks pass here first, on a clean checkout of the commit being pushed. A
# push that changes only docs/, AGENTS.md, CLAUDE.md or EVIDENCE.md skips them.
# Linux only: CI's pinned tools are Linux builds.
# lefthook passes git's pre-push lines on stdin: <local ref> <sha> <remote ref> <sha>.
set -eu
# A push from a linked worktree runs this with GIT_DIR set; no check may inherit it.
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_OBJECT_DIRECTORY GIT_PREFIX
cd "$(git rev-parse --show-toplevel)"

head=$(git rev-parse HEAD)
zero=0000000000000000000000000000000000000000
if [ ! -t 0 ]; then
  while read -r ref sha _ _; do
    case "${ref:-}" in refs/heads/* | HEAD) ;; *) continue ;; esac
    [ -n "${sha:-}" ] && [ "$sha" != "$zero" ] || continue
    if [ "$sha" != "$head" ]; then
      echo "pre-push: this push sends $sha, but the checkout is at $head. Push from the worktree that has it checked out, so the gate checks what you send." >&2
      exit 1
    fi
  done
fi

base=$(git rev-parse --verify --quiet origin/main || true)
if [ -n "$base" ]; then
  changed=$(git diff --name-only "$base"...HEAD)
  if [ -z "$changed" ]; then
    echo "pre-push: nothing new against origin/main"
    exit 0
  fi
  code=$(printf '%s\n' "$changed" | grep -Ev '^(docs/.*|AGENTS\.md|CLAUDE\.md|EVIDENCE\.md)$' || true)
  if [ -z "$code" ]; then
    echo "pre-push: only docs changed; checks skipped"
    exit 0
  fi
fi

# Every check runs in a detached worktree of HEAD, so uncommitted and untracked files can't make
# it pass, and every temporary directory the checks make goes under $scratch and is removed.
scratch=$(mktemp -d "${TMPDIR:-/tmp}/trunkr-gate.XXXXXX")
tree="$scratch/tree"
cleanup() {
  git worktree remove --force "$tree" 2>/dev/null || true
  rm -rf "$scratch"
}
trap cleanup EXIT
trap 'exit 130' INT TERM HUP
git worktree add --quiet --detach "$tree" HEAD
cd "$tree"
TMPDIR=$scratch
export TMPDIR

# CI's pinned, checksummed tools, installed once per machine and again when ci/install-tools.sh changes.
tools="${XDG_CACHE_HOME:-$HOME/.cache}/trunkr/tools"
stamp=$(sha256sum ci/install-tools.sh | cut -d' ' -f1)
if [ "$(cat "$tools/stamp" 2>/dev/null || true)" != "$stamp" ]; then
  echo "pre-push: installing pinned tools into $tools"
  ci/install-tools.sh "$tools"
  echo "$stamp" >"$tools/stamp"
fi
PATH="$tools/bin:$PATH"
export PATH

echo "pre-push: bun test, tsc, shellcheck, actionlint, zizmor"
bun install --frozen-lockfile --ignore-scripts
bun run test
bun run typecheck
git ls-files -z '*.sh' | xargs -0 --no-run-if-empty shellcheck
actionlint
zizmor --offline .github/workflows
echo "pre-push: trunk gate passed"
