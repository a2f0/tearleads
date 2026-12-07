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
 * The most recipients one core call wraps for. A request is copied into the
 * core's linear memory, which never shrinks, and each recipient adds a
 * 1,568-byte public key to it and as large a ciphertext to the response:
 * about 200 KiB each way at this count.
 */
const RECIPIENTS_PER_CALL = 128;

/**
 * Wrap an existing DEK for multiple recipients using ML-KEM-1024.
 * Unlike encryptForRecipients, this does not encrypt a payload —
 * it only wraps the key material for each recipient.
 *
 * One core call encapsulates to each recipient, fingerprints its public key,
 * and seals the DEK under the shared secret, which never reaches JavaScript.
 * A longer list crosses `RECIPIENTS_PER_CALL` at a time: the core refuses a
 * repeated key within a call, and this refuses one across calls.
 */
export async function wrapDekForRecipients(
  dek: Uint8Array,
  recipientPublicKeys: Uint8Array[],
): Promise<RecipientEntry[]> {
  const wrapped: RecipientEntry[] = [];
  // An empty list still makes its one call, which the core refuses.
  for (
    let start = 0;
    start === 0 || start < recipientPublicKeys.length;
    start += RECIPIENTS_PER_CALL
  ) {
    const response = envelopeClient.wrapDek({
      dek,
      recipients: recipientPublicKeys
        .slice(start, start + RECIPIENTS_PER_CALL)
        .map((publicKey) => ({ publicKey })),
    });
    if (response.refusal !== WrapDekRefusal.UNSPECIFIED) {
      throw new Error(
        wrapRefusalMessage(
          response.refusal,
          start + response.refusedRecipientIndex,
        ),
      );
    }
    for (const entry of response.wrapped) {
      wrapped.push({
        keyFingerprint: entry.keyFingerprint,
        kemCipherText: entry.kemCiphertext,
        wrappedKey: entry.wrappedKey,
      });
    }
  }
  if (
    new Set(wrapped.map((entry) => entry.keyFingerprint)).size !==
    wrapped.length
  ) {
    throw new Error(wrapRefusalMessage(WrapDekRefusal.DUPLICATE_RECIPIENT, 0));
  }
  return wrapped;
}
