// Preloaded by bunfig.toml before every test file. Each test process gets one temporary root, and
// TMPDIR points at it, so every directory a test or a child process creates under tmpdir() goes
// inside it. Under `bun run test` (scripts/test.sh) the roots stay until the whole run ends, and the
// run removes them all; a plain `bun test` removes each process's root when its tests finish.
import { afterAll } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";

const root = await mkdtemp(`${tmpdir()}/trunkr-test-`);
process.env.TMPDIR = root;

if (!process.env.TRUNKR_TEST_ROOT) afterAll(() => rm(root, { recursive: true, force: true }));
