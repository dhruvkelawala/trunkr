const marker = "[redacted]";

function base64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/**
 * Every base64 run that encodes the secret, at each of the three byte alignments it can sit
 * at inside a longer encoded value (such as `user:secret`), in standard and URL-safe alphabets.
 */
function encodedForms(secret: string): string[] {
  const bytes = new TextEncoder().encode(secret);
  const whole = base64(bytes);
  const forms = new Set<string>([whole, whole.replaceAll("+", "-").replaceAll("/", "_")]);
  for (let offset = 0; offset < 3; offset += 1) {
    const padded = new Uint8Array(offset + bytes.length);
    padded.set(bytes, offset);
    const encoded = base64(padded);
    const first = Math.ceil((offset * 8) / 6);
    const last = Math.floor(((offset + bytes.length) * 8) / 6);
    const core = encoded.slice(first, last);
    if (core.length >= 8) {
      forms.add(core);
      forms.add(core.replaceAll("+", "-").replaceAll("/", "_"));
    }
  }
  return [...forms].sort((a, b) => b.length - a.length);
}

/**
 * What trunkr's posts must never show. TRUNKR_HIDE_MODEL_URL says the model address came from a workflow
 * secret; its host is then hidden on its own too, because a connection error can name it without the rest.
 */
export function postSecrets(env: Record<string, string | undefined>, token: string | undefined): string[] {
  const secrets = [env.TRUNKR_MODEL_KEY, token];
  if (env.TRUNKR_HIDE_MODEL_URL === "true" && env.TRUNKR_MODEL_URL) {
    secrets.push(env.TRUNKR_MODEL_URL);
    try {
      secrets.push(new URL(env.TRUNKR_MODEL_URL).hostname);
    } catch {
      // Not a URL, so it has no host to hide.
    }
  }
  return secrets.filter((secret): secret is string => !!secret);
}

/** One line, secrets removed raw and base64-encoded, at most 300 characters. */
export function redact(text: string, secrets: readonly string[]): string {
  let out = text.replace(/\s+/g, " ").trim();
  for (const secret of secrets) {
    if (secret.length < 6) continue;
    for (const form of [secret, ...encodedForms(secret)]) out = out.split(form).join(marker);
  }
  return out.length > 300 ? `${out.slice(0, 297)}...` : out;
}
