import { sha256 } from "../../primitives/hashClient";
import { bytesToHex } from "../../primitives/hex";
import {
  computeKeyingDomainHash,
  serializeKeyingCanonicalJson,
} from "./canonical";
import type { KeyingCanonicalJson } from "./canonicalJsonTypes";
import {
  assertExactKeys,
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

/** Reads a field whose value is one of `names`. */
function readName(
  record: Record<string, unknown>,
  key: string,
  names: readonly string[],
): string {
  return (
    names.find((name) => name === record[key]) ??
    throwVerification("invalid_domain", `${NONCE_DOMAIN}.${key} is unsupported`)
  );
}

function readContentRecordId(record: Record<string, unknown>): string {
  const value = readString(
    record,
    "contentRecordId",
    NONCE_DOMAIN,
  ).toLowerCase();
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
      value,
    )
  ) {
    throwVerification(
      "invalid_shape",
      `${NONCE_DOMAIN}.contentRecordId must be a UUIDv4 content record id`,
    );
  }
  return value;
}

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
      objectKind: readName(record, "objectKind", ["blob", "document"]),
      objectId: readString(record, "objectId", NONCE_DOMAIN),
      contentKeyEpoch: readPositiveInteger(
        record,
        "contentKeyEpoch",
        NONCE_DOMAIN,
      ),
      encryptionSuite: readName(record, "encryptionSuite", [
        "aes-256-gcm-hkdf-sha256-record-key",
      ]),
      contentRecordId: readContentRecordId(record),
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
