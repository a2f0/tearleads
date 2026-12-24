import { describe, expect, test } from "bun:test";
import type { EngineDomainMethods } from "./engineCommandTypes";
import { buildSyncInstallCredentialsRequest } from "./engineProtoSyncMappers";
import type { EngineSliceMethods } from "./engineSliceTypes";
import { openMemoryEngineWasmHost } from "./engineWasm.testUtils";
import { encodeBase64 } from "./engineWasmCodec";
import type { EngineWasmSyncMethods } from "./engineWasmSyncTypes";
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

function buildCredentialKeys() {
  const transport = createNativeCoreTransport();
  const pqc = createPqcClient(transport);
  const hash = createHashServiceClient(transport);

  const sign = pqc.mlDsa87Keygen({ seed: new Uint8Array(32).fill(0x61) });
  const userKem = pqc.mlKem1024Keygen({ seed: new Uint8Array(64).fill(0x62) });
  const groupKem = pqc.mlKem1024Keygen({ seed: new Uint8Array(64).fill(0x63) });

  const userFp = bytesToHex(hash.sha256({ data: userKem.publicKey }).digest);
  const groupFp = bytesToHex(hash.sha256({ data: groupKem.publicKey }).digest);
  const signFp = bytesToHex(hash.sha256({ data: sign.publicKey }).digest);

  return {
    groupEpochId: `group:grp-ts:1:${"b".repeat(64)}`,
    groupFp,
    groupPkBase64: encodeBase64(groupKem.publicKey),
    groupSkBase64: encodeBase64(groupKem.secretKey),
    signFp,
    signPkBase64: encodeBase64(sign.publicKey),
    signSkBase64: encodeBase64(sign.secretKey),
    userFp,
    userPkBase64: encodeBase64(userKem.publicKey),
    userSkBase64: encodeBase64(userKem.secretKey),
  };
}

function runCredentialsAndReplacementSuite(
  engine: FullSyncHost,
  fx: ReturnType<typeof buildCredentialKeys>,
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

  // 1. A group's name is read only from a policy the engine has verified.
  expect(() =>
    engine.openGroupName({
      groupId: "grp-named",
      organizationId: "org-unwrap",
      stateHash: "b".repeat(64),
    }),
  ).toThrow(/missing or stale/);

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

  // 4. ClearRemoteSyncState forwards `replacement` over Protobuf (fails closed with enrollment_required when unenrolled).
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

describe("EngineSyncService credentials, group names, and replacement reset", () => {
  const fixture = buildCredentialKeys();

  // Lost on the way, each share would replace the keys that live sync works with.
  test("the request says whether to keep the keys that are there", () => {
    const author = {
      organizationId: "org-1",
      signerDeviceId: "dev-1",
      signerPublicKeyBase64: fixture.signPkBase64,
      signerSecretKeyBase64: fixture.signSkBase64,
      signerUserId: "alice",
    };
    for (const [asked, sent] of [
      [{ onlyIfMissing: true }, true],
      [{ onlyIfMissing: false }, false],
      [{}, false],
    ] as const) {
      const { request } = buildSyncInstallCredentialsRequest(
        { author, ...asked },
        "seed",
      );
      expect(request.onlyIfMissing).toBe(sent);
    }
  });

  test("WASM host installs credentials, names only verified groups, and handles replacement reset", async () => {
    const { close, host } = await openMemoryEngineWasmHost();
    try {
      runCredentialsAndReplacementSuite(host, fixture);
    } finally {
      close();
    }
  });

  test("Native host installs credentials, names only verified groups, and handles replacement reset", () => {
    const engine = openNativeMemoryEngine();
    try {
      runCredentialsAndReplacementSuite(engine, fixture);
    } finally {
      engine.close();
    }
  });
});
