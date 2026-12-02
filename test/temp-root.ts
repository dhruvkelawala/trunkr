// Preloaded by bunfig.toml before every test file. Each test process gets one temporary root, and
// TMPDIR points at it, so every directory a test or a child process creates under tmpdir() is
// removed with it once the process's tests finish.
import { afterAll } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";

const root = await mkdtemp(`${tmpdir()}/trunkr-test-`);
process.env.TMPDIR = root;

afterAll(() => rm(root, { recursive: true, force: true }));
