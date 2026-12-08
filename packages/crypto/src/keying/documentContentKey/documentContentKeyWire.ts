import type { DocumentKeyingServiceClient } from "@tearleads/core";
import { isPlainObject } from "@tearleads/validators/isPlainObject";
import {
  MAX_DOCUMENT_SYNC_AUTHORIZATION_PATH_REFS,
  MAX_DOCUMENT_SYNC_CONTENT_KEY_TARGETS,
  MAX_SEALED_DOCUMENT_CONTENT_KEY_KEYRING_BASE64_LENGTH,
  SHA256_HEX_LENGTH,
} from "@tearleads/validators/util";
import {
  type ArtifactJson,
  encodeArtifactJson,
  type KeyingArtifactBound,
} from "../core/artifactJson";
import { MAX_INLINE_JSON_LENGTH } from "../core/canonicalPieces";
import { type KeyingOutcome, recordArtifactBound } from "../core/coreKeying";
import { throwCoreRefusal } from "../core/coreRefusal";
import { documentKeyingClient } from "../core/documentKeyingClient";
import {
  DOCUMENT_CONTENT_KEY_KEYRING_SEAL_SUITE,
  DOCUMENT_CONTENT_KEY_PREDECESSOR_WRAP_SUITE,
  type DocumentContentKeyKeyring,
  type DocumentContentKeyPredecessorBridge,
  type SignedDocumentContentKeyBundle,
  type UnsignedDocumentContentKeyBundle,
} from "./documentContentKeyTypes";

/*
 * How the document content-key artifacts cross into `@tearleads/core`, whose
 * `DocumentKeyingService` normalizes, hashes, and verifies them, and how
 * what it answers becomes the objects this package returns.
 *
 * A bundle and a bridge cross whole. A sealed keyring holds one entry for
 * each earlier epoch of its document, so its `sealed` text is megabytes at
 * the last epoch, more than a keying request carries: a long one crosses in
 * parts beside its keyring, and its hash is taken here in pieces.
 */

type Answer<Method extends keyof DocumentKeyingServiceClient> = ReturnType<
  DocumentKeyingServiceClient[Method]
>;

/** The value of a response's `outcome`. */
type ValueOf<Outcome> = Outcome extends {
  readonly case: "value";
  readonly value: infer Value;
}
  ? Value
  : never;

/** A bundle, a keyring, and a bridge as the core answers with one. */
export type BundleView = ValueOf<
  Answer<"normalizeDocumentContentKeyBundle">["outcome"]
>;
export type KeyringView = ValueOf<
  Answer<"normalizeDocumentContentKeyKeyring">["outcome"]
>;
export type BridgeView = ValueOf<
  Answer<"normalizeDocumentContentKeyPredecessorBridge">["outcome"]
>;
export type BundleSigningInputView = ValueOf<
  Answer<"documentContentKeyBundleSigningInput">["outcome"]
>;
export type BundleVerifiedView = ValueOf<
  Answer<"verifyDocumentContentKeyBundle">["outcome"]
>;

/** A hash in a JSON array: its characters, its quotes, and a comma. */
const HASH_ITEM_LENGTH = SHA256_HEX_LENGTH + 3;

function boundOf(label: string, collections: number): KeyingArtifactBound {
  const record = recordArtifactBound(label);
  return {
    maxLength: record.maxLength + collections,
    refuseOversize: record.refuseOversize,
  };
}

/**
 * The bound of a bundle: its scalar fields, and its two lists of manifest
 * hashes at their limits. A bundle with a longer list is refused for its
 * length if it crosses and as oversized if it does not.
 */
export const BUNDLE_BOUND: KeyingArtifactBound = boundOf(
  "document content-key bundle",
  (MAX_DOCUMENT_SYNC_AUTHORIZATION_PATH_REFS +
    MAX_DOCUMENT_SYNC_CONTENT_KEY_TARGETS) *
    HASH_ITEM_LENGTH,
);

export const BRIDGE_BOUND: KeyingArtifactBound = recordArtifactBound(
  "document content-key predecessor bridge",
);

/** The bound of a record of a few scalars about a keyring or a bridge. */
export const KEYRING_RECORD_BOUND: KeyingArtifactBound = recordArtifactBound(
  "document content-key keyring",
);

/**
 * The longest `sealed` text that crosses inside its keyring, in UTF-16 code
 * units: a keyring of about 1,500 epochs. A longer one crosses in parts.
 */
export const MAX_INLINE_SEALED_LENGTH = 128 * 1024;

const INLINE_KEYRING_BOUND: KeyingArtifactBound = boundOf(
  "document content-key keyring",
  MAX_INLINE_SEALED_LENGTH,
);

/**
 * The length of one part of a long sealed text: a multiple of four, so that
 * each part is whole base64 groups, and within
 * `MAX_SEALED_KEYRING_PART_BYTES` of the core whatever its characters are.
 */
export const SEALED_PART_LENGTH = MAX_INLINE_JSON_LENGTH;

/** What stands in a keyring for a sealed text that crosses in parts. */
const SEALED_STAND_IN = "sealed-in-parts";

/** The value of a keying answer, or the refusal it holds, thrown. */
export function outcomeValue<T>(outcome: KeyingOutcome<T>): T {
  if (outcome.case !== "value") {
    return throwCoreRefusal(outcome.value);
  }
  return outcome.value;
}

/** A number as it crosses in a `double`: itself, or not a number. */
export function asDouble(value: unknown): number {
  return typeof value === "number" ? value : Number.NaN;
}

function unsignedFields(view: BundleView): UnsignedDocumentContentKeyBundle {
  return {
    version: 1,
    documentId: view.documentId,
    organizationId: view.organizationId,
    linkSetManifestHash: view.linkSetManifestHash,
    openingContainerManifestHashes: view.openingContainerManifestHashes,
    authorizingManifestHashes: view.authorizingManifestHashes,
    contentKeyEpoch: view.contentKeyEpoch,
    contentKeyCommitment: view.contentKeyCommitment,
    predecessorBridgeHash: view.predecessorBridgeHash ?? null,
    sealedKeyringHash: view.sealedKeyringHash ?? null,
    signerUserId: view.signerUserId,
    signerDeviceId: view.signerDeviceId,
    signerKeyFingerprint: view.signerKeyFingerprint,
    signedAt: view.signedAt,
  };
}

/** The unsigned bundle the core normalized, as this package returns one. */
export function unsignedBundleFromView(
  view: BundleView | undefined,
): UnsignedDocumentContentKeyBundle {
  if (view === undefined) {
    throw new Error("@tearleads/core answered without a bundle");
  }
  return unsignedFields(view);
}

/** The signed bundle the core normalized, as this package returns one. */
export function signedBundleFromView(
  view: BundleView | undefined,
): SignedDocumentContentKeyBundle {
  if (view?.signature === undefined) {
    throw new Error("@tearleads/core answered without a signed bundle");
  }
  return { ...unsignedFields(view), signature: view.signature };
}

/**
 * The keyring the core normalized, as this package returns one. `sealed` is
 * the text of a keyring whose sealed text crossed in parts, which the core
 * does not answer with.
 */
export function keyringFromView(
  view: KeyringView,
  sealed: string | undefined,
): DocumentContentKeyKeyring {
  return {
    version: 1,
    sealingSuite: DOCUMENT_CONTENT_KEY_KEYRING_SEAL_SUITE,
    documentId: view.documentId,
    contentKeyEpoch: view.contentKeyEpoch,
    contentKeyCommitment: view.contentKeyCommitment,
    iv: view.iv,
    sealed: sealed ?? view.sealed,
  };
}

/** The bridge the core normalized, as this package returns one. */
export function bridgeFromView(
  view: BridgeView,
): DocumentContentKeyPredecessorBridge {
  return {
    version: 1,
    wrappingSuite: DOCUMENT_CONTENT_KEY_PREDECESSOR_WRAP_SUITE,
    documentId: view.documentId,
    predecessorEpoch: view.predecessorEpoch,
    predecessorCommitment: view.predecessorCommitment,
    successorEpoch: view.successorEpoch,
    successorCommitment: view.successorCommitment,
    iv: view.iv,
    wrappedKey: view.wrappedKey,
  };
}

/** What the parts of a sealed text came to. */
interface SealedTextInParts {
  /** Whether the text is canonical base64. */
  readonly canonical: boolean;
  /** The bytes it spells, if it is. */
  readonly decodedBytes: number;
}

/**
 * A keyring as it crosses: whole, or with a stand-in for a sealed text that
 * crosses in parts. `sealed` is that text: read once, and used as read.
 */
export type CrossedKeyring =
  | { readonly kind: "whole"; readonly keyring: ArtifactJson }
  | {
      readonly kind: "in-parts";
      readonly keyring: ArtifactJson;
      readonly sealed: string;
    };

/**
 * Sends `sealed` to the core in parts and adds up what they spell. The core
 * decides whether each part is canonical base64; a text is, exactly when
 * every part is and none but the last is padded.
 */
function measureSealedText(sealed: string): SealedTextInParts {
  // A lone surrogate is no base64, and a Protobuf string cannot hold one.
  if (!sealed.isWellFormed()) {
    return { canonical: false, decodedBytes: 0 };
  }
  let decodedBytes = 0;
  for (let start = 0; start < sealed.length; start += SEALED_PART_LENGTH) {
    const end = start + SEALED_PART_LENGTH;
    const part =
      documentKeyingClient.measureSealedDocumentContentKeyKeyringPart({
        text: sealed.slice(start, end),
        last: end >= sealed.length,
      });
    if (part.decodedBytes === undefined) {
      return { canonical: false, decodedBytes: 0 };
    }
    decodedBytes += part.decodedBytes;
  }
  return { canonical: true, decodedBytes };
}

/**
 * `keyring` with `value` as its `sealed` property, and every other property
 * as it is: its accessors are not called, and its keys that are not
 * enumerable or are symbols stay, so the core reads the keys `keyring` has.
 */
function withSealed(
  keyring: Record<string, unknown>,
  sealed: PropertyDescriptor,
  value: unknown,
): unknown {
  return Object.create(Object.getPrototypeOf(keyring), {
    ...Object.getOwnPropertyDescriptors(keyring),
    sealed: {
      value,
      enumerable: sealed.enumerable ?? false,
      writable: true,
      configurable: true,
    },
  });
}

/** What bounds a sealed keyring as it crosses. */
export interface SealedKeyringCrossing {
  /** The bound of a keyring whose `sealed` text crosses in it. */
  readonly inline: KeyingArtifactBound;
  /** The bound of a keyring whose `sealed` text crosses in parts. */
  readonly record: KeyingArtifactBound;
  /** The longest `sealed` text a keyring sealed at the last epoch has. */
  readonly maxSealedLength: number;
}

const DOCUMENT_KEYRING_CROSSING: SealedKeyringCrossing = {
  inline: INLINE_KEYRING_BOUND,
  record: KEYRING_RECORD_BOUND,
  maxSealedLength: MAX_SEALED_DOCUMENT_CONTENT_KEY_KEYRING_BASE64_LENGTH,
};

/**
 * `keyring` as it crosses into the core. A keyring whose `sealed` property
 * holds a long string crosses with a stand-in there; its text is measured in
 * parts when the request that carries it is written. Any other value crosses
 * whole, and is refused as oversized if it is too long to. The `sealed`
 * property is read once, whether it is a value or an accessor.
 */
export function crossSealedKeyring(
  keyring: unknown,
  crossing: SealedKeyringCrossing,
): CrossedKeyring {
  const sealed = isPlainObject(keyring)
    ? Object.getOwnPropertyDescriptor(keyring, "sealed")
    : undefined;
  if (!isPlainObject(keyring) || sealed === undefined) {
    return {
      kind: "whole",
      keyring: encodeArtifactJson(keyring, crossing.inline),
    };
  }
  const text: unknown = Reflect.get(keyring, "sealed");
  if (typeof text !== "string" || text.length <= MAX_INLINE_SEALED_LENGTH) {
    return {
      kind: "whole",
      keyring: encodeArtifactJson(
        withSealed(keyring, sealed, text),
        crossing.inline,
      ),
    };
  }
  // No keyring is sealed at an epoch past the last, so no sealed text is
  // longer than that epoch's: a longer one is refused before it is measured.
  if (text.length > crossing.maxSealedLength) {
    crossing.record.refuseOversize();
  }
  return {
    kind: "in-parts",
    keyring: encodeArtifactJson(
      withSealed(keyring, sealed, SEALED_STAND_IN),
      crossing.record,
    ),
    sealed: text,
  };
}

/** A document content-key keyring as it crosses into the core. */
export function crossKeyring(keyring: unknown): CrossedKeyring {
  return crossSealedKeyring(keyring, DOCUMENT_KEYRING_CROSSING);
}

/** The text of a keyring whose sealed text crossed in parts. */
export function sealedTextOf(crossed: CrossedKeyring): string | undefined {
  return crossed.kind === "in-parts" ? crossed.sealed : undefined;
}

/**
 * The request field that says what a crossed keyring's sealed text came to:
 * none for a keyring that crossed whole, and the measure of one that did
 * not, taken here.
 */
export function measuredSealedText(
  crossed: CrossedKeyring,
): { sealedInParts: SealedTextInParts } | Record<string, never> {
  return crossed.kind === "in-parts"
    ? { sealedInParts: measureSealedText(crossed.sealed) }
    : {};
}
