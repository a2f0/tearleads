import { base64ToBytes, bytesToBase64 } from "@tearleads/encoding";
import { bytesToHex } from "../../primitives/hex";
import {
  AES_256_KEY_BYTES,
  decryptWithDek,
  encryptWithDek,
} from "../../primitives/symmetric";
import { encodeArtifactJson } from "../core/artifactJson";
import {
  computeKeyingDomainHash,
  serializeKeyingCanonicalJson,
} from "../core/canonical";
import { digestHex } from "../core/coreKeying";
import { throwCoreRefusal } from "../core/coreRefusal";
import { documentKeyingClient } from "../core/documentKeyingClient";
import { throwVerification } from "../core/shared";
import {
  assertDocumentContentKeyMatchesCommitment,
  deriveDocumentContentKeyArtifactSealKey,
} from "./documentContentKeyCommitment";
import {
  decodeDocumentContentKeyKeyringPlaintext,
  encodeDocumentContentKeyKeyringEntries,
} from "./documentContentKeyKeyringCodec";
import {
  DOCUMENT_CONTENT_KEY_KEYRING_SEAL_SUITE,
  type DocumentContentKeyKeyring,
  type DocumentContentKeyKeyringEntry,
  isVerifiedDocumentContentKeyKeyringEntryForDocument,
  makeVerifiedDocumentContentKeyKeyringEntry,
  sameBytes,
  type VerifiedDocumentContentKeyKeyringEntry,
} from "./documentContentKeyTypes";
import {
  asDouble,
  type CrossedKeyring,
  crossKeyring,
  KEYRING_RECORD_BOUND,
  type KeyringView,
  keyringFromView,
  measuredSealedText,
  outcomeValue,
  sealedTextOf,
} from "./documentContentKeyWire";

export {
  DOCUMENT_CONTENT_KEY_KEYRING_ENTRY_BYTES,
  DOCUMENT_CONTENT_KEY_KEYRING_FORMAT_VERSION,
  DOCUMENT_CONTENT_KEY_KEYRING_HEADER_BYTES,
} from "./documentContentKeyKeyringCodec";

const TEXT_ENCODER = new TextEncoder();
const LABEL = "document content-key keyring";

/*
 * A sealed keyring is normalized, hashed, and held to its length by
 * `@tearleads/core` (`keying/document/content_key_keyring.rs`). Sealing and
 * opening one take the document's content key, which stays here.
 */

/**
 * The length of a keyring sealed at `contentKeyEpoch`, which holds one entry
 * for each epoch before it. Refuses an epoch no keyring is sealed at.
 */
export function expectedSealedDocumentContentKeyKeyringBytes(
  contentKeyEpoch: number,
): number {
  const { outcome } =
    documentKeyingClient.expectedSealedDocumentContentKeyKeyringBytes({
      contentKeyEpoch: asDouble(contentKeyEpoch),
    });
  if (outcome.case !== "byteLength") {
    return throwCoreRefusal(outcome.value);
  }
  return outcome.value;
}

function keyringAdditionalData(input: {
  readonly documentId: string;
  readonly contentKeyEpoch: number;
  readonly contentKeyCommitment: string;
}): Uint8Array<ArrayBuffer> {
  return TEXT_ENCODER.encode(
    serializeKeyingCanonicalJson({
      domain: "tearleads.document-content-key-keyring.aad",
      payload: {
        version: 1,
        sealingSuite: DOCUMENT_CONTENT_KEY_KEYRING_SEAL_SUITE,
        documentId: input.documentId,
        contentKeyEpoch: input.contentKeyEpoch,
        contentKeyCommitment: input.contentKeyCommitment,
      },
    }),
  );
}

function normalizeCrossedKeyring(
  crossed: CrossedKeyring,
): DocumentContentKeyKeyring {
  const { outcome } = documentKeyingClient.normalizeDocumentContentKeyKeyring({
    keyring: crossed.keyring,
    ...measuredSealedText(crossed),
  });
  return keyringFromView(
    outcomeValue<KeyringView>(outcome),
    sealedTextOf(crossed),
  );
}

export function normalizeDocumentContentKeyKeyring(
  value: unknown,
): DocumentContentKeyKeyring {
  return normalizeCrossedKeyring(crossKeyring(value));
}

/**
 * Holds a keyring's sealed text to `contentKeyEpoch`: canonical base64 of
 * exactly the length a keyring sealed at that epoch has.
 */
export function assertSealedDocumentContentKeyKeyringLength(
  keyring: DocumentContentKeyKeyring,
  contentKeyEpoch: number,
): void {
  const crossed = crossKeyring({
    sealed: keyring.sealed,
    contentKeyEpoch: keyring.contentKeyEpoch,
  });
  const { refusal } =
    documentKeyingClient.checkSealedDocumentContentKeyKeyringLength({
      keyring: crossed.keyring,
      contentKeyEpoch: asDouble(contentKeyEpoch),
      ...measuredSealedText(crossed),
    });
  if (refusal !== undefined) {
    throwCoreRefusal(refusal);
  }
}

/**
 * The hash a bundle commits to as its `sealedKeyringHash`. A keyring that
 * crosses whole is normalized and hashed in one call; one whose sealed text
 * is too long to is normalized there and hashed here, in pieces.
 */
export async function computeDocumentContentKeyKeyringHash(
  value: unknown,
): Promise<string> {
  const crossed = crossKeyring(value);
  if (crossed.kind === "whole") {
    const { outcome } = documentKeyingClient.documentContentKeyKeyringHash({
      keyring: crossed.keyring,
    });
    return digestHex(outcome);
  }
  return computeKeyingDomainHash(
    "tearleads.keying.document-content-key-keyring",
    { ...normalizeCrossedKeyring(crossed) },
  );
}

const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;

async function assertSealableEntries(input: {
  readonly documentId: string;
  readonly entries: readonly VerifiedDocumentContentKeyKeyringEntry[];
  readonly contentKeyEpoch: number;
  readonly successorContentKey: Uint8Array;
  readonly successorContentKeyCommitment: string;
}): Promise<void> {
  // Refuses an epoch no keyring is sealed at; the length is checked later.
  expectedSealedDocumentContentKeyKeyringBytes(input.contentKeyEpoch);
  if (input.entries.length !== input.contentKeyEpoch - 1) {
    throwVerification(
      "invalid_shape",
      `${LABEL} must contain exactly one entry per predecessor epoch`,
    );
  }
  await assertDocumentContentKeyMatchesCommitment({
    contentKey: input.successorContentKey,
    contentKeyCommitment: input.successorContentKeyCommitment,
    contentKeyEpoch: input.contentKeyEpoch,
    documentId: input.documentId,
  });
  const seenMaterial = new Set([bytesToHex(input.successorContentKey)]);
  const seenCommitments = new Set([input.successorContentKeyCommitment]);
  for (const [index, entry] of input.entries.entries()) {
    const expectedEpoch = index + 1;
    if (entry.contentKeyEpoch !== expectedEpoch) {
      throwVerification(
        "invalid_shape",
        `${LABEL} entry ${index} must carry epoch ${expectedEpoch}`,
      );
    }
    if (entry.keyMaterial.byteLength !== AES_256_KEY_BYTES) {
      throwVerification(
        "invalid_shape",
        `${LABEL} entry ${index} key material must be 32 bytes`,
      );
    }
    if (!SHA256_HEX_PATTERN.test(entry.contentKeyCommitment)) {
      throwVerification(
        "hash_mismatch",
        `${LABEL} entry ${index} commitment must be a 64-character lowercase hex hash`,
      );
    }
    if (
      !isVerifiedDocumentContentKeyKeyringEntryForDocument(
        entry,
        input.documentId,
      )
    ) {
      throwVerification(
        "hash_mismatch",
        `${LABEL} entry ${index} must be verified for this document before sealing`,
      );
    }
    const materialHex = bytesToHex(entry.keyMaterial);
    if (
      seenMaterial.has(materialHex) ||
      seenCommitments.has(entry.contentKeyCommitment)
    ) {
      throwVerification(
        "key_epoch_reuse",
        `${LABEL} entry ${index} reuses key material or commitment`,
      );
    }
    seenMaterial.add(materialHex);
    seenCommitments.add(entry.contentKeyCommitment);
  }
}

async function withKeyringSealKey<T>(
  input: {
    readonly contentKey: Uint8Array;
    readonly contentKeyEpoch: number;
    readonly documentId: string;
  },
  fn: (sealKey: Uint8Array) => Promise<T>,
): Promise<T> {
  const sealKey = deriveDocumentContentKeyArtifactSealKey({
    ...input,
    purpose: "keyring",
  });
  try {
    return await fn(sealKey);
  } finally {
    sealKey.fill(0);
  }
}

/**
 * Seals all predecessor DEKs `1..(contentKeyEpoch - 1)` under the current
 * `successorContentKey`. Every entry must have been minted by
 * `verifyDocumentContentKeyKeyringEntry` for the same `documentId` so an
 * honest rotator can never republish an unverified or mutated DEK.
 */
export async function sealDocumentContentKeyKeyring(input: {
  readonly documentId: string;
  readonly entries: readonly VerifiedDocumentContentKeyKeyringEntry[];
  readonly contentKeyEpoch: number;
  readonly successorContentKey: Uint8Array;
  readonly successorContentKeyCommitment: string;
}): Promise<DocumentContentKeyKeyring> {
  await assertSealableEntries(input);
  const metadata = {
    documentId: input.documentId,
    contentKeyEpoch: input.contentKeyEpoch,
    contentKeyCommitment: input.successorContentKeyCommitment,
  };
  const encodedPlaintext = encodeDocumentContentKeyKeyringEntries(
    input.entries,
  );
  let encrypted: Awaited<ReturnType<typeof encryptWithDek>>;
  try {
    encrypted = await withKeyringSealKey(
      {
        contentKey: input.successorContentKey,
        contentKeyEpoch: input.contentKeyEpoch,
        documentId: input.documentId,
      },
      (sealKey) =>
        encryptWithDek(
          encodedPlaintext,
          sealKey,
          keyringAdditionalData(metadata),
        ),
    );
  } finally {
    encodedPlaintext.fill(0);
  }
  const keyring: DocumentContentKeyKeyring = {
    version: 1,
    sealingSuite: DOCUMENT_CONTENT_KEY_KEYRING_SEAL_SUITE,
    documentId: input.documentId,
    contentKeyEpoch: input.contentKeyEpoch,
    contentKeyCommitment: input.successorContentKeyCommitment,
    iv: bytesToBase64(encrypted.iv),
    sealed: bytesToBase64(encrypted.ciphertext),
  };
  assertSealedDocumentContentKeyKeyringLength(keyring, input.contentKeyEpoch);
  const reopened = await openDocumentContentKeyKeyring({
    contentKeyEpoch: input.contentKeyEpoch,
    keyring,
    successorContentKey: input.successorContentKey,
  });
  try {
    for (const [index, entry] of reopened.entries()) {
      const sealedEntry = input.entries[index];
      if (
        !sealedEntry ||
        entry.contentKeyEpoch !== sealedEntry.contentKeyEpoch ||
        entry.contentKeyCommitment !== sealedEntry.contentKeyCommitment ||
        !sameBytes(entry.keyMaterial, sealedEntry.keyMaterial)
      ) {
        throwVerification(
          "hash_mismatch",
          `${LABEL} failed local round-trip verification`,
        );
      }
    }
  } finally {
    for (const entry of reopened) entry.keyMaterial.fill(0);
  }
  return keyring;
}

export async function openDocumentContentKeyKeyring(input: {
  readonly contentKeyEpoch: number;
  readonly keyring: DocumentContentKeyKeyring;
  readonly successorContentKey: Uint8Array;
}): Promise<DocumentContentKeyKeyringEntry[]> {
  const keyring = normalizeDocumentContentKeyKeyring(input.keyring);
  assertSealedDocumentContentKeyKeyringLength(keyring, input.contentKeyEpoch);
  await assertDocumentContentKeyMatchesCommitment({
    contentKey: input.successorContentKey,
    contentKeyCommitment: keyring.contentKeyCommitment,
    contentKeyEpoch: keyring.contentKeyEpoch,
    documentId: keyring.documentId,
  });
  const plaintext = await withKeyringSealKey(
    {
      contentKey: input.successorContentKey,
      contentKeyEpoch: keyring.contentKeyEpoch,
      documentId: keyring.documentId,
    },
    (sealKey) =>
      decryptWithDek(
        {
          iv: base64ToBytes(keyring.iv),
          ciphertext: base64ToBytes(keyring.sealed),
        },
        sealKey,
        keyringAdditionalData(keyring),
      ).catch(() =>
        throwVerification(
          "hash_mismatch",
          `${LABEL} does not authenticate for its document and content-key epoch`,
        ),
      ),
  );
  try {
    return decodeDocumentContentKeyKeyringPlaintext(
      plaintext,
      input.contentKeyEpoch,
    );
  } finally {
    plaintext.fill(0);
  }
}

/**
 * Verifies that one recovered keyring entry's key material matches both its
 * own embedded commitment and the authoritative commitment stored for that
 * epoch, returning a document-bound verified entry that can be re-sealed
 * without redundant HKDF re-derivation.
 */
export async function verifyDocumentContentKeyKeyringEntry(input: {
  readonly documentId: string;
  readonly entry: DocumentContentKeyKeyringEntry;
  readonly expectedCommitment: string;
}): Promise<VerifiedDocumentContentKeyKeyringEntry> {
  // The core compares the commitments and words the refusal; `epochText` is
  // how the refusal prints the entry's epoch.
  const { refusal } = documentKeyingClient.checkDocumentContentKeyKeyringEntry({
    entry: encodeArtifactJson(
      {
        contentKeyCommitment: input.entry.contentKeyCommitment,
        expectedCommitment: input.expectedCommitment,
        epochText: `${input.entry.contentKeyEpoch}`,
      },
      KEYRING_RECORD_BOUND,
    ),
  });
  if (refusal !== undefined) {
    throwCoreRefusal(refusal);
  }
  await assertDocumentContentKeyMatchesCommitment({
    contentKey: input.entry.keyMaterial,
    contentKeyCommitment: input.entry.contentKeyCommitment,
    contentKeyEpoch: input.entry.contentKeyEpoch,
    documentId: input.documentId,
  });
  return makeVerifiedDocumentContentKeyKeyringEntry(
    input.entry,
    input.documentId,
  );
}
