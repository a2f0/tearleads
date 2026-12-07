import { UnwrapDekRefusal } from "@tearleads/core";
import { envelopeClient } from "../primitives/envelopeClient";
import { toFingerprint } from "../primitives/fingerprint";
import { aesGcmAuthenticationError } from "../primitives/symmetric";
import {
  ML_KEM1024_PUBLIC_KEY_BYTES,
  ML_KEM1024_SECRET_KEY_BYTES,
} from "./generateKeyPair";
import type { RecipientEntry } from "./types";

/** ML-KEM-1024 secret key layout: dk_pke (1536 bytes) || ek_pke (1568 bytes) || H(ek) || z */
const ML_KEM1024_PK_OFFSET = 1536;

/**
 * The entries worth sending to the core. It finds the entry for `secretKey`
 * by fingerprint itself, but every entry sent is copied across the boundary,
 * and a principal's list holds one entry per member. A longer list is
 * narrowed here to the first entry the core would pick.
 */
async function entriesToUnwrap(
  recipients: readonly RecipientEntry[],
  secretKey: Uint8Array,
): Promise<readonly RecipientEntry[]> {
  if (
    recipients.length <= 1 ||
    secretKey.length !== ML_KEM1024_SECRET_KEY_BYTES
  ) {
    // One entry, or a key the core refuses before it looks at any entry.
    return recipients.slice(0, 1);
  }
  const keyFingerprint = await toFingerprint(
    secretKey.subarray(
      ML_KEM1024_PK_OFFSET,
      ML_KEM1024_PK_OFFSET + ML_KEM1024_PUBLIC_KEY_BYTES,
    ),
  );
  const match = recipients.find(
    (recipient) => recipient.keyFingerprint === keyFingerprint,
  );
  return match ? [match] : [];
}

/**
 * Unwraps the entry wrapped to `secretKey`'s public key. One core call
 * fingerprints that public key, checks it against the entry, decapsulates,
 * and opens the wrapped key; the shared secret never reaches JavaScript. A
 * wrapped key that fails authentication rejects with an `OperationError`, as
 * WebCrypto reported it.
 */
export async function unwrapRecipientKey(
  recipients: readonly RecipientEntry[],
  secretKey: Uint8Array,
  wrappedKeyTooShortMessage: string,
): Promise<Uint8Array> {
  const entries = await entriesToUnwrap(recipients, secretKey);
  const response = envelopeClient.unwrapDek({
    recipients: entries.map((recipient) => ({
      keyFingerprint: recipient.keyFingerprint,
      kemCiphertext: recipient.kemCipherText,
      wrappedKey: recipient.wrappedKey,
    })),
    secretKey,
  });
  switch (response.refusal) {
    case UnwrapDekRefusal.UNSPECIFIED:
      return response.dek;
    case UnwrapDekRefusal.SECRET_KEY_LENGTH:
      throw new Error("ML-KEM-1024 secret key has invalid length");
    case UnwrapDekRefusal.NO_MATCHING_RECIPIENT:
      throw new Error("No matching recipient entry found for this secret key");
    case UnwrapDekRefusal.KEM_CIPHERTEXT_LENGTH:
      throw new Error("Recipient KEM ciphertext has invalid length");
    case UnwrapDekRefusal.WRAPPED_KEY_TOO_SHORT:
      throw new Error(wrappedKeyTooShortMessage);
    case UnwrapDekRefusal.AUTHENTICATION_FAILED:
      throw aesGcmAuthenticationError();
    default:
      throw new Error(`Key unwrap was refused with code ${response.refusal}`);
  }
}

/**
 * Unwrap a DEK from a set of recipient entries using a recipient's ML-KEM secret key.
 * Finds the matching recipient entry by key fingerprint lookup.
 */
export async function unwrapDek(
  recipients: RecipientEntry[],
  secretKey: Uint8Array,
): Promise<Uint8Array> {
  const dek = await unwrapRecipientKey(
    recipients,
    secretKey,
    "Wrapped key ciphertext is too short",
  );
  if (dek.length === 0) {
    throw new Error("Wrapped key material is empty");
  }
  return dek;
}
