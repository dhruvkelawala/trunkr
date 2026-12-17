import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import type { Change } from "../src/change.ts";
import { localTree } from "../src/local-tree.ts";
import { Pipeline } from "../src/pipeline.ts";
import { config, fakeClock, fakeEngine, makeRepo, recordingSink, repoAt, report, run, snapshotDir, subprocessTimeout, tempDir, testEnv } from "./support.ts";

setDefaultTimeout(subprocessTimeout);

/** Runs a review whose engine reads the snapshot through the private git directory while it exists. */
async function reviewSeeing(repoDir: string, look: (git: (...args: string[]) => Promise<string>, change: Change, runDir: string) => Promise<void>) {
  const runDir = await tempDir();
  let failure: unknown = null;
  const engine = fakeEngine({
    review: async ({ change }) => {
      const env = { ...testEnv, ...change.git };
      const git = async (...args: string[]) => (await run(["git", ...args], { cwd: runDir, env })).stdout;
      try {
        await look(git, change, runDir);
      } catch (error) {
        failure = error;
      }
      return report([]);
    },
  });
  const result = await Pipeline.run(localTree({ repo: repoDir, runDir }), config(), engine, recordingSink(), fakeClock());
  if (failure) throw failure;
  return { result, runDir };
}

describe("LocalTree", () => {
  test("snapshots tracked edits and deletions in a private bare repository that is deleted afterwards", async () => {
    const repo = await makeRepo({ "src/app.ts": "export const a = 1;\n", "src/old.ts": "old\n", "run.sh": "echo hi\n" });
    await repo.write("src/app.ts", "export const a = 2;\n");
    await repo.write("src/staged.ts", "staged\n");
    await repo.git("add", "src/staged.ts");
    await repo.git("rm", "-q", "--cached", "src/old.ts");
    await run(["rm", "src/old.ts"], { cwd: repo.dir });
    await run(["chmod", "+x", "run.sh"], { cwd: repo.dir });
    const userHead = (await repo.git("rev-parse", "HEAD")).trim();
    const originMain = (await repo.git("rev-parse", "origin/main")).trim();

    const { result, runDir } = await reviewSeeing(repo.dir, async (git, change, runDir) => {
      expect(change.git.GIT_DIR).toBe(`${runDir}/git`);
      expect((await git("config", "core.bare")).trim()).toBe("true");
      expect((await git("config", "core.hooksPath")).trim()).toBe("/dev/null");
      expect(change.base).toBe(originMain);
      expect(change.policyCommit).toBe(originMain);
      expect((await git("rev-parse", `${change.head}^`)).trim()).toBe(userHead);
      expect(await git("show", `${change.head}:src/app.ts`)).toBe("export const a = 2;\n");
      expect(await git("show", `${change.head}:src/staged.ts`)).toBe("staged\n");
      expect(await git("ls-tree", "--name-only", "-r", change.head)).not.toContain("src/old.ts");
      expect(await git("ls-tree", change.head, "run.sh")).toMatch(/^100755 /);
      expect(change.paths.map(({ path, status }) => `${status} ${path}`).sort()).toEqual([
        "D src/old.ts",
        "M run.sh",
        "M src/app.ts",
        "A src/staged.ts",
      ].sort());
    });

    expect(result.status).toBe("complete");
    expect(await Bun.file(`${runDir}/git/HEAD`).exists()).toBe(false);
  });

  test("snapshots untracked files, walking a new folder file by file and skipping nested repos", async () => {
    const repo = await makeRepo({ "src/app.ts": "export const a = 1;\n" });
    await repo.write("src/extra.ts", "extra\n");
    await repo.write("lib/new/one.ts", "one\n");
    await repo.write("lib/new/deep/two.ts", "two\n");
    const nested = repoAt(`${repo.dir}/vendor/inner`);
    await run(["git", "init", "-q", nested.dir], { cwd: repo.dir });
    await nested.write("inner.ts", "inner\n");

    await reviewSeeing(repo.dir, async (git, change) => {
      expect(await git("show", `${change.head}:lib/new/deep/two.ts`)).toBe("two\n");
      expect(change.paths.map(({ path, status }) => `${status} ${path}`).sort()).toEqual([
        "A lib/new/deep/two.ts",
        "A lib/new/one.ts",
        "A src/extra.ts",
      ]);
    });
  });

  test("filters untracked files by origin/main's ignores, local and global excludes, the secret table and the size cap", async () => {
    const repo = await makeRepo({
      "src/app.ts": "export const a = 1;\n",
      ".gitignore": "build/\n*.log\n!keep.log\n",
      "pkg/.gitignore": "generated.ts\n",
    });
    const home = await tempDir();
    await writeFile(`${home}/.gitconfig`, "[core]\n\texcludesFile = ~/global-ignore\n");
    await writeFile(`${home}/global-ignore`, "global-only.ts\n");
    await repo.write(".git/info/exclude", "local-only.ts\n");
    for (const path of [
      "build/out.js", "a.log", "keep.log", "pkg/generated.ts", "pkg/deep/generated.ts", "pkg/kept.ts",
      "local-only.ts", "global-only.ts", ".env", "app/.env.production", ".env.example", "keys/.ssh/config", "id_ed25519",
    ]) await repo.write(path, `${path}\n`);
    await repo.write("big.bin", new Uint8Array(1024 * 1024 + 1));
    await repo.write("fits.bin", new Uint8Array(1024 * 1024));

    const saved = process.env.HOME;
    process.env.HOME = home;
    try {
      await reviewSeeing(repo.dir, async (_git, change) => {
        expect(change.paths.map(({ path }) => path).sort()).toEqual([".env.example", "fits.bin", "keep.log", "pkg/kept.ts"]);
      });
    } finally {
      process.env.HOME = saved;
    }
  });

  test("stores untracked and modified symlinks as links, never their targets' bytes, and keeps gitlinks", async () => {
    const repo = await makeRepo({ "src/app.ts": "export const a = 1;\n", "config.ts": "tracked\n" });
    const outside = await tempDir();
    await writeFile(`${outside}/secret.txt`, "OUTSIDE-SECRET\n");
    await repo.write(".env", "INSIDE-SECRET\n");
    await repo.write("dir/file.ts", "DIR-CONTENT\n");
    await symlink(".env", `${repo.dir}/to-inside`);
    await symlink(`${outside}/secret.txt`, `${repo.dir}/to-outside`);
    await symlink("dir", `${repo.dir}/to-dir`);
    await rm(`${repo.dir}/config.ts`, { force: true });
    await symlink(`${outside}/secret.txt`, `${repo.dir}/config.ts`);
    const submodule = (await repo.git("rev-parse", "HEAD")).trim();
    await repo.git("update-index", "--add", "--cacheinfo", `160000,${submodule},vendor/sub`);

    await reviewSeeing(repo.dir, async (git, change) => {
      const entry = async (path: string) => (await git("ls-tree", change.head, path)).split(/\s+/);
      for (const [path, target] of [["to-inside", ".env"], ["to-outside", `${outside}/secret.txt`], ["to-dir", "dir"], ["config.ts", `${outside}/secret.txt`]]) {
        expect((await entry(path as string))[0]).toBe("120000");
        expect(await git("cat-file", "blob", `${change.head}:${path}`)).toBe(target as string);
      }
      expect((await entry("vendor/sub")).slice(0, 3)).toEqual(["160000", "commit", submodule]);
      const everything = await git("cat-file", "--batch-all-objects", "--batch");
      expect(everything).not.toContain("OUTSIDE-SECRET");
      expect(everything).not.toContain("INSIDE-SECRET");
    });
  });

  test("resets a staged secret to HEAD's entry, or leaves it out, so neither copy can be read from the private repo", async () => {
    const repo = await makeRepo({ "src/app.ts": "export const a = 1;\n", "config/.npmrc": "HEAD-NPMRC\n" });
    await repo.write("config/.npmrc", "STAGED-NPMRC\n");
    await repo.write(".env", "STAGED-ENV\n");
    await repo.git("add", "-f", "config/.npmrc", ".env");
    await repo.write("config/.npmrc", "WORKING-NPMRC\n");
    await repo.write(".env", "WORKING-ENV\n");
    const headNpmrc = (await repo.git("rev-parse", "HEAD:config/.npmrc")).trim();

    await reviewSeeing(repo.dir, async (git, change, runDir) => {
      const env = { ...testEnv, ...change.git };
      const attempt = async (...args: string[]) => {
        const { stdout, stderr } = await run(["git", ...args], { cwd: runDir, env, allowFailure: true });
        return stdout + stderr;
      };
      expect(await git("ls-tree", "--name-only", "-r", change.head)).not.toContain(".env\n");
      expect((await git("rev-parse", `${change.head}:config/.npmrc`)).trim()).toBe(headNpmrc);
      const seen = [
        await attempt("diff", "--cached", change.head),
        await attempt("show", ":.env"),
        await attempt("show", ":config/.npmrc"),
        await attempt("cat-file", "--batch-all-objects", "--batch"),
      ].join("\n");
      for (const secret of ["STAGED-ENV", "WORKING-ENV", "STAGED-NPMRC", "WORKING-NPMRC"]) expect(seen).not.toContain(secret);
      expect(change.paths.map(({ path }) => path)).toEqual([]);
    });
  });

  test("reviews from a linked worktree, using the common git dir's excludes", async () => {
    const repo = await makeRepo();
    const linked = repoAt(`${await tempDir()}/linked`);
    await repo.git("worktree", "add", "-q", "-b", "side", linked.dir);
    await repo.write(".git/info/exclude", "local-only.ts\n");
    await linked.write("src/app.ts", "export const a = 11;\n");
    await linked.write("src/added.ts", "added\n");
    await linked.write("local-only.ts", "excluded\n");
    const before = await snapshotDir(`${repo.dir}/.git`);

    const { result } = await reviewSeeing(linked.dir, async (git, change) => {
      expect(await git("show", `${change.head}:src/app.ts`)).toBe("export const a = 11;\n");
      expect(change.paths.map(({ path, status }) => `${status} ${path}`).sort()).toEqual(["A src/added.ts", "M src/app.ts"]);
    });

    expect(result.status).toBe("complete");
    expect(await snapshotDir(`${repo.dir}/.git`)).toEqual(before);
  });

  test("a change's own .gitignore edits neither hide its untracked files nor lift origin/main's rules", async () => {
    const repo = await makeRepo({ "src/app.ts": "export const a = 1;\n", ".gitignore": "*.log\n" });
    await repo.write(".gitignore", "!*.log\nsrc/\n");
    await repo.write("src/hidden.ts", "hidden\n");
    await repo.write("lib/.gitignore", "*\n");
    await repo.write("lib/self.ts", "self\n");
    await repo.write("debug.log", "log\n");

    await reviewSeeing(repo.dir, async (_git, change) => {
      expect(change.paths.map(({ path }) => path).sort()).toEqual([".gitignore", "lib/.gitignore", "lib/self.ts", "src/hidden.ts"]);
    });
  });

  test("never reads an ignored folder and leaves out nested repos", async () => {
    const repo = await makeRepo({ "src/app.ts": "export const a = 1;\n", ".gitignore": "node_modules/\n" });
    await repo.write("node_modules/pkg/index.js", "dep\n");
    await run(["chmod", "000", "node_modules/pkg"], { cwd: repo.dir });
    const nested = repoAt(`${repo.dir}/tools/inner`);
    await run(["git", "init", "-q", nested.dir], { cwd: repo.dir });
    await nested.write("inner.ts", "inner\n");
    await repo.write("tools/outer.ts", "outer\n");

    try {
      const { result } = await reviewSeeing(repo.dir, async (_git, change) => {
        expect(change.paths.map(({ path }) => path)).toEqual(["tools/outer.ts"]);
      });
      expect(result.status).toBe("complete");
    } finally {
      await run(["chmod", "755", "node_modules/pkg"], { cwd: repo.dir });
    }
  });

  test("skips untracked folders and files it can't read, as git does, and reviews the rest", async () => {
    const repo = await makeRepo();
    await repo.write("volume/data.ts", "data\n");
    await repo.write("listable/data.ts", "data\n");
    await repo.write("locked.ts", "locked\n");
    await repo.write("open.ts", "open\n");
    await run(["chmod", "000", "volume", "locked.ts"], { cwd: repo.dir });
    await run(["chmod", "444", "listable"], { cwd: repo.dir });

    try {
      const { result } = await reviewSeeing(repo.dir, async (_git, change) => {
        expect(change.paths.map(({ path }) => path)).toEqual(["open.ts"]);
      });
      expect(result.status).toBe("complete");
    } finally {
      await run(["chmod", "755", "volume", "locked.ts", "listable"], { cwd: repo.dir });
    }
  });

  test("never writes outside the run directory for a .gitignore path with .. in origin/main", async () => {
    const repo = await makeRepo();
    const hashTree = async (entries: [string, string, string][]) => {
      const parts: Uint8Array[] = [];
      for (const [mode, name, id] of entries) {
        parts.push(new TextEncoder().encode(`${mode} ${name}\0`), Uint8Array.from(id.match(/../g)!.map((byte) => parseInt(byte, 16))));
      }
      const child = Bun.spawn(["git", "hash-object", "-w", "-t", "tree", "--literally", "--stdin"], {
        cwd: repo.dir, env: testEnv, stdin: new Blob(parts), stdout: "pipe", stderr: "pipe",
      });
      return (await new Response(child.stdout).text()).trim();
    };
    const victim = `trunkr-victim-${repo.dir.split("/").at(-2)}`;
    const blob = (await run(["git", "hash-object", "-w", "--stdin"], { cwd: repo.dir, input: "*\n" })).stdout.trim();
    let tree = await hashTree([["100644", ".gitignore", blob]]);
    tree = await hashTree([["40000", victim, tree]]);
    for (let depth = 0; depth < 2; depth++) tree = await hashTree([["40000", "..", tree]]);
    const appTree = (await repo.git("rev-parse", "HEAD:src")).trim();
    const root = await hashTree([["40000", "..", tree], ["40000", "src", appTree]]);
    const commit = (await repo.git("commit-tree", root, "-p", "HEAD", "-m", "malformed")).trim();
    await repo.git("update-ref", "refs/remotes/origin/main", commit);
    await repo.write("src/extra.ts", "extra\n");

    const runDir = await tempDir();
    // The selector writes policy .gitignore files under tmpdir(); nest it so three ".." land somewhere writable.
    const outer = await tempDir();
    const savedTmp = process.env.TMPDIR;
    process.env.TMPDIR = `${outer}/a/b/c`;
    await mkdir(process.env.TMPDIR, { recursive: true });
    let result;
    try {
      result = await Pipeline.run(localTree({ repo: repo.dir, runDir }), config(), fakeEngine({}), recordingSink(), fakeClock());
    } finally {
      process.env.TMPDIR = savedTmp;
    }

    const escaped = `${runDir}/../${victim}`;
    try {
      expect(result.warning).toBe(null);
      expect(await Bun.file(`${escaped}/.gitignore`).exists()).toBe(false);
      expect(await Bun.file(`${outer}/a/${victim}/.gitignore`).exists()).toBe(false);
    } finally {
      await rm(escaped, { recursive: true, force: true });
    }
  });

  test("a file staged for deletion stays deleted even when its working copy remains", async () => {
    const repo = await makeRepo({ "src/app.ts": "export const a = 1;\n", "config/local.yml": "user: me\n", "old/a.ts": "a\n" });
    await repo.git("rm", "-q", "--cached", "config/local.yml");
    await repo.git("rm", "-q", "-r", "--cached", "old");
    await repo.write("config/local.yml", "password: WORKING-COPY\n");
    await repo.write("old/a.ts", "WORKING-COPY\n");
    await repo.write("src/new.ts", "new\n");

    await reviewSeeing(repo.dir, async (git, change) => {
      expect(change.paths.map(({ path, status }) => `${status} ${path}`).sort()).toEqual(["A src/new.ts", "D config/local.yml", "D old/a.ts"]);
      expect(await git("cat-file", "--batch-all-objects", "--batch")).not.toContain("WORKING-COPY");
    });
  });

  test("reads a relative core.excludesFile from the repository's top level", async () => {
    const repo = await makeRepo();
    await repo.git("config", "core.excludesFile", "tools/excludes");
    await repo.write("tools/excludes", "excluded.ts\n");
    await repo.write("excluded.ts", "excluded\n");
    await repo.write("kept.ts", "kept\n");

    await reviewSeeing(repo.dir, async (_git, change) => {
      expect(change.paths.map(({ path }) => path).sort()).toEqual(["kept.ts", "tools/excludes"]);
    });
  });

  test("keeps untracked names with spaces, newlines, accents and leading dashes exactly", async () => {
    const repo = await makeRepo();
    const names = ["with space.ts", "new\nline.ts", "café.ts", "-dash.ts", "dir with space/-inner.ts"];
    for (const name of names) await repo.write(name, `${name}\n`);

    await reviewSeeing(repo.dir, async (git, change) => {
      expect(change.paths.map(({ path }) => path).sort()).toEqual([...names].sort());
      expect(await git("cat-file", "blob", `${change.head}:café.ts`)).toBe("café.ts\n");
    });
  });

  test("ignores the user's global git config and inherited GIT_* variables", async () => {
    const repo = await makeRepo();
    await repo.write("src/app.ts", "export const a = 5;\n");
    const home = await tempDir();
    await writeFile(`${home}/.gitconfig`, `[url "/nonexistent/"]\n\tinsteadOf = ${repo.dir}\n`);
    const saved = { home: process.env.HOME, dir: process.env.GIT_DIR };
    process.env.HOME = home;
    process.env.GIT_DIR = "/nonexistent/.git";
    try {
      const { result } = await reviewSeeing(repo.dir, async (git, change) => {
        expect(await git("show", `${change.head}:src/app.ts`)).toBe("export const a = 5;\n");
      });
      expect(result).toEqual({ exitCode: 0, status: "complete", warning: null, findings: 0 });
    } finally {
      for (const [name, value] of [["HOME", saved.home], ["GIT_DIR", saved.dir]] as const) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  test("an unmerged index stops with \"resolve conflicts first\" and reviews nothing", async () => {
    const repo = await makeRepo({ "src/app.ts": "one\n" });
    await repo.write("src/app.ts", "two\n");
    await repo.git("commit", "-q", "-am", "work side");
    await repo.git("checkout", "-q", "-b", "other", "origin/main");
    await repo.write("src/app.ts", "three\n");
    await repo.git("commit", "-q", "-am", "other side");
    await run(["git", "merge", "-q", "work"], { cwd: repo.dir, allowFailure: true });
    expect(await repo.git("ls-files", "-u")).toContain("src/app.ts");

    const runDir = await tempDir();
    const engine = fakeEngine({});
    const sink = recordingSink();
    const result = await Pipeline.run(localTree({ repo: repo.dir, runDir }), config(), engine, sink, fakeClock());

    expect(result).toEqual({ exitCode: 0, status: "stopped", warning: "resolve conflicts first", findings: 0 });
    expect(engine.calls).toEqual(["preflight"]);
    expect(sink.delivered[0]?.summary).toContain("**Stopped:** resolve conflicts first");
    expect(sink.delivered[0]?.outcome.fix_count).toBe(null);
    expect(await Bun.file(`${runDir}/git/HEAD`).exists()).toBe(false);
  });

  test("leaves the user's .git byte-for-byte unchanged, with a split index and a post-index-change hook", async () => {
    const repo = await makeRepo();
    await repo.git("config", "core.splitIndex", "true");
    await repo.git("config", "core.untrackedCache", "true");
    await repo.git("update-index", "--untracked-cache");
    await repo.write("notes/new.ts", "untracked\n");
    await repo.write("scratch.ts", "untracked\n");
    const marker = `${await tempDir()}/hook-ran`;
    await repo.write(".git/hooks/post-index-change", `#!/bin/sh\ntouch ${marker}\n`);
    await run(["chmod", "+x", ".git/hooks/post-index-change"], { cwd: repo.dir });
    await repo.write("src/staged.ts", "staged\n");
    await repo.git("add", "src/staged.ts");
    await repo.write("src/app.ts", "export const a = 6;\n");
    await run(["rm", "-f", marker], { cwd: repo.dir });
    const before = await snapshotDir(`${repo.dir}/.git`);

    const { result } = await reviewSeeing(repo.dir, async () => {});

    expect(result.status).toBe("complete");
    expect(await snapshotDir(`${repo.dir}/.git`)).toEqual(before);
    expect(await Bun.file(marker).exists()).toBe(false);
  });

  test("a staged blob that the working tree has since replaced never reaches the private object store", async () => {
    const repo = await makeRepo();
    await repo.write("src/app.ts", "staged-only secret\n");
    await repo.git("add", "src/app.ts");
    const stagedOnly = (await repo.git("rev-parse", ":src/app.ts")).trim();
    await repo.write("src/app.ts", "export const a = 7;\n");

    await reviewSeeing(repo.dir, async (git, change) => {
      expect(await git("show", `${change.head}:src/app.ts`)).toBe("export const a = 7;\n");
      expect(await git("cat-file", "--batch-all-objects", "--batch-check=%(objectname)")).not.toContain(stagedOnly);
    });
  });

  test("a clean filter or eol attribute doesn't change the snapshot's bytes", async () => {
    const repo = await makeRepo();
    await repo.write(".gitattributes", "*.txt filter=upper\n* text eol=crlf\n");
    await repo.write("notes.txt", "lower case\nsecond line\n");
    await repo.git("add", ".gitattributes", "notes.txt");
    await repo.git("commit", "-q", "-m", "attributes");
    await repo.git("config", "filter.upper.clean", "tr a-z A-Z");
    await repo.write("notes.txt", "still lower\nwith lf\n");
    await repo.write("untracked.txt", "fresh lower\r\nwith crlf\r\n");

    await reviewSeeing(repo.dir, async (git, change) => {
      expect(await git("cat-file", "blob", `${change.head}:notes.txt`)).toBe("still lower\nwith lf\n");
      expect(await git("cat-file", "blob", `${change.head}:untracked.txt`)).toBe("fresh lower\r\nwith crlf\r\n");
    });
  });

  test("never runs the repo's core.fsmonitor hook while reading its index", async () => {
    const repo = await makeRepo();
    await repo.write("src/app.ts", "export const a = 10;\n");
    const marker = `${await tempDir()}/fsmonitor-ran`;
    const hook = `${await tempDir()}/fsmonitor`;
    await writeFile(hook, `#!/bin/sh\ntouch ${marker}\n`);
    await run(["chmod", "+x", hook], { cwd: repo.dir });
    await repo.git("config", "core.fsmonitor", hook);

    const { result } = await reviewSeeing(repo.dir, async () => {});

    expect(result.status).toBe("complete");
    expect(await Bun.file(marker).exists()).toBe(false);
  });

  test("keeps the committed version of files a sparse checkout leaves out", async () => {
    const repo = await makeRepo({ "src/app.ts": "export const a = 1;\n", "docs/guide.md": "old\n" });
    await repo.write("docs/guide.md", "new\n");
    await repo.write("docs/added.md", "added\n");
    await repo.git("add", "docs");
    await repo.git("commit", "-q", "-m", "docs");
    await repo.git("sparse-checkout", "set", "--no-cone", "/src/");
    expect(await Bun.file(`${repo.dir}/docs/guide.md`).exists()).toBe(false);

    await reviewSeeing(repo.dir, async (git, change) => {
      expect(await git("show", `${change.head}:docs/guide.md`)).toBe("new\n");
      expect(await git("show", `${change.head}:docs/added.md`)).toBe("added\n");
      expect(change.paths.map(({ path, status }) => `${status} ${path}`).sort()).toEqual(["A docs/added.md", "M docs/guide.md"]);
    });
  });
});
