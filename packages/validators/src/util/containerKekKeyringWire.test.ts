import { expect, test } from "bun:test";
import { MAX_MULTIPART_BLOB_PART_BYTES } from "./blob";
import {
  CARRIED_REKEY_STAGE_TTL_MS,
  isContainerKekKeyringWireRecord,
  MAX_ACTIVE_CARRIED_REKEY_STAGES_PER_ORG,
  MAX_CONTAINER_KEY_EPOCH,
  MAX_ROTATION_CONTAINER_REKEYS,
  MAX_SEALED_CONTAINER_KEK_KEYRING_BASE64_LENGTH,
  MAX_STAGED_CARRIED_REKEYS,
  MAX_STAGED_CARRIED_REKEYS_CHUNK,
  sealedContainerKekKeyringBytes,
} from "./containerKekKeyringWire";
import { MAX_CONTAINER_PATH_LENGTH } from "./containerLimits";
import { base64Length } from "./protocol";

function keyringRecord(overrides: Record<string, unknown> = {}) {
  return {
    version: 1,
    sealingSuite: "tearleads.container-kek-keyring.aes-256-gcm-current-kek",
    containerId: "container-1",
    containerKeyEpochId: "tearleads.container-kek.v1.sha256:ab",
    iv: "A".repeat(16),
    sealed: "A".repeat(120),
    ...overrides,
  };
}

test("the sealed length equation is exact per epoch", () => {
  expect(sealedContainerKekKeyringBytes(2)).toBe(8 + 64 + 16);
  expect(sealedContainerKekKeyringBytes(5)).toBe(8 + 4 * 64 + 16);
  expect(MAX_SEALED_CONTAINER_KEK_KEYRING_BASE64_LENGTH).toBe(
    Math.ceil(sealedContainerKekKeyringBytes(MAX_CONTAINER_KEY_EPOCH) / 3) * 4,
  );
});

test("the wire guard accepts a structurally sound keyring record", () => {
  expect(isContainerKekKeyringWireRecord(keyringRecord())).toBe(true);
});

test("the parse ceiling rejects an oversized sealed blob before crypto", () => {
  expect(
    isContainerKekKeyringWireRecord(
      keyringRecord({
        sealed: "A".repeat(MAX_SEALED_CONTAINER_KEK_KEYRING_BASE64_LENGTH + 4),
      }),
    ),
  ).toBe(false);
  expect(
    isContainerKekKeyringWireRecord(keyringRecord({ iv: "A".repeat(64) })),
  ).toBe(false);
});

test("the wire guard rejects malformed records", () => {
  expect(isContainerKekKeyringWireRecord(null)).toBe(false);
  expect(isContainerKekKeyringWireRecord([])).toBe(false);
  expect(isContainerKekKeyringWireRecord(keyringRecord({ version: 2 }))).toBe(
    false,
  );
  expect(isContainerKekKeyringWireRecord(keyringRecord({ sealed: 7 }))).toBe(
    false,
  );
  const missingIv = keyringRecord();
  Reflect.deleteProperty(missingIv, "iv");
  expect(isContainerKekKeyringWireRecord(missingIv)).toBe(false);
});

/**
 * Representative serialized wire shape of one carried `container.rekey` with
 * an ML-DSA-87 signature (4,627 B), ML-KEM-1024 public key (1,568 B) and
 * parent wrap (1,568 B ciphertext + wrapped key), path refs, and a sealed
 * keyring at `keyEpoch`.
 */
function representativeCarriedRekey(input: {
  readonly keyEpoch: number;
  readonly pathDepth: number;
}) {
  const uuid = "00000000-0000-4000-8000-000000000001";
  const hash = "a".repeat(64);
  const epochId = `tearleads.container-kek.v1.sha256:${hash}`;
  return {
    body: {
      containerKeyEpochId: epochId,
      containerKeyPublicKey: "B".repeat(base64Length(1568)),
      eventType: "container.rekey",
      keyringHash: hash,
      predecessorBridgeHash: hash,
      referencedUserDeviceHeads: [],
    },
    containerManifestHistoryRefs: [{ containerId: uuid, manifestHash: hash }],
    event: {
      bodyHash: hash,
      dependencyManifestHashes: Array.from(
        { length: input.pathDepth },
        () => hash,
      ),
      eventId: uuid,
      eventType: "container.rekey",
      objectId: uuid,
      objectKind: "container",
      organizationId: uuid,
      previousManifestHash: hash,
      signature: "S".repeat(base64Length(4627)),
      signedAt: "2026-12-04T00:00:00.000Z",
      signerDeviceId: uuid,
      signerUserId: uuid,
      signerUserKeyFingerprint: hash,
      version: 1,
    },
    expectedManifestHash: hash,
    keyEpoch: {
      accessManifestHash: hash,
      containerId: uuid,
      containerKeyEpoch: input.keyEpoch,
      containerKeyEpochId: epochId,
      keyEpochHash: hash,
      parentContainerKeyEpochId: epochId,
      version: 1,
    },
    keyring: keyringRecord({
      containerId: uuid,
      containerKeyEpochId: epochId,
      sealed: "K".repeat(
        base64Length(sealedContainerKekKeyringBytes(input.keyEpoch)),
      ),
    }),
    parentKekRef: {
      containerId: uuid,
      containerKeyEpochId: epochId,
      keyEpochHash: hash,
    },
    predecessorBridge: {
      containerId: uuid,
      fromContainerKeyEpochId: epochId,
      iv: "I".repeat(base64Length(12)),
      toContainerKeyEpochId: epochId,
      version: 1,
      wrappedPredecessorKey: "W".repeat(base64Length(48)),
    },
    previousContainerPathRefs: Array.from({ length: input.pathDepth }, () => ({
      containerId: uuid,
      manifestHash: hash,
    })),
    previousManifestRef: { containerId: uuid, manifestHash: hash },
    principalPolicyRefs: [
      {
        principalId: uuid,
        principalType: "group",
        stateHash: hash,
        version: 1,
      },
    ],
    userRecipientKeys: [],
    wraps: [
      {
        containerKeyEpochId: epochId,
        kemCipherText: "C".repeat(base64Length(1568)),
        recipientId: uuid,
        recipientKeyEpochId: epochId,
        recipientKeyFingerprint: hash,
        recipientKind: "container",
        version: 1,
        wrapManifestHash: hash,
        wrappedKey: "W".repeat(base64Length(48)),
      },
    ],
  };
}

test("MAX_ROTATION_CONTAINER_REKEYS is 256 and a full rotation batch fits comfortably inside 32 MiB", () => {
  expect(MAX_ROTATION_CONTAINER_REKEYS).toBe(256);

  // Typical deep multi-epoch batch: root + 256 carried rekeys at epoch 100 and
  // depth 16 stays well under half of the 32 MiB MAX_UPLOAD_PART_BYTES ceiling.
  const typicalCarried = representativeCarriedRekey({
    keyEpoch: 100,
    pathDepth: 16,
  });
  const typicalRequestBytes = Buffer.byteLength(
    JSON.stringify({
      ...typicalCarried,
      containerRekeys: Array.from(
        { length: MAX_ROTATION_CONTAINER_REKEYS },
        () => typicalCarried,
      ),
    }),
    "utf8",
  );
  expect(typicalRequestBytes).toBeLessThan(MAX_MULTIPART_BLOB_PART_BYTES / 3);

  // Max-depth worst path (100 refs) with 100 epochs per container still fits
  // inside half of the 32 MiB request ceiling.
  const maxDepthCarried = representativeCarriedRekey({
    keyEpoch: 100,
    pathDepth: MAX_CONTAINER_PATH_LENGTH,
  });
  const maxDepthRequestBytes = Buffer.byteLength(
    JSON.stringify({
      ...maxDepthCarried,
      containerRekeys: Array.from(
        { length: MAX_ROTATION_CONTAINER_REKEYS },
        () => maxDepthCarried,
      ),
    }),
    "utf8",
  );
  expect(maxDepthRequestBytes).toBeLessThan(MAX_MULTIPART_BLOB_PART_BYTES / 2);
});

test("staged carried-rekey bounds keep chunk requests small while raising the cap past 256", () => {
  expect(MAX_STAGED_CARRIED_REKEYS_CHUNK).toBe(64);
  expect(MAX_STAGED_CARRIED_REKEYS).toBe(1024);
  expect(MAX_STAGED_CARRIED_REKEYS).toBeGreaterThan(
    MAX_ROTATION_CONTAINER_REKEYS,
  );
  expect(MAX_STAGED_CARRIED_REKEYS % MAX_STAGED_CARRIED_REKEYS_CHUNK).toBe(0);
  expect(CARRIED_REKEY_STAGE_TTL_MS).toBe(15 * 60 * 1000);
  expect(MAX_ACTIVE_CARRIED_REKEY_STAGES_PER_ORG).toBe(8);

  const deepMultiEpochEntry = representativeCarriedRekey({
    keyEpoch: 100,
    pathDepth: MAX_CONTAINER_PATH_LENGTH,
  });
  const chunkRequestBytes = Buffer.byteLength(
    JSON.stringify({
      entries: Array.from({ length: MAX_STAGED_CARRIED_REKEYS_CHUNK }, () => ({
        containerId: "00000000-0000-4000-8000-000000000001",
        request: deepMultiEpochEntry,
      })),
    }),
    "utf8",
  );
  // A deep multi-epoch (epoch 100, max path length) 64-entry chunk fits well
  // inside 1/8 of the 32 MiB request ceiling; byte-bounded chunking handles
  // extreme keyrings near MAX_CONTAINER_KEY_EPOCH (65,536).
  expect(chunkRequestBytes).toBeLessThan(MAX_MULTIPART_BLOB_PART_BYTES / 8);
});
