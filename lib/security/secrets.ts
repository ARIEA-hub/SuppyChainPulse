/**
 * Protecting statutory and financial identifiers at rest.
 *
 * GSTIN, PAN, TAN, CIN and bank account numbers identify a real business and, for a sole trader, a
 * real person. A database copy, a careless log line or a support screenshot leaks all of them at
 * once, and unlike a password they cannot be rotated. So they are encrypted, and the plaintext is
 * never stored.
 *
 * Three decisions carry the security here:
 *
 *   1. **AES-256-GCM, not CBC.** GCM authenticates as well as encrypts, so a tampered ciphertext
 *      fails to decrypt rather than silently producing different plaintext. Each value gets a fresh
 *      random IV; reusing an IV with GCM is catastrophic, which is why one is generated per call
 *      and stored beside the ciphertext rather than derived from anything.
 *
 *   2. **Lookups use a keyed HMAC, never a bare hash.** A PAN is ten characters with a known
 *      structure — five letters, four digits, a letter — which is about 10^9 possibilities once the
 *      fourth character is constrained. A plain SHA-256 of that is enumerable on a laptop, so a
 *      "hashed" PAN column would be plaintext with extra steps. HMAC-SHA256 under a secret key
 *      makes the same lookup possible while leaving an attacker with the database nothing to grind
 *      against.
 *
 *   3. **Fail closed when unconfigured.** Without a key the functions refuse rather than falling
 *      back to plaintext. A system that quietly stores unencrypted identifiers because an
 *      environment variable was missing is worse than one that stops.
 *
 * What this does not defend against: an attacker who has both the database and the application's
 * key, or a compromised operator session. The key belongs in a secrets manager, not beside the
 * data — it is read from the environment precisely so the two can be stored separately.
 */
import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

const ALGORITHM = "aes-256-gcm";
const IV_BYTES = 12; // 96 bits, the size GCM is defined for.
const KEY_BYTES = 32;
const VERSION = "v1";

export class EncryptionNotConfiguredError extends Error {
  constructor() {
    super(
      "IDENTIFIER_ENCRYPTION_KEY is not set, so statutory identifiers cannot be stored. Generate one with " +
        '`node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'base64\'))"`. ' +
        "Storing these numbers unencrypted is not offered as a fallback.",
    );
    this.name = "EncryptionNotConfiguredError";
  }
}

export interface IdentifierCrypto {
  encrypt(plaintext: string): string;
  decrypt(envelope: string): string;
  /** Deterministic, keyed, and therefore safe to index and compare. */
  fingerprint(kind: string, normalized: string): string;
  matchesFingerprint(kind: string, normalized: string, fingerprint: string): boolean;
}

function readKey(env: Record<string, string | undefined>): Buffer | null {
  const raw = env.IDENTIFIER_ENCRYPTION_KEY?.trim();
  if (raw === undefined || raw === "") return null;
  const key = Buffer.from(raw, "base64");
  if (key.length !== KEY_BYTES) {
    throw new Error(
      `IDENTIFIER_ENCRYPTION_KEY must decode to ${KEY_BYTES} bytes (got ${key.length}). It should be 32 random bytes, base64 encoded.`,
    );
  }
  return key;
}

export function isEncryptionConfigured(env: Record<string, string | undefined> = process.env): boolean {
  try {
    return readKey(env) !== null;
  } catch {
    return false;
  }
}

/**
 * Build the crypto helpers from the configured key.
 *
 * The HMAC key is derived from the encryption key rather than configured separately, so there is
 * one secret to manage; it is domain-separated so the two uses can never collide.
 */
export function createIdentifierCrypto(env: Record<string, string | undefined> = process.env): IdentifierCrypto {
  const key = readKey(env);
  if (key === null) throw new EncryptionNotConfiguredError();
  const macKey = createHmac("sha256", key).update("supplychainpulse:identifier-fingerprint:v1").digest();

  return {
    encrypt(plaintext: string): string {
      // A fresh IV per value. Reuse under GCM leaks the key stream and forges authentication.
      const iv = randomBytes(IV_BYTES);
      const cipher = createCipheriv(ALGORITHM, key, iv);
      const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
      const tag = cipher.getAuthTag();
      return [VERSION, iv.toString("base64"), tag.toString("base64"), ciphertext.toString("base64")].join(".");
    },

    decrypt(envelope: string): string {
      const parts = envelope.split(".");
      if (parts.length !== 4 || parts[0] !== VERSION) {
        throw new Error("Unrecognised ciphertext envelope — wrong format or a different key version.");
      }
      const [, iv, tag, ciphertext] = parts;
      const decipher = createDecipheriv(ALGORITHM, key, Buffer.from(iv, "base64"));
      decipher.setAuthTag(Buffer.from(tag, "base64"));
      // Throws if the ciphertext or the tag was tampered with, which is the point of GCM.
      return Buffer.concat([decipher.update(Buffer.from(ciphertext, "base64")), decipher.final()]).toString("utf8");
    },

    fingerprint(kind: string, normalized: string): string {
      return createHmac("sha256", macKey).update(`${kind}:${normalized}`).digest("hex");
    },

    matchesFingerprint(kind: string, normalized: string, fingerprint: string): boolean {
      const expected = Buffer.from(this.fingerprint(kind, normalized), "hex");
      const provided = Buffer.from(fingerprint, "hex");
      return expected.length === provided.length && timingSafeEqual(expected, provided);
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Masking
// ---------------------------------------------------------------------------------------------------------------------

/**
 * How much of each identifier may be shown without revealing it.
 *
 * The rule is "enough to recognise, not enough to reuse". A bank account shows its last four so a
 * clerk can tell two accounts apart; a GSTIN keeps its state code and check character because those
 * are structural rather than secret, and hides the PAN embedded in the middle — which is the part
 * that identifies the holder.
 */
export function maskIdentifier(kind: string, normalized: string): string {
  const length = normalized.length;
  if (length === 0) return "";

  switch (kind) {
    case "bank_account":
      // Last four only: the industry convention, and enough to distinguish accounts.
      return length <= 4 ? "*".repeat(length) : `${"*".repeat(length - 4)}${normalized.slice(-4)}`;
    case "gstin":
      // Keep the state code and the trailing structure; hide the embedded PAN.
      return length === 15 ? `${normalized.slice(0, 2)}${"*".repeat(10)}${normalized.slice(12)}` : maskMiddle(normalized);
    case "pan":
    case "tan":
    case "iec":
      // First and last character only: enough to match against a document in hand.
      return `${normalized.slice(0, 1)}${"*".repeat(Math.max(length - 2, 0))}${normalized.slice(-1)}`;
    case "lei":
    case "cin":
    case "duns":
    case "ein":
    case "udyam":
    case "ifsc":
    case "vat_eu":
      return maskMiddle(normalized);
    default:
      return maskMiddle(normalized);
  }
}

function maskMiddle(value: string): string {
  if (value.length <= 6) return "*".repeat(value.length);
  return `${value.slice(0, 3)}${"*".repeat(value.length - 6)}${value.slice(-3)}`;
}

/**
 * Identifier facts can themselves contain an identifier — a GSTIN reports the PAN embedded in it,
 * which is precisely the part masking hides. Redact those before anything is stored or displayed.
 */
const SENSITIVE_FACT_KEYS = new Set(["embeddedPan", "registrationNumber", "serial", "branchCode"]);

export function redactFacts(facts: Record<string, string>): Record<string, string> {
  const safe: Record<string, string> = {};
  for (const [key, value] of Object.entries(facts)) {
    safe[key] = SENSITIVE_FACT_KEYS.has(key) ? maskMiddle(value) : value;
  }
  return safe;
}

/**
 * Strip identifier-shaped strings out of a message before it is logged or returned.
 *
 * Error text is the quietest leak there is: it travels to logs, to monitoring, to a screenshot in a
 * support ticket. Cross-check messages legitimately name the numbers that disagree when shown to
 * the person who just typed them, and must not carry them anywhere else.
 */
const IDENTIFIER_SHAPES = [
  /\b[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]\b/g, // GSTIN
  /\b[A-Z]{5}[0-9]{4}[A-Z]\b/g, // PAN / IEC
  /\b[A-Z]{4}[0-9]{5}[A-Z]\b/g, // TAN
  /\b[A-Z0-9]{18}[0-9]{2}\b/g, // LEI
  /\b[0-9]{9,18}\b/g, // bank account, DUNS, EIN
];

export function redactIdentifiers(message: string): string {
  return IDENTIFIER_SHAPES.reduce(
    (text, pattern) => text.replace(pattern, (match) => maskMiddle(match)),
    message,
  );
}
