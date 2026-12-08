import { base64ToBytes, bytesToBase64 } from "@tearleads/encoding";
import {
  SEALED_CONTAINER_KEK_KEYRING_AEAD_OVERHEAD_BYTES,
  SEALED_CONTAINER_KEK_KEYRING_ENTRY_BYTES,
  SEALED_CONTAINER_KEK_KEYRING_HEADER_BYTES,
} from "@tearleads/validators/util";
import { bytesToHex, hexToBytes } from "../../primitives/hex";
import {
  AES_GCM_TAG_BYTES,
  decryptWithDek,
  encryptWithDek,
} from "../../primitives/symmetric";
import { encodeArtifactJson } from "../core/artifactJson";
import {
  computeKeyingDomainHash,
  serializeKeyingCanonicalJson,
} from "../core/canonical";
import { containerKeyingClient } from "../core/containerKeyingClient";
import { digestHex, recordArtifactBound } from "../core/coreKeying";
import { throwVerification } from "../core/shared";
import { asDouble } from "../documentContentKey/documentContentKeyWire";
import {
  computeContainerKekMaterialId,
  isContainerKekMaterialId,
} from "./containerKekMaterial";
import {
  type CrossedSealed,
  checkSealedArtifact,
  crossSealed,
  type SealedTextMeasure,
} from "./containerKekSealedWire";
import {
  CONTAINER_KEK_KEYRING_SEAL_SUITE,
  CONTAINER_KEK_MATERIAL_ID_PREFIX,
  type ContainerKekKeyring,
  type ContainerKekKeyringEntry,
} from "./containerKekTypes";
import { acceptedText, answerRecord, readOnce } from "./containerKekWire";

const TEXT_ENCODER = new TextEncoder();

/*
 * A sealed keyring is normalized, hashed, and held to its length by
 * `@tearleads/core` (`keying/container/kek/keyring.rs`). Sealing and opening
 * one take the container's key, which stays here.
 */

/**
 * Sealed-keyring plaintext layout, fixed width by construction:
 * an 8-byte header (u32 BE format version, u32 BE entry count) followed by one
 * 64-byte record per predecessor epoch in ascending epoch order (32-byte
 * material-id hash, 32-byte key material). Entry ordinal i therefore IS key
 * epoch i + 1, and the sealed byte length for key epoch n is an equality,
 * never a bound. The arithmetic lives in @tearleads/validators so request
 * and response guards share it.
 */
export const CONTAINER_KEK_KEYRING_FORMAT_VERSION = 1;
export const CONTAINER_KEK_KEYRING_HEADER_BYTES =
  SEALED_CONTAINER_KEK_KEYRING_HEADER_BYTES;
export const CONTAINER_KEK_KEYRING_ENTRY_BYTES =
  SEALED_CONTAINER_KEK_KEYRING_ENTRY_BYTES;

if (SEALED_CONTAINER_KEK_KEYRING_AEAD_OVERHEAD_BYTES !== AES_GCM_TAG_BYTES) {
  throw new Error(
    "Container KEK keyring wire overhead does not match the AES-GCM tag size",
  );
}

/**
 * The length of a keyring sealed at `keyEpoch`, which holds one entry for
 * each key epoch before it. Refuses an epoch no keyring is sealed at.
 */
export function expectedSealedContainerKekKeyringBytes(
  keyEpoch: number,
): number {
  return checkSealedArtifact({
    case: "keyringKeyEpoch",
    value: asDouble(keyEpoch),
  });
}

function keyringAdditionalData(input: {
  containerId: string;
  containerKeyEpochId: string;
}): Uint8Array<ArrayBuffer> {
  return TEXT_ENCODER.encode(
    serializeKeyingCanonicalJson({
      domain: "tearleads.container-kek-keyring.aad",
      payload: {
        version: 1,
        sealingSuite: CONTAINER_KEK_KEYRING_SEAL_SUITE,
        containerId: input.containerId,
        containerKeyEpochId: input.containerKeyEpochId,
      },
    }),
  );
}

function materialIdHashBytes(
  containerKeyEpochId: string,
  label: string,
): Uint8Array {
  if (!isContainerKekMaterialId(containerKeyEpochId)) {
    throwVerification("invalid_shape", `${label} must commit to key material`);
  }
  return hexToBytes(
    containerKeyEpochId.slice(CONTAINER_KEK_MATERIAL_ID_PREFIX.length),
  );
}

function materialIdFromHashBytes(hashBytes: Uint8Array): string {
  return `${CONTAINER_KEK_MATERIAL_ID_PREFIX}${bytesToHex(hashBytes)}`;
}

/** A keyring as it was read to cross, and as it crossed. */
interface CrossedKeyring {
  readonly read: unknown;
  readonly crossed: CrossedSealed;
}

/** `value` as it crosses, read once. */
function crossKeyring(value: unknown): CrossedKeyring {
  const { value: read } = readOnce(value);
  return { read, crossed: crossSealed(read) };
}

/**
 * The keyring the core accepted, as it normalizes one: the fields of the
 * keyring as it was read to cross, which are the values the core read.
 */
function normalizeCrossedKeyring({
  crossed,
  read,
}: CrossedKeyring): ContainerKekKeyring {
  checkSealedArtifact(
    { case: "keyring", value: crossed.artifact },
    crossed.sealedInParts,
  );
  const { containerId, containerKeyEpochId, iv, sealed } = answerRecord(read);
  return {
    version: 1,
    sealingSuite: CONTAINER_KEK_KEYRING_SEAL_SUITE,
    containerId: acceptedText(containerId),
    containerKeyEpochId: acceptedText(containerKeyEpochId),
    iv: acceptedText(iv),
    sealed: crossed.sealed ?? acceptedText(sealed),
  };
}

export function normalizeContainerKekKeyring(
  value: unknown,
): ContainerKekKeyring {
  return normalizeCrossedKeyring(crossKeyring(value));
}

const SEALED_LENGTH_BOUND = recordArtifactBound("container KEK keyring");

/** What stands in an artifact for a sealed text that was measured in parts. */
const MEASURED = "sealed-in-parts";

/**
 * Holds a sealed text the core already measured to the length of
 * `keyEpoch`, without sending its parts again.
 */
function assertMeasuredLength(
  sealedInParts: SealedTextMeasure,
  keyEpoch: unknown,
): void {
  checkSealedArtifact(
    {
      case: "sealedLength",
      value: encodeArtifactJson(
        { sealed: MEASURED, keyEpoch },
        SEALED_LENGTH_BOUND,
      ),
    },
    sealedInParts,
  );
}

/** Enforces the exact-length equality for a keyring sealed at `keyEpoch`. */
export function assertSealedContainerKekKeyringLength(
  keyring: ContainerKekKeyring,
  keyEpoch: number,
): void {
  const crossed = crossSealed({ sealed: keyring.sealed, keyEpoch });
  checkSealedArtifact(
    { case: "sealedLength", value: crossed.artifact },
    crossed.sealedInParts,
  );
}

/**
 * The hash a manifest's event commits to as the keyring's. A keyring that
 * crosses whole is normalized and hashed in one call; one whose sealed text
 * is too long to is normalized there and hashed here, in pieces.
 */
export async function computeContainerKekKeyringHash(
  value: unknown,
): Promise<string> {
  const keyring = crossKeyring(value);
  if (keyring.crossed.sealed === undefined) {
    const { outcome } = containerKeyingClient.containerKekPartHash({
      part: { case: "keyring", value: keyring.crossed.artifact },
    });
    return digestHex(outcome);
  }
  return computeKeyingDomainHash("tearleads.keying.container-kek-keyring", {
    ...normalizeCrossedKeyring(keyring),
  });
}

function encodeKeyringEntries(
  entries: readonly ContainerKekKeyringEntry[],
): Uint8Array {
  const plaintext = new Uint8Array(
    CONTAINER_KEK_KEYRING_HEADER_BYTES +
      entries.length * CONTAINER_KEK_KEYRING_ENTRY_BYTES,
  );
  const view = new DataView(plaintext.buffer);
  view.setUint32(0, CONTAINER_KEK_KEYRING_FORMAT_VERSION);
  view.setUint32(4, entries.length);
  for (const [index, entry] of entries.entries()) {
    const offset =
      CONTAINER_KEK_KEYRING_HEADER_BYTES +
      index * CONTAINER_KEK_KEYRING_ENTRY_BYTES;
    plaintext.set(
      materialIdHashBytes(
        entry.containerKeyEpochId,
        `container KEK keyring entry ${index} epoch id`,
      ),
      offset,
    );
    plaintext.set(entry.keyMaterial, offset + 32);
  }
  return plaintext;
}

function assertSealableEntries(input: {
  entries: readonly ContainerKekKeyringEntry[];
  keyEpoch: number;
  successorContainerKey: Uint8Array;
  successorContainerKeyEpochId: string;
}): void {
  // Refuses an epoch no keyring is sealed at; the length is checked later.
  expectedSealedContainerKekKeyringBytes(input.keyEpoch);
  if (input.entries.length !== input.keyEpoch - 1) {
    throwVerification(
      "invalid_shape",
      "container KEK keyring must contain exactly one entry per predecessor epoch",
    );
  }
  if (input.successorContainerKey.byteLength !== 32) {
    throwVerification(
      "invalid_shape",
      "container KEK keyring sealing key must be 32 bytes",
    );
  }
  const seenMaterial = new Set([bytesToHex(input.successorContainerKey)]);
  const seenEpochIds = new Set([input.successorContainerKeyEpochId]);
  for (const [index, entry] of input.entries.entries()) {
    if (entry.keyMaterial.byteLength !== 32) {
      throwVerification(
        "invalid_shape",
        `container KEK keyring entry ${index} key material must be 32 bytes`,
      );
    }
    const materialHex = bytesToHex(entry.keyMaterial);
    if (
      seenMaterial.has(materialHex) ||
      seenEpochIds.has(entry.containerKeyEpochId)
    ) {
      throwVerification(
        "key_epoch_reuse",
        `container KEK keyring entry ${index} reuses key material`,
      );
    }
    seenMaterial.add(materialHex);
    seenEpochIds.add(entry.containerKeyEpochId);
  }
}

export async function sealContainerKekKeyring(input: {
  containerId: string;
  entries: readonly ContainerKekKeyringEntry[];
  keyEpoch: number;
  successorContainerKey: Uint8Array;
  successorContainerKeyEpochId: string;
}): Promise<ContainerKekKeyring> {
  assertSealableEntries(input);
  const metadata = {
    containerId: input.containerId,
    containerKeyEpochId: input.successorContainerKeyEpochId,
  };
  const encrypted = await encryptWithDek(
    encodeKeyringEntries(input.entries),
    input.successorContainerKey,
    keyringAdditionalData(metadata),
  );
  const keyring: ContainerKekKeyring = {
    version: 1,
    sealingSuite: CONTAINER_KEK_KEYRING_SEAL_SUITE,
    containerId: input.containerId,
    containerKeyEpochId: input.successorContainerKeyEpochId,
    iv: bytesToBase64(encrypted.iv),
    sealed: bytesToBase64(encrypted.ciphertext),
  };
  assertSealedContainerKekKeyringLength(keyring, input.keyEpoch);
  const reopened = await openContainerKekKeyring({
    keyEpoch: input.keyEpoch,
    keyring,
    successorContainerKey: input.successorContainerKey,
  });
  for (const [index, entry] of reopened.entries()) {
    const sealedEntry = input.entries[index];
    if (
      !sealedEntry ||
      entry.containerKeyEpochId !== sealedEntry.containerKeyEpochId
    ) {
      throwVerification(
        "hash_mismatch",
        "container KEK keyring failed local round-trip verification",
      );
    }
  }
  return keyring;
}

export async function openContainerKekKeyring(input: {
  keyEpoch: number;
  keyring: ContainerKekKeyring;
  successorContainerKey: Uint8Array;
}): Promise<ContainerKekKeyringEntry[]> {
  // The sealed text crosses once: a long one is measured once, and held
  // to its key epoch by that measure.
  const crossed = crossKeyring(input.keyring);
  const keyring = normalizeCrossedKeyring(crossed);
  if (crossed.crossed.sealedInParts === undefined) {
    assertSealedContainerKekKeyringLength(keyring, input.keyEpoch);
  } else {
    assertMeasuredLength(crossed.crossed.sealedInParts, input.keyEpoch);
  }
  const plaintext = await decryptWithDek(
    {
      iv: base64ToBytes(keyring.iv),
      ciphertext: base64ToBytes(keyring.sealed),
    },
    input.successorContainerKey,
    keyringAdditionalData(keyring),
  );
  const view = new DataView(
    plaintext.buffer,
    plaintext.byteOffset,
    plaintext.byteLength,
  );
  if (view.getUint32(0) !== CONTAINER_KEK_KEYRING_FORMAT_VERSION) {
    throwVerification(
      "invalid_shape",
      "container KEK keyring format version is unsupported",
    );
  }
  const entryCount = view.getUint32(4);
  if (entryCount !== input.keyEpoch - 1) {
    throwVerification(
      "invalid_shape",
      "container KEK keyring entry count does not match its key epoch",
    );
  }
  const entries: ContainerKekKeyringEntry[] = [];
  for (let index = 0; index < entryCount; index += 1) {
    const offset =
      CONTAINER_KEK_KEYRING_HEADER_BYTES +
      index * CONTAINER_KEK_KEYRING_ENTRY_BYTES;
    entries.push({
      containerKeyEpochId: materialIdFromHashBytes(
        plaintext.subarray(offset, offset + 32),
      ),
      keyMaterial: plaintext.slice(offset + 32, offset + 64),
    });
  }
  return entries;
}

/**
 * A memoized material check: proves a recovered entry is THE key the
 * manifest-anchored epoch id commits to. Entry ordinal i is key epoch i + 1.
 */
export async function verifyContainerKekKeyringEntry(input: {
  containerId: string;
  entry: ContainerKekKeyringEntry;
  keyEpoch: number;
}): Promise<void> {
  const expectedId = await computeContainerKekMaterialId({
    containerId: input.containerId,
    keyEpoch: input.keyEpoch,
    keyMaterial: input.entry.keyMaterial,
  });
  if (expectedId !== input.entry.containerKeyEpochId) {
    throwVerification(
      "hash_mismatch",
      "container KEK keyring entry does not match its committed epoch id",
    );
  }
}
