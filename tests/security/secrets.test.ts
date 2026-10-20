/**
 * Encryption, fingerprinting and masking of statutory identifiers.
 *
 * The properties worth pinning are the ones whose failure is invisible: ciphertext that repeats,
 * a tampered value that decrypts anyway, a fingerprint that leaks the input, and a mask that leaves
 * enough to reuse.
 */
import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  createIdentifierCrypto,
  EncryptionNotConfiguredError,
  isEncryptionConfigured,
  maskIdentifier,
  redactFacts,
  redactIdentifiers,
} from "@/lib/security/secrets";

const env = { IDENTIFIER_ENCRYPTION_KEY: randomBytes(32).toString("base64") };
const crypto = createIdentifierCrypto(env);

describe("configuration", () => {
  it("refuses to work unconfigured rather than falling back to plaintext", () => {
    expect(isEncryptionConfigured({})).toBe(false);
    expect(() => createIdentifierCrypto({})).toThrow(EncryptionNotConfiguredError);
  });

  it("rejects a key of the wrong length instead of silently weakening", () => {
    expect(() => createIdentifierCrypto({ IDENTIFIER_ENCRYPTION_KEY: Buffer.from("short").toString("base64") })).toThrow(
      /must decode to 32 bytes/,
    );
  });
});

describe("encryption", () => {
  it("round-trips a value", () => {
    expect(crypto.decrypt(crypto.encrypt("29AAGCB7383J1Z4"))).toBe("29AAGCB7383J1Z4");
  });

  it("produces different ciphertext for the same value every time", () => {
    const first = crypto.encrypt("AAGCB7383J");
    const second = crypto.encrypt("AAGCB7383J");

    // A fresh IV per value. Identical ciphertexts would reveal which counterparties share a number.
    expect(first).not.toBe(second);
    expect(crypto.decrypt(first)).toBe(crypto.decrypt(second));
  });

  it("refuses a tampered ciphertext rather than returning different plaintext", () => {
    const envelope = crypto.encrypt("50100123456789");
    const [version, iv, tag, ciphertext] = envelope.split(".");
    const flipped = Buffer.from(ciphertext, "base64");
    flipped[0] ^= 0xff;
    const tampered = [version, iv, tag, flipped.toString("base64")].join(".");

    // GCM authenticates: this is the difference between AES-GCM and AES-CBC here.
    expect(() => crypto.decrypt(tampered)).toThrow();
  });

  it("refuses a value encrypted under a different key", () => {
    const other = createIdentifierCrypto({ IDENTIFIER_ENCRYPTION_KEY: randomBytes(32).toString("base64") });

    expect(() => crypto.decrypt(other.encrypt("AAGCB7383J"))).toThrow();
  });

  it("rejects an unrecognised envelope", () => {
    expect(() => crypto.decrypt("not-an-envelope")).toThrow(/Unrecognised ciphertext envelope/);
  });
});

describe("fingerprints", () => {
  it("is deterministic, so it can index and compare", () => {
    expect(crypto.fingerprint("pan", "AAGCB7383J")).toBe(crypto.fingerprint("pan", "AAGCB7383J"));
    expect(crypto.matchesFingerprint("pan", "AAGCB7383J", crypto.fingerprint("pan", "AAGCB7383J"))).toBe(true);
  });

  it("separates kinds, so the same digits under two schemes do not collide", () => {
    expect(crypto.fingerprint("pan", "AAGCB7383J")).not.toBe(crypto.fingerprint("iec", "AAGCB7383J"));
  });

  it("differs under a different key — which is what stops an offline dictionary attack", () => {
    const other = createIdentifierCrypto({ IDENTIFIER_ENCRYPTION_KEY: randomBytes(32).toString("base64") });

    // A PAN has roughly a billion possibilities. An unkeyed hash would be enumerable on a laptop,
    // so the fingerprint must depend on a secret the holder of the database does not have.
    expect(other.fingerprint("pan", "AAGCB7383J")).not.toBe(crypto.fingerprint("pan", "AAGCB7383J"));
  });

  it("does not match a different value", () => {
    expect(crypto.matchesFingerprint("pan", "AAPFU0939F", crypto.fingerprint("pan", "AAGCB7383J"))).toBe(false);
  });
});

describe("masking", () => {
  it("shows the last four of a bank account and nothing more", () => {
    expect(maskIdentifier("bank_account", "50100123456789")).toBe("**********6789");
  });

  it("keeps a GSTIN's structure but hides the PAN embedded in it", () => {
    const masked = maskIdentifier("gstin", "29AAGCB7383J1Z4");

    expect(masked).toBe("29**********1Z4");
    // The embedded PAN is the part that identifies the holder, so it must not survive masking.
    expect(masked).not.toContain("AAGCB7383J");
  });

  it("leaves a PAN unusable", () => {
    const masked = maskIdentifier("pan", "AAGCB7383J");

    expect(masked).toBe("A********J");
    expect(masked).not.toContain("AGCB7383");
  });

  it("never returns the original value for any kind", () => {
    const samples: Array<[string, string]> = [
      ["gstin", "29AAGCB7383J1Z4"],
      ["pan", "AAGCB7383J"],
      ["tan", "BLRA12345B"],
      ["lei", "253400V1H6ART1UQ0N98"],
      ["bank_account", "50100123456789"],
      ["cin", "U72200KA2013PTC097389"],
      ["ifsc", "HDFC0001234"],
    ];
    for (const [kind, value] of samples) {
      expect(maskIdentifier(kind, value), kind).not.toBe(value);
      expect(maskIdentifier(kind, value)).toContain("*");
    }
  });

  it("masks a short value completely rather than revealing most of it", () => {
    expect(maskIdentifier("bank_account", "1234")).toBe("****");
  });
});

describe("redaction", () => {
  it("hides the PAN a GSTIN reports about itself", () => {
    const facts = redactFacts({ state: "Karnataka", embeddedPan: "AAGCB7383J", entityType: "Company" });

    expect(facts.state).toBe("Karnataka");
    expect(facts.entityType).toBe("Company");
    expect(facts.embeddedPan).not.toBe("AAGCB7383J");
  });

  it("strips identifier-shaped strings out of messages bound for logs", () => {
    const message = "The GSTIN contains PAN AAPFU0939F, but the PAN supplied is AAGCB7383J.";

    const safe = redactIdentifiers(message);

    expect(safe).not.toContain("AAPFU0939F");
    expect(safe).not.toContain("AAGCB7383J");
    // Still readable enough to act on.
    expect(safe).toContain("The GSTIN contains PAN");
  });

  it("redacts bank-account-shaped digit runs", () => {
    expect(redactIdentifiers("Credited to 50100123456789 today")).not.toContain("50100123456789");
  });

  it("leaves ordinary text alone", () => {
    expect(redactIdentifiers("No identifiers here at all.")).toBe("No identifiers here at all.");
  });
});
