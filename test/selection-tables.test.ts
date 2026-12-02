import { describe, expect, test } from "bun:test";
import { hasSupportedExtension, isDefaultExcluded, isSecretPath } from "../src/selection-tables.ts";

// The ported OCR tables use doublestar globs, matched without regard to case. These pin the
// cases where Bun.Glob could read them differently: a leading **/ at the root, braces, and case.
describe("the ported selection tables", () => {
  test("a leading **/ matches at the repository root and below it", () => {
    expect(isDefaultExcluded("node_modules/left-pad/index.js")).toBe(true);
    expect(isDefaultExcluded("web/node_modules/left-pad/index.js")).toBe(true);
    expect(isSecretPath("id_rsa")).toBe(true);
    expect(isSecretPath("home/.ssh/config")).toBe(true);
    expect(isSecretPath("home/.ssh")).toBe(true);
  });

  test("brace alternatives each match", () => {
    expect(isDefaultExcluded("src/a.test.ts")).toBe(true);
    expect(isDefaultExcluded("src/a.spec.jsx")).toBe(true);
    expect(isDefaultExcluded(".yarn/cache/x.zip")).toBe(true);
    expect(isDefaultExcluded("native/foo_tests.cc")).toBe(true);
  });

  test("case is ignored for paths, patterns and extensions", () => {
    expect(isDefaultExcluded("App/LoginTests.swift")).toBe(true);
    expect(isDefaultExcluded("app/logintests.swift")).toBe(true);
    expect(isSecretPath("Keys/ID_RSA")).toBe(true);
    expect(isSecretPath("config/.ENV")).toBe(true);
    expect(hasSupportedExtension("src/App.TS")).toBe(true);
  });

  test("root-only provider directories match only at the root", () => {
    expect(isDefaultExcluded("vendor/lib.go")).toBe(true);
    expect(isDefaultExcluded(".idea/workspace.xml")).toBe(true);
    expect(isDefaultExcluded("src/rpm/build.sh")).toBe(false);
  });

  test(".env files are secret except the templates, and extensionless files are supported", () => {
    expect(isSecretPath(".env.production")).toBe(true);
    expect(isSecretPath("web/.env.local")).toBe(true);
    expect(isSecretPath(".env.example")).toBe(false);
    expect(isSecretPath("src/environment.ts")).toBe(false);
    expect(hasSupportedExtension("Dockerfile")).toBe(true);
    expect(hasSupportedExtension(".npmignore")).toBe(true);
    expect(hasSupportedExtension("notes.txt")).toBe(false);
  });
});

describe("the one secret-path table", () => {
  test("also covers the key stores and credential files the Codex sandbox denies", () => {
    for (const path of ["config/prod.pem", "tls/server.KEY", "a/b.p12", "c.pfx", "android/release.jks", "app.keystore", ".git-credentials", "aws/credentials", "gcp/credentials.json"]) {
      expect([path, isSecretPath(path)]).toEqual([path, true]);
    }
    for (const path of ["src/keys.ts", "docs/credentials.md", "src/pem-parser.ts"]) expect([path, isSecretPath(path)]).toEqual([path, false]);
  });
});
