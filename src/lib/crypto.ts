/**
 * API keys are encrypted with AES-256-GCM before they touch the database and are only
 * ever decrypted on the server, at the moment a provider call is made.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { env } from "./env";
import { HttpError } from "./errors";

let devKey: Buffer | null = null;

export const MISSING_KEY =
  "ENCRYPTION_KEY is not set, so this copy cannot store account keys safely. Add ENCRYPTION_KEY (a long random text, for example from `openssl rand -hex 32`) to the environment variables, then redeploy.";

/** Can keys be stored on this deployment? */
export function encryptionReady(): boolean {
  return Boolean(env.encryptionKey) || env.authMode === "dev" || Boolean(process.env.VITEST);
}

function loadKey(): Buffer {
  const raw = env.encryptionKey;
  if (raw) {
    // Accept 64 hex chars or base64 for exactly 32 bytes; otherwise derive from the passphrase.
    if (/^[0-9a-fA-F]{64}$/.test(raw)) return Buffer.from(raw, "hex");
    const b64 = Buffer.from(raw, "base64");
    if (b64.length === 32 && /^[A-Za-z0-9+/_-]+=*$/.test(raw)) return b64;
    return createHash("sha256").update(raw, "utf8").digest();
  }
  if (env.authMode === "dev" || process.env.VITEST) {
    // Local single-user mode: keep a generated key next to the local database.
    if (devKey) return devKey;
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const fs = require("node:fs") as typeof import("node:fs");
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const path = require("node:path") as typeof import("node:path");
    const file = path.resolve(process.cwd(), ".data/dev-encryption-key");
    try {
      devKey = Buffer.from(fs.readFileSync(file, "utf8").trim(), "hex");
      if (devKey.length === 32) return devKey;
    } catch {
      /* not created yet */
    }
    devKey = randomBytes(32);
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, devKey.toString("hex"), { mode: 0o600 });
    } catch {
      /* read-only disk: the key lives for this process only */
    }
    return devKey;
  }
  throw new HttpError(503, MISSING_KEY);
}

export function encryptSecret(plain: string): string {
  const key = loadKey();
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const data = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return ["v1", iv.toString("base64"), tag.toString("base64"), data.toString("base64")].join(":");
}

export function decryptSecret(payload: string): string {
  const [version, ivB64, tagB64, dataB64] = payload.split(":");
  if (version !== "v1" || !ivB64 || !tagB64 || dataB64 === undefined) throw new Error("Unrecognised secret format");
  const decipher = createDecipheriv("aes-256-gcm", loadKey(), Buffer.from(ivB64, "base64"));
  decipher.setAuthTag(Buffer.from(tagB64, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(dataB64, "base64")), decipher.final()]).toString("utf8");
}

/** What the UI may show for a stored key: never more than the last four characters. */
export function keyHint(plain: string): string {
  const t = plain.trim();
  return t.length <= 8 ? "••••" : `••••${t.slice(-4)}`;
}

export function randomToken(bytes = 24): string {
  return randomBytes(bytes).toString("base64url");
}
