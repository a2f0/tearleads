import {
  AES_256_KEY_BYTES,
  AES_GCM_IV_BYTES,
  AES_GCM_TAG_BYTES,
} from "../primitives/symmetric";
import { ML_KEM1024_SECRET_KEY_BYTES } from "./generateKeyPair";
import type { EncryptedEnvelope } from "./types";
import { unwrapRecipientKey } from "./unwrapDek";

/**
 * Decrypt an envelope using a recipient's ML-KEM secret key.
 * Finds the matching recipient entry by key fingerprint lookup.
 */
export async function decryptAsRecipient(
  envelope: EncryptedEnvelope,
  secretKey: Uint8Array,
): Promise<Uint8Array<ArrayBuffer>> {
  if (secretKey.length !== ML_KEM1024_SECRET_KEY_BYTES) {
    throw new Error("ML-KEM-1024 secret key has invalid length");
  }
  if (envelope.iv.length !== AES_GCM_IV_BYTES) {
    throw new Error("Encrypted envelope IV has invalid length");
  }
  if (envelope.ciphertext.length < AES_GCM_TAG_BYTES) {
    throw new Error("Encrypted envelope ciphertext is too short");
  }

  const payloadKey = await unwrapRecipientKey(
    envelope.recipients,
    secretKey,
    "Wrapped payload key ciphertext is too short",
  );
  if (payloadKey.length !== AES_256_KEY_BYTES) {
    throw new Error("Wrapped payload key has invalid length");
  }

  const aesKey = await crypto.subtle.importKey(
    "raw",
    payloadKey.slice(),
    "AES-GCM",
    false,
    ["decrypt"],
  );
  return new Uint8Array(
    await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: envelope.iv.slice() },
      aesKey,
      envelope.ciphertext.slice(),
    ),
  );
}
