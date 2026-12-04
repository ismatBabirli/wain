import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

/// Wain's Vault on the site (#257): what a user hands Wain Cloud to keep, sealed
/// with AES-256-GCM under `WAIN_VAULT_KEY` before it reaches the database, so a
/// copy of the database or a backup opens nothing alone. A sealed value names
/// the key that sealed it: to rotate, move the old key to `WAIN_VAULT_OLD_KEYS`
/// (comma separated), which still opens what it sealed.

export type Vault = {
  /// `bound` is sealed in beside the value and must match to open it, so a
  /// sealed value copied onto another user's row opens nothing.
  seal(plain: string, bound: string): string;
  /// The value, or null for anything not sealed here under `bound`.
  open(sealed: string, bound: string): string | null;
};

const PREFIX = "wv1";
const TAG = 16;

/// A key as env holds it: 32 bytes, as hex or base64 (`openssl rand -base64 32`).
function readKey(text: string, name: string): Buffer {
  const t = text.trim();
  const raw = /^[0-9a-f]{64}$/i.test(t) ? Buffer.from(t, "hex") : Buffer.from(t, "base64");
  // Thrown, not skipped: a key set wrong would otherwise read as no Cloud at all.
  if (raw.length !== 32) throw new Error(`${name} must be 32 bytes, as hex or base64`);
  return raw;
}

const keyId = (key: Buffer) => createHash("sha256").update(key).digest("hex").slice(0, 8);

/// The vault for `current` and any `old` keys, or null without `current`.
export function vaultFrom(current: string | undefined, old = ""): Vault | null {
  if (!current) return null;
  const key = readKey(current, "WAIN_VAULT_KEY");
  const id = keyId(key);
  const keys = new Map([[id, key]]);
  for (const o of old.split(",").filter((s) => s.trim())) {
    const k = readKey(o, "WAIN_VAULT_OLD_KEYS");
    keys.set(keyId(k), k);
  }
  return {
    seal(plain, bound) {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      cipher.setAAD(Buffer.from(bound));
      const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final(), cipher.getAuthTag()]);
      return `${PREFIX}.${id}.${iv.toString("base64url")}.${body.toString("base64url")}`;
    },
    open(sealed, bound) {
      const [prefix, kid, iv, body, extra] = sealed.split(".");
      const k = keys.get(kid);
      if (prefix !== PREFIX || !k || !iv || !body || extra !== undefined) return null;
      const b = Buffer.from(body, "base64url");
      if (b.length < TAG) return null;
      try {
        const decipher = createDecipheriv("aes-256-gcm", k, Buffer.from(iv, "base64url"));
        decipher.setAAD(Buffer.from(bound));
        decipher.setAuthTag(b.subarray(b.length - TAG));
        return Buffer.concat([decipher.update(b.subarray(0, b.length - TAG)), decipher.final()]).toString("utf8");
      } catch {
        return null;
      }
    },
  };
}
