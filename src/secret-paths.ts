// Ported from open-code-review (Apache-2.0), internal/config/allowlist/default_secret_patterns.json
// and secret_path.go at alibaba/open-code-review@03058127e595517ee064db128c3e9711a8714645.

const secretNames = new Set(["id_rsa", "id_dsa", "id_ecdsa", "id_ed25519", ".netrc", "_netrc", ".npmrc", ".pypirc", ".dockercfg"]);
const envTemplates = new Set([".env.example", ".env.sample", ".env.template"]);

/** Whether a repo-relative path names a credential file that must never reach a review. Case-insensitive. */
export function isSecretPath(path: string): boolean {
  const segments = path.toLowerCase().split("/");
  const name = segments[segments.length - 1] ?? "";
  if (segments.slice(0, -1).includes(".ssh") || name === ".ssh") return true;
  if (secretNames.has(name)) return true;
  return (name === ".env" || name.startsWith(".env.")) && !envTemplates.has(name);
}
