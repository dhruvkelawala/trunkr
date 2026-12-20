#!/bin/sh
# Pre-push gate for trunk-based development: nothing reaches main unless CI's
# checks pass here first, on a clean checkout of the commit being pushed. A
# push that changes only docs/, AGENTS.md, CLAUDE.md or EVIDENCE.md skips them.
# A change under .agents/ or .claude/ also runs the verify skill's script tests.
# Linux only: CI's pinned tools are Linux builds.
# lefthook passes git's pre-push lines on stdin: <local ref> <sha> <remote ref> <sha>.
set -eu
# A push from a linked worktree runs this with GIT_DIR set; no check may inherit it.
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_OBJECT_DIRECTORY GIT_PREFIX
cd "$(git rev-parse --show-toplevel)"

head=$(git rev-parse HEAD)
zero=0000000000000000000000000000000000000000
code_refs=0
evidence_refs=0
if [ ! -t 0 ]; then
  while read -r ref sha remote_ref _; do
    # The evidence branch is an orphan of captures, published by the evidence skill; it holds no code.
    # It shares no history with main, so code can't reach main through it unchecked.
    if [ "${remote_ref:-}" = refs/heads/evidence ] && ! git merge-base "$sha" origin/main >/dev/null 2>&1; then
      evidence_refs=$((evidence_refs + 1))
      continue
    fi
    case "${ref:-}" in refs/heads/* | HEAD) ;; *) continue ;; esac
    code_refs=$((code_refs + 1))
    [ -n "${sha:-}" ] && [ "$sha" != "$zero" ] || continue
    if [ "$sha" != "$head" ]; then
      echo "pre-push: this push sends $sha, but the checkout is at $head. Push from the worktree that has it checked out, so the gate checks what you send." >&2
      exit 1
    fi
  done
fi

if [ "$evidence_refs" -gt 0 ] && [ "$code_refs" -eq 0 ]; then
  echo "pre-push: only the evidence branch; checks skipped"
  exit 0
fi

base=$(git rev-parse --verify --quiet origin/main || true)
skill=yes
if [ -n "$base" ]; then
  changed=$(git diff --name-only "$base"...HEAD)
  printf '%s\n' "$changed" | grep -Eq '^\.(agents|claude)/' || skill=no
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
# Without TMPDIR it goes in trunkr's cache folder, not /tmp: the sandbox tests keep their temporary
# repos readable, which lists every entry beside them, and a busy /tmp makes that list too long.
temp_root=${TMPDIR:-${XDG_CACHE_HOME:-$HOME/.cache}/trunkr/tmp}
mkdir -p "$temp_root"
scratch=$(mktemp -d "$temp_root/trunkr-gate.XXXXXX")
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

# CI's pinned, checksummed tools, Codex and Pi, installed once per machine and again when their install script changes.
tools="${XDG_CACHE_HOME:-$HOME/.cache}/trunkr/tools"
stamp=$(sha256sum ci/install-tools.sh | cut -d' ' -f1)
if [ "$(cat "$tools/stamp" 2>/dev/null || true)" != "$stamp" ]; then
  echo "pre-push: installing pinned tools into $tools"
  ci/install-tools.sh "$tools"
  echo "$stamp" >"$tools/stamp"
fi
# The pinned Codex package, for the sandbox boundary tests.
codex_stamp=$(sha256sum ci/install-codex.sh | cut -d' ' -f1)
if [ "$(cat "$tools/codex-stamp" 2>/dev/null || true)" != "$codex_stamp" ]; then
  echo "pre-push: installing pinned Codex into $tools"
  ci/install-codex.sh "$tools" >/dev/null
  echo "$codex_stamp" >"$tools/codex-stamp"
fi
TRUNKR_CODEX="$tools/codex/bin/codex"
export TRUNKR_CODEX
PATH="$tools/bin:$PATH"
export PATH
# The pinned Pi, for the Pi engine's tests.
pi_stamp=$(cat ci/install-pi.sh ci/pi/package.json ci/pi/bun.lock | sha256sum | cut -d' ' -f1)
if [ "$(cat "$tools/pi-stamp" 2>/dev/null || true)" != "$pi_stamp" ]; then
  echo "pre-push: installing pinned Pi into $tools"
  ci/install-pi.sh "$tools" >/dev/null
  echo "$pi_stamp" >"$tools/pi-stamp"
fi
TRUNKR_PI="$tools/pi/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js"
export TRUNKR_PI

echo "pre-push: bun test, tsc, shellcheck, actionlint, zizmor"
bun install --frozen-lockfile --ignore-scripts
bun run test
bun run typecheck
git ls-files -z '*.sh' | xargs -0 --no-run-if-empty shellcheck
actionlint
zizmor --offline .github/workflows action.yml triage/action.yml verdict/action.yml verify-config/action.yml
if [ "$skill" = yes ]; then
  echo "pre-push: verify skill script tests"
  bun test ./.agents/skills/verify-trunkr/scripts/verify.test.ts
fi
echo "pre-push: trunk gate passed"
