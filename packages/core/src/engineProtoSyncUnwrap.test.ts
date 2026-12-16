import { describe, expect, test } from "bun:test";
import type { EngineDomainMethods } from "./engineCommandTypes";
import type { EngineSliceMethods } from "./engineSliceTypes";
import { openMemoryEngineWasmHost } from "./engineWasm.testUtils";
import { encodeBase64 } from "./engineWasmCodec";
import type { EngineWasmSyncMethods } from "./engineWasmSyncTypes";
import { createEnvelopeClient } from "./envelopeClient";
import { createCanonicalServiceClient } from "./generated/tearleads/core/v1/canonical_client";
import { createHashServiceClient } from "./generated/tearleads/core/v1/hash_client";
import { openNativeMemoryEngine } from "./native";
import { createNativeCoreTransport } from "./nativeCore";
import { createPqcClient } from "./pqcClient";
import { TearleadsCoreError } from "./rpc";

type FullSyncHost = EngineDomainMethods &
  EngineSliceMethods &
  EngineWasmSyncMethods;

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function buildValidKekProjectionFixture() {
  const transport = createNativeCoreTransport();
  const pqc = createPqcClient(transport);
  const hash = createHashServiceClient(transport);
  const canonical = createCanonicalServiceClient(transport);
  const envelope = createEnvelopeClient(transport);

  const sign = pqc.mlDsa87Keygen({ seed: new Uint8Array(32).fill(0x61) });
  const userKem = pqc.mlKem1024Keygen({ seed: new Uint8Array(64).fill(0x62) });
  const groupKem = pqc.mlKem1024Keygen({ seed: new Uint8Array(64).fill(0x63) });

  const containerId = "ctr-ts-unwrap";
  const kek = new Uint8Array(32).fill(0x7c);
  const wrapSeed = hash.hkdfSha256({
    ikm: kek,
    info: new TextEncoder().encode(containerId),
    length: 64,
    salt: new TextEncoder().encode(
      "tearleads.container-kek.parent-wrapping.ml-kem-1024.v1",
    ),
  }).okm;
  const containerKem = pqc.mlKem1024Keygen({ seed: wrapSeed });
  const containerPkBase64 = encodeBase64(containerKem.publicKey);
  const commitRes = canonical.keyingDomainHash({
    domain: "tearleads.keying.container-kek-public-commitment",
    json: JSON.stringify({
      containerId,
      keyEpoch: 1,
      publicKey: containerPkBase64,
      version: 2,
    }),
  });
  if (commitRes.outcome.case !== "digest") {
    throw new Error("expected keyingDomainHash digest");
  }
  const commitDigest = commitRes.outcome.value;
  const epochId = `tearleads.container-kek.v2.sha256:${bytesToHex(commitDigest)}`;

  const wrapped = envelope.wrapDek({
    dek: kek,
    recipients: [
      {
        encapsulationSeed: new Uint8Array(32).fill(0x64),
        publicKey: userKem.publicKey,
      },
      {
        encapsulationSeed: new Uint8Array(32).fill(0x65),
        publicKey: groupKem.publicKey,
      },
    ],
  }).wrapped;
  const userWrap = wrapped[0];
  const groupWrap = wrapped[1];
  if (!userWrap || !groupWrap) {
    throw new Error("expected 2 wrapped KEK entries");
  }

  const userFp = bytesToHex(hash.sha256({ data: userKem.publicKey }).digest);
  const groupFp = bytesToHex(hash.sha256({ data: groupKem.publicKey }).digest);
  const signFp = bytesToHex(hash.sha256({ data: sign.publicKey }).digest);
  const userEpochId = `user:alice:1:${"a".repeat(64)}`;
  const groupEpochId = `group:grp-ts:1:${"b".repeat(64)}`;

  const projection = {
    containerKeks: [
      {
        containerId,
        containerKeyEpoch: 1,
        containerKeyEpochId: epochId,
        wraps: [
          {
            containerKeyEpochId: epochId,
            kemCipherText: encodeBase64(userWrap.kemCiphertext),
            recipientId: "alice",
            recipientKeyEpochId: userEpochId,
            recipientKeyFingerprint: userFp,
            recipientKind: "user",
            wrappedKey: encodeBase64(userWrap.wrappedKey),
            wrapManifestHash: "c".repeat(64),
          },
          {
            containerKeyEpochId: epochId,
            kemCipherText: encodeBase64(groupWrap.kemCiphertext),
            recipientId: "grp-ts",
            recipientKeyEpochId: groupEpochId,
            recipientKeyFingerprint: groupFp,
            recipientKind: "group",
            wrappedKey: encodeBase64(groupWrap.wrappedKey),
            wrapManifestHash: "c".repeat(64),
          },
        ],
      },
    ],
    path: [
      {
        state: {
          containerId,
          containerKeyEpochId: epochId,
          containerKeyPublicKey: containerPkBase64,
        },
      },
    ],
  };

  return {
    epochId,
    groupEpochId,
    groupFp,
    groupPkBase64: encodeBase64(groupKem.publicKey),
    groupSkBase64: encodeBase64(groupKem.secretKey),
    kekBase64: encodeBase64(kek),
    projection,
    signFp,
    signPkBase64: encodeBase64(sign.publicKey),
    signSkBase64: encodeBase64(sign.secretKey),
    userFp,
    userPkBase64: encodeBase64(userKem.publicKey),
    userSkBase64: encodeBase64(userKem.secretKey),
  };
}

function runCredentialsUnwrapAndReplacementSuite(
  engine: FullSyncHost,
  fx: ReturnType<typeof buildValidKekProjectionFixture>,
): void {
  engine.migrateSchema();
  engine.syncInit({
    apiOrigin: "https://api.example",
    deviceId: "dev-unwrap",
    userId: "alice",
  });
  engine.syncSetSession({
    issuedAtMs: 1_775_044_800_000,
    token: "tok-unwrap",
    userId: "alice",
  });

  // 1. Explicit callerKeys unwraps by user key and by group key.
  const byUser = engine.unwrapContainerKeks({
    callerKeys: {
      userSecretKeysByFingerprint: { [fx.userFp]: fx.userSkBase64 },
    },
    projection: fx.projection,
  });
  expect(byUser.keysByEpochId[fx.epochId]).toBe(fx.kekBase64);

  const byGroup = engine.unwrapContainerKeks({
    callerKeys: {
      groupSecretKeysByEpochId: { [fx.groupEpochId]: fx.groupSkBase64 },
    },
    projection: fx.projection,
  });
  expect(byGroup.keysByEpochId[fx.epochId]).toBe(fx.kekBase64);

  // 2. Empty memberUserIds in groupPolicies must be rejected identically to JSON.
  expect(() =>
    engine.syncInstallCredentials({
      author: {
        organizationId: "org-unwrap",
        signerDeviceId: "dev-unwrap",
        signerPublicKeyBase64: fx.signPkBase64,
        signerSecretKeyBase64: fx.signSkBase64,
        signerUserId: "alice",
      },
      groupPolicies: [
        {
          encapsulationPublicKeyBase64: fx.groupPkBase64,
          keyEpoch: 1,
          keyFingerprint: fx.groupFp,
          memberUserIds: [""],
          principalId: "grp-ts",
          stateHash: "b".repeat(64),
          version: 1,
        },
      ],
    }),
  ).toThrow(TearleadsCoreError);

  // 3. Full credentials install (callerKeys, userTargets, groupPolicies + historicalHeads, signerPublicKeys).
  const installed = engine.syncInstallCredentials({
    author: {
      organizationId: "org-unwrap",
      signerDeviceId: "dev-unwrap",
      signerPublicKeyBase64: fx.signPkBase64,
      signerSecretKeyBase64: fx.signSkBase64,
      signerUserId: "alice",
    },
    callerKeys: {
      groupSecretKeysByEpochId: { [fx.groupEpochId]: fx.groupSkBase64 },
      userSecretKeysByFingerprint: { [fx.userFp]: fx.userSkBase64 },
    },
    groupPolicies: [
      {
        encapsulationPublicKeyBase64: fx.groupPkBase64,
        historicalHeads: [
          {
            keyEpoch: 1,
            keyFingerprint: fx.groupFp,
            memberUserIds: ["alice"],
            stateHash: "d".repeat(64),
            version: 1,
          },
        ],
        keyEpoch: 1,
        keyFingerprint: fx.groupFp,
        memberUserIds: ["alice"],
        principalId: "grp-ts",
        stateHash: "b".repeat(64),
        version: 2,
      },
    ],
    signerPublicKeys: [
      {
        deviceId: "dev-unwrap",
        keyFingerprint: fx.signFp,
        publicKeyBase64: fx.signPkBase64,
        userId: "alice",
      },
    ],
    userTargets: [
      {
        keyFingerprint: fx.userFp,
        publicKeyBase64: fx.userPkBase64,
        userDeviceStateHash: "a".repeat(64),
        userId: "alice",
        userKeyEpoch: 1,
      },
    ],
  });
  expect(installed.credentialsInstalled).toBe(true);

  // 4. Omitting callerKeys falls back to the executor's installed callerKeys.
  const byFallback = engine.unwrapContainerKeks({
    projection: fx.projection,
  });
  expect(byFallback.keysByEpochId[fx.epochId]).toBe(fx.kekBase64);

  // 5. ClearRemoteSyncState forwards `replacement` over Protobuf (fails closed with enrollment_required when unenrolled).
  engine.bootstrapLocalRootContainer({
    containerId: "root-old-ts",
    organizationId: "org-old-ts",
  });
  expect(() =>
    engine.clearRemoteSyncState({
      nowIso: "2026-12-16T00:00:00.000Z",
      organizationId: "org-old-ts",
      replacement: {
        identityTrustDomain: "https://api.example",
        organizationId: "org-new-ts",
        rootContainerId: "root-new-ts",
        userId: "alice",
      },
    }),
  ).toThrow(/enrollment_required/i);
}

describe("EngineSyncService credentials, KEK unwrap, and replacement reset", () => {
  const fixture = buildValidKekProjectionFixture();

  test("WASM host unwraps KEKs with explicit and installed callerKeys and handles replacement reset", async () => {
    const { close, host } = await openMemoryEngineWasmHost();
    try {
      runCredentialsUnwrapAndReplacementSuite(host, fixture);
    } finally {
      close();
    }
  });

  test("Native host unwraps KEKs with explicit and installed callerKeys and handles replacement reset", () => {
    const engine = openNativeMemoryEngine();
    try {
      runCredentialsUnwrapAndReplacementSuite(engine, fixture);
    } finally {
      engine.close();
    }
  });
});
