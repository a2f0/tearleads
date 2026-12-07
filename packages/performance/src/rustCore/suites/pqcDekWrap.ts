import type { PqcServiceClient } from "@tearleads/core";
import type { RecipientEntry } from "@tearleads/crypto";

/**
 * The DEK wrap that `@tearleads/crypto` builds around ML-KEM-1024, written
 * directly against `@tearleads/core`: the Rust arm of the two wrap operations.
 */

const AES_GCM_IV_BYTES = 12;
const AES_GCM_TAG_BYTES = 16;
const ML_KEM1024_PK_OFFSET = 1536;
const ML_KEM1024_PUBLIC_KEY_BYTES = 1568;
const ML_KEM1024_SECRET_KEY_BYTES = 3168;
const ML_KEM1024_CIPHERTEXT_BYTES = 1568;

async function toSha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", bytes.slice()),
  );
  return Buffer.from(digest).toString("hex");
}

export async function wrapDekWithCore(
  pqc: PqcServiceClient,
  dek: Uint8Array,
  publicKey: Uint8Array,
): Promise<RecipientEntry[]> {
  if (dek.length === 0) {
    throw new Error("Wrapped key material must not be empty");
  }
  if (publicKey.length !== ML_KEM1024_PUBLIC_KEY_BYTES) {
    throw new Error("Recipient public key has invalid length");
  }
  const keyFingerprint = await toSha256Hex(publicKey);
  const { ciphertext, sharedSecret } = pqc.mlKem1024Encapsulate({ publicKey });
  const wrappingKey = await crypto.subtle.importKey(
    "raw",
    sharedSecret.slice(),
    "AES-GCM",
    false,
    ["encrypt"],
  );
  const iv = ciphertext.slice(0, AES_GCM_IV_BYTES);
  const wrappedKey = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv },
      wrappingKey,
      dek.slice(),
    ),
  );
  return [
    {
      keyFingerprint,
      kemCipherText: ciphertext,
      wrappedKey,
    },
  ];
}

export async function unwrapDekWithCore(
  pqc: PqcServiceClient,
  recipients: readonly RecipientEntry[],
  secretKey: Uint8Array,
): Promise<Uint8Array> {
  if (secretKey.length !== ML_KEM1024_SECRET_KEY_BYTES) {
    throw new Error("ML-KEM-1024 secret key has invalid length");
  }
  const publicKey = secretKey.slice(
    ML_KEM1024_PK_OFFSET,
    ML_KEM1024_PK_OFFSET + ML_KEM1024_PUBLIC_KEY_BYTES,
  );
  const keyFingerprint = await toSha256Hex(publicKey);
  const recipient = recipients.find((r) => r.keyFingerprint === keyFingerprint);
  if (!recipient) {
    throw new Error("No matching recipient entry found for this secret key");
  }
  const { kemCipherText, wrappedKey } = recipient;
  if (kemCipherText.length !== ML_KEM1024_CIPHERTEXT_BYTES) {
    throw new Error("Recipient KEM ciphertext has invalid length");
  }
  if (wrappedKey.length < AES_GCM_TAG_BYTES) {
    throw new Error("Wrapped key ciphertext is too short");
  }
  const { sharedSecret } = pqc.mlKem1024Decapsulate({
    ciphertext: kemCipherText,
    secretKey,
  });
  const wrappingKey = await crypto.subtle.importKey(
    "raw",
    sharedSecret.slice(),
    "AES-GCM",
    false,
    ["decrypt"],
  );
  const iv = kemCipherText.slice(0, AES_GCM_IV_BYTES);
  const dek = new Uint8Array(
    await crypto.subtle.decrypt(
      { name: "AES-GCM", iv },
      wrappingKey,
      wrappedKey.slice(),
    ),
  );
  if (dek.length === 0) {
    throw new Error("Wrapped key material is empty");
  }
  return dek;
}
