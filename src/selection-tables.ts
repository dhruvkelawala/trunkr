import { anyGlob } from "./glob.ts";

// File-selection tables ported from open-code-review (alibaba/open-code-review @ 03058127,
// internal/config/allowlist and internal/diff/git.go), Apache-2.0. See NOTICE.
// Two deliberate changes, each an approved selector-gate deviation:
// - `**/fixtures/**` is not excluded, because fixture files carry real review findings (Dhruv, 2026-12-02).
// - The secret-path table also names key stores and credential files (`*.pem`, `*.key`, `*.p12`, `*.pfx`,
//   `*.jks`, `*.keystore`, `.git-credentials`, `credentials`, `credentials.json`), so the selector never
//   selects them, the Codex sandbox denies them, and LocalTree never snapshots them (the lead, 2026-12-02).

/** Extensions a changed file may have to be reviewed. A file with no extension passes. */
export const supportedExtensions: ReadonlySet<string> = new Set([
  ".java", ".kt", ".kts", ".scala", ".groovy", ".py", ".pyi", ".js", ".jsx", ".ts",
  ".tsx", ".mts", ".cts", ".mjs", ".cjs", ".c", ".h", ".cpp", ".cc", ".cxx",
  ".hpp", ".hxx", ".cu", ".cuh", ".hip", ".cs", ".vb", ".fs", ".fsi", ".fsx",
  ".go", ".rs", ".rb", ".rake", ".gemspec", ".php", ".phtml", ".swift", ".m", ".mm",
  ".sh", ".bash", ".zsh", ".fish", ".ps1", ".psm1", ".psd1", ".sql", ".css", ".scss",
  ".sass", ".less", ".html", ".htm", ".ftl", ".ftlh", ".ftlx", ".hbs", ".mustache", ".jinja2",
  ".j2", ".pug", ".haml", ".slim", ".erb", ".astro", ".vue", ".ipynb", ".svelte", ".xml",
  ".yaml", ".yml", ".json", ".toml", ".ini", ".env", ".gradle", ".cmake", ".r", ".lua",
  ".pl", ".pm", ".ex", ".exs", ".erl", ".hrl", ".ets", ".json5", ".jsonc", ".dart",
  ".tf", ".tofu", ".graphql", ".gql", ".prisma", ".jl", ".hcl", ".tfvars", ".bicep", ".proto",
  ".nix", ".hs", ".lhs", ".nim", ".nims", ".nimble", ".nu", ".elm", ".properties", ".po",
  ".pot", ".jsonnet", ".libsonnet", ".zig", ".thrift", ".capnp", ".bzl", ".bazel", ".star", ".ml",
  ".mli", ".re", ".rei", ".v", ".sv", ".vh", ".vhd", ".vhdl", ".sol", ".vy",
  ".rego", ".glsl", ".hlsl", ".wgsl", ".metal", ".ejs", ".liquid", ".njk", ".clj", ".cljs",
  ".cljc", ".edn", ".move", ".dhall",
]);

/** Paths left out by default: tests OCR leaves out, dependencies, build output and generated code. */
export const defaultExcludedPaths: readonly string[] = [
  "**/*_test.go", "**/src/test/java/**/*.java", "**/src/test/**/*.{kt,kts}",
  "**/*Test.fs", "**/*.test.{js,jsx,ts,tsx,mts,cts}", "**/*.spec.{js,jsx,ts,tsx,mts,cts}",
  "**/__tests__/**", "**/test/**/*_test.py", "**/tests/**/*_test.py",
  "**/*_test.py", "**/test_*.py", "**/*_spec.rb",
  "**/spec/**/*_spec.rb", "**/*Test.java", "**/*Tests.java",
  "**/*_test.rs", "**/*_tests.rs", "**/tests.rs",
  "**/tests/**/*.rs", "**/benches/**/*.rs", "**/*_{test,tests,unittest,benchmark}.{c,cc,cpp,cxx}",
  "**/{test,tests,unittests}/**/*.{c,h,cc,cpp,cxx,hpp,hxx}", "**/{bench,benchmarks}/**/*.{c,h,cc,cpp,cxx,hpp,hxx}", "**/oh_modules/**",
  "**/*.test.ets", "**/test/**/*.jl", "**/test/**/*.hs",
  "**/*Spec.hs", "**/test/**/*.lhs", "**/*Spec.lhs",
  "**/tests/**/*.nim", "**/tests/**/*.nu", "**/test/**/*.nu",
  "**/*_test.nu", "**/test_*.nu", "**/test-*.nu",
  "**/tests/**/*.R", "**/test/**/*.{clj,cljs,cljc}", "**/*_test.{clj,cljs,cljc}",
  "**/resources/public/js/compiled/**/*.{js,cljs,cljc,edn}", "**/.cpcache/**", "**/.shadow-cljs/**",
  "**/__snapshots__/**", "**/*.snap", "**/testdata/**",
  "**/.ipynb_checkpoints/**", "**/*.generated.*", "**/*.gen.go",
  "**/*.pb.go", "**/*.pb.cc", "**/*.pb.h",
  "**/*Test.swift", "**/*Tests.swift", "**/Tests/**/*.swift",
  "**/tests/**/*.elm", "**/test/**/*.zig", "**/*_test.zig",
  "**/kitex_gen/**/*.go", "**/*.capnp.h", "**/*.capnp.go",
  "**/*.capnp.ts", "**/*_capnp.rs", "**/*_capnp.py",
  "**/build/**/*.move", "**/tests/**/*.move", "**/*_test.move",
  "**/*_tests.move", "**/test/**/*.ml", "**/tb_*.{v,sv,vhd,vhdl}",
  "**/*_tb.{v,sv,vhd,vhdl}", "lib/**/*.sol", "**/*.t.sol",
  "**/test/**/*.sol", "**/tests/**/*.sol", "**/test/**/*.vy",
  "**/tests/**/*.vy", "**/node_modules/**", "**/bower_components/**",
  "**/.pnpm-store/**", "**/.yarn/{cache,unplugged,releases,sdks,patches}/**", "**/.pnp.cjs",
  "**/.pnp.loader.mjs", "**/package-lock.json", "**/pnpm-lock.yaml",
  "**/npm-shrinkwrap.json", "**/*.min.{js,css}", "**/dist/**",
  "**/.next/**", "**/.nuxt/**", "**/.svelte-kit/**",
  "**/.astro/**", "**/.turbo/**", "**/.angular/**",
  "**/.parcel-cache/**", "**/.docusaurus/**", "**/vendor/**",
  "**/.bundle/**", "**/target/**", "**/.gradle/**",
  "**/__pycache__/**", "**/.venv/**", "**/venv/**",
  "**/site-packages/**", "**/*.egg-info/**", "**/.tox/**",
  "**/.mypy_cache/**", "**/.pytest_cache/**", "**/.ruff_cache/**",
  "**/Pods/**", "**/Carthage/**", "**/.build/**",
  "**/obj/**", "**/.dart_tool/**", "**/.terraform/**",
  "**/.terraform.lock.hcl", "**/.stack-work/**", "**/coverage/lcov-report/**",
  // OCR's diff-provider directories, which it drops before any other rule.
  ".idea/**", ".vscode/**", ".svn/**", ".git/**",
  "vendor/**", "node_modules/**", "target/**", ".happypack/**",
  ".cachefile/**", "_packages/**", "rpm/**",
];

/**
 * Credential paths, which LocalTree never snapshots, the selector never selects and the Codex sandbox
 * can't read. `.env` files are handled in isSecretPath. The first two lines are OCR's table; the key
 * stores and credential files after them are trunkr's own, so the selector leaves out more than OCR.
 */
export const secretPaths: readonly string[] = [
  "**/.ssh", "**/.ssh/**", "**/id_rsa", "**/id_dsa", "**/id_ecdsa", "**/id_ed25519",
  "**/.netrc", "**/_netrc", "**/.npmrc", "**/.pypirc", "**/.dockercfg",
  "**/*.pem", "**/*.key", "**/*.p12", "**/*.pfx", "**/*.jks", "**/*.keystore",
  "**/.git-credentials", "**/credentials", "**/credentials.json",
];

const secretGlob = anyGlob(secretPaths, { ignoreCase: true });
const excludedGlob = anyGlob(defaultExcludedPaths, { ignoreCase: true });
const envTemplates = new Set([".env.example", ".env.sample", ".env.template"]);

/** True for a credential path: the table above, or a `.env` file that isn't a template. */
export function isSecretPath(path: string): boolean {
  const name = baseName(path).toLowerCase();
  if (!envTemplates.has(name) && (name === ".env" || name.startsWith(".env."))) return true;
  return secretGlob(path);
}

export function isDefaultExcluded(path: string): boolean {
  return excludedGlob(path);
}

/** A file with no extension, such as `Dockerfile`, passes; so does a dotfile such as `.npmignore`. */
export function hasSupportedExtension(path: string): boolean {
  const name = baseName(path);
  const dot = name.lastIndexOf(".");
  return dot <= 0 || supportedExtensions.has(name.slice(dot).toLowerCase());
}

function baseName(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}
