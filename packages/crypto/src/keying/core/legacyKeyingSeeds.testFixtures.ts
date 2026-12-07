import { isContainerSystemSlot } from "@tearleads/validators/containerSystemSlot";
import { sha256 } from "../../primitives/hashClient";
import { bytesToHex } from "../../primitives/hex";
import {
  computeKeyingDomainHash,
  serializeKeyingCanonicalJson,
} from "./canonical";
import type { KeyingCanonicalJson } from "./canonicalJsonTypes";
import {
  assertExactKeys,
  normalizeContentObjectKind,
  normalizeContentRecordEncryptionSuite,
  readContentRecordId,
  readNullableHashString,
  readNullableString,
  readPositiveInteger,
  readString,
  readVersion,
  throwVerification,
} from "./shared";

/*
 * The TypeScript `@tearleads/core` replaced when the first keying hashes
 * moved there, as it stood at 98a7dfc60. Every hash made before the move
 * covers what this produced, so the core is held to it.
 */

const NONCE_DOMAIN = "content record nonce domain";

export function legacyContentRecordNonceDomainHash(
  value: unknown,
): Promise<string> {
  const record = assertExactKeys(
    value,
    [
      "contentKeyEpoch",
      "contentRecordId",
      "encryptionSuite",
      "objectId",
      "objectKind",
      "organizationId",
      "version",
    ],
    NONCE_DOMAIN,
  );
  return computeKeyingDomainHash(
    "tearleads.keying.content-record-nonce-domain",
    {
      version: readVersion(record, NONCE_DOMAIN),
      organizationId: readString(record, "organizationId", NONCE_DOMAIN),
      objectKind: normalizeContentObjectKind(record.objectKind, NONCE_DOMAIN),
      objectId: readString(record, "objectId", NONCE_DOMAIN),
      contentKeyEpoch: readPositiveInteger(
        record,
        "contentKeyEpoch",
        NONCE_DOMAIN,
      ),
      encryptionSuite: normalizeContentRecordEncryptionSuite(
        record.encryptionSuite,
        NONCE_DOMAIN,
      ),
      contentRecordId: readContentRecordId(
        record,
        "contentRecordId",
        NONCE_DOMAIN,
      ),
    },
  );
}

const STRUCTURAL = "container access structural state";
const METADATA = "container access metadata state";

function legacyStructural(parentId: unknown, parentHash: unknown) {
  const parentContainerId = readNullableString(
    { parentContainerId: parentId },
    "parentContainerId",
    STRUCTURAL,
  );
  const parentManifestHash = readNullableHashString(
    { parentManifestHash: parentHash },
    "parentManifestHash",
    STRUCTURAL,
  );
  if ((parentContainerId === null) !== (parentManifestHash === null)) {
    throwVerification(
      "invalid_shape",
      "container access parent id and parent manifest hash must both be present or both be null",
    );
  }
  return { parentContainerId, parentManifestHash };
}

function legacyMetadata(documentId: unknown, slot: unknown) {
  const systemSlot = readNullableString(
    { systemSlot: slot },
    "systemSlot",
    METADATA,
  );
  if (systemSlot !== null && !isContainerSystemSlot(systemSlot)) {
    throwVerification("invalid_shape", "container system slot is invalid");
  }
  return {
    systemSlot,
    metadataDocumentId: readString(
      { metadataDocumentId: documentId },
      "metadataDocumentId",
      METADATA,
    ),
  };
}

export function legacyContainerAccessStructuralHash(
  value: unknown,
): Promise<string> {
  const record = assertExactKeys(
    value,
    [
      "metadataDocumentId",
      "systemSlot",
      "parentContainerId",
      "parentManifestHash",
    ],
    "container access structural state",
  );
  return computeKeyingDomainHash(
    "tearleads.keying.container-access-structural",
    {
      ...legacyStructural(record.parentContainerId, record.parentManifestHash),
      ...legacyMetadata(record.metadataDocumentId, record.systemSlot),
    },
  );
}

/** The fields a signed principal state's history index leaf covers. */
interface LeafFields {
  readonly principalType: KeyingCanonicalJson;
  readonly principalId: KeyingCanonicalJson;
  readonly version: KeyingCanonicalJson;
  readonly keyEpoch: KeyingCanonicalJson;
  readonly keyFingerprint: KeyingCanonicalJson;
  readonly stateHash: KeyingCanonicalJson;
  readonly signature: KeyingCanonicalJson;
}

export function legacyPrincipalHistoryIndexLeaf(
  state: LeafFields,
): Promise<string> {
  return computeKeyingDomainHash("tearleads.keying.principal-history-leaf", {
    principalType: state.principalType,
    principalId: state.principalId,
    version: state.version,
    keyEpoch: state.keyEpoch,
    keyFingerprint: state.keyFingerprint,
    stateHash: state.stateHash,
    signature: state.signature,
  });
}

/** The fields a device pairing commitment covers. */
interface PairingFields {
  readonly pairingId: KeyingCanonicalJson;
  readonly deviceId: KeyingCanonicalJson;
  readonly signingPublicKey: KeyingCanonicalJson;
  readonly encapsulationPublicKey: KeyingCanonicalJson;
}

export function legacyDevicePairingCommitment(input: PairingFields): string {
  const message = new TextEncoder().encode(
    serializeKeyingCanonicalJson({
      domain: "tearleads.device-pairing.commitment",
      payload: {
        version: 1,
        pairingId: input.pairingId,
        deviceId: input.deviceId,
        signingPublicKey: input.signingPublicKey,
        encapsulationPublicKey: input.encapsulationPublicKey,
      },
    }),
  );
  return bytesToHex(sha256(message));
}
