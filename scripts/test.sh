#!/bin/sh
# `bun run test`: runs the suite with one temporary root for the whole run, under TMPDIR, and
# removes it once every test process has finished. Each test process makes its own folder inside
# it (test/temp-root.ts) and leaves it there, so no folder vanishes while another process's Codex
# sandbox is mounting over it: Codex lists every folder beside the way down to a path it keeps
# readable, and bubblewrap fails on one that has gone (#26).
set -eu
root=$(mktemp -d "${TMPDIR:-/tmp}/trunkr-tests.XXXXXX")
trap 'rm -rf "$root"' EXIT
trap 'exit 130' INT TERM HUP
TMPDIR=$root TRUNKR_TEST_ROOT=$root bun test --parallel "$@"
