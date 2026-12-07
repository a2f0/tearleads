import { WrapDekRefusal } from "@tearleads/core";
import { envelopeClient } from "../primitives/envelopeClient";
import type { RecipientEntry } from "./types";

function wrapRefusalMessage(refusal: WrapDekRefusal, index: number): string {
  switch (refusal) {
    case WrapDekRefusal.EMPTY_KEY:
      return "Wrapped key material must not be empty";
    case WrapDekRefusal.NO_RECIPIENTS:
      return "At least one recipient public key is required";
    case WrapDekRefusal.PUBLIC_KEY_LENGTH:
      return `Recipient public key[${index}] has invalid length`;
    case WrapDekRefusal.DUPLICATE_RECIPIENT:
      return "Recipient public keys must be unique";
    default:
      return `Key wrap was refused with code ${refusal}`;
  }
}

/**
 * Wrap an existing DEK for multiple recipients using ML-KEM-1024.
 * Unlike encryptForRecipients, this does not encrypt a payload —
 * it only wraps the key material for each recipient.
 *
 * One core call encapsulates to every recipient, fingerprints its public key,
 * and seals the DEK under the shared secret, which never reaches JavaScript.
 */
export async function wrapDekForRecipients(
  dek: Uint8Array,
  recipientPublicKeys: Uint8Array[],
): Promise<RecipientEntry[]> {
  const response = envelopeClient.wrapDek({
    dek,
    recipients: recipientPublicKeys.map((publicKey) => ({ publicKey })),
  });
  if (response.refusal !== WrapDekRefusal.UNSPECIFIED) {
    throw new Error(
      wrapRefusalMessage(response.refusal, response.refusedRecipientIndex),
    );
  }
  return response.wrapped.map((entry) => ({
    keyFingerprint: entry.keyFingerprint,
    kemCipherText: entry.kemCiphertext,
    wrappedKey: entry.wrappedKey,
  }));
}
