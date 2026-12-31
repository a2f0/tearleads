import { describe, expect, test } from "bun:test";
import { create } from "@bufbuild/protobuf";
import type { EngineDomainMethods } from "../engine/engineCommandTypes";
import type { EngineSliceMethods } from "../engine/engineSliceTypes";
import { openMemoryEngineWasmHost } from "../engine-wasm/engineWasm.testUtils";
import { encodeBase64 } from "../engine-wasm/engineWasmCodec";
import type { EngineWasmSyncMethods } from "../engine-wasm/engineWasmSyncTypes";
import { createHashServiceClient } from "../generated/tearleads/core/v1/hash_client";
import {
  RealtimeState,
  SessionStanding,
  SyncLifecycle,
  SyncStatusSchema,
} from "../generated/tearleads/engine/v1/sync_types_pb";
import { openNativeMemoryEngine } from "../native";
import { createNativeCoreTransport } from "../native/nativeCore";
import { createPqcClient } from "../pqcClient";
import { TearleadsCoreError } from "../rpc";
import type {
  AsyncEngineProtoClients,
  EngineProtoClients,
} from "./engineProtoClients";
import { buildSyncInstallCredentialsRequest } from "./engineProtoSyncMappers";
import {
  createAsyncSyncProtoMethods,
  createSyncProtoMethods,
} from "./engineProtoSyncMethods";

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
  expect(() =>
    engine.syncInit({
      apiOrigin: "https://api.example",
      deviceId: "dev-unwrap",
      loroLifetime: { policy: "countVisibleDeaths" },
      userId: "alice",
    }),
  ).toThrow(TearleadsCoreError);
  const init = engine.syncInit({
    apiOrigin: "https://api.example",
    deviceId: "dev-unwrap",
    loroLifetime: {
      confirmedVisibleLifetimes: ["life-prior-visible"],
      lifetimeId: "life-unwrap-1",
      policy: "countVisibleDeaths",
    },
    userId: "alice",
  });
  expect(init.lifecycle).toBe("active");
  expect(init.retainedLoroVisibleLifetimes).toEqual([]);
  engine.syncSetSession({
    issuedAtMs: 1_775_044_800_000,
    token: "tok-unwrap",
    userId: "alice",
  });

  // 1. Empty memberUserIds in groupPolicies must be rejected identically to JSON.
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

  // 2. Full credentials install (callerKeys, userTargets, groupPolicies + historicalHeads, signerPublicKeys).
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

  // 3. ClearRemoteSyncState forwards `replacement` over Protobuf (fails closed with enrollment_required when unenrolled).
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

describe("EngineSyncService credentials and replacement reset", () => {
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

  test("WASM host installs credentials and handles replacement reset", async () => {
    const { close, host } = await openMemoryEngineWasmHost();
    try {
      runCredentialsAndReplacementSuite(host, fixture);
    } finally {
      close();
    }
  });

  test("Native host installs credentials and handles replacement reset", () => {
    const engine = openNativeMemoryEngine();
    try {
      runCredentialsAndReplacementSuite(engine, fixture);
    } finally {
      engine.close();
    }
  });
});

type CredentialsRequest = ReturnType<
  typeof buildSyncInstallCredentialsRequest
>["request"];

const SECRETS = ["author", "group", "user", "folder"];

/** Every secret key that `request` carries. */
function secretsIn({ author, callerKeys, knownKeks }: CredentialsRequest) {
  return [
    ...(author.signerSecretKey ? [author.signerSecretKey] : []),
    ...Object.values(callerKeys?.groupSecretKeysByEpochId ?? {}),
    ...Object.values(callerKeys?.userSecretKeysByFingerprint ?? {}),
    ...Object.values(knownKeks),
  ];
}

/** Both clients on an engine that notes the secrets as it reads them. */
function engineThatReadsSecrets(refusal?: Error) {
  const sent: Uint8Array[] = [];
  const read: string[] = [];
  const answer = (request: CredentialsRequest) => {
    for (const secret of secretsIn(request)) {
      sent.push(secret);
      read.push(new TextDecoder().decode(secret));
    }
    if (refusal) throw refusal;
    const status = create(SyncStatusSchema, {
      credentialsInstalled: true,
      lifecycle: SyncLifecycle.ACTIVE,
      realtimeState: RealtimeState.DISCONNECTED,
      sessionStanding: SessionStanding.USABLE,
    });
    return { status };
  };
  const answerLater = async (request: CredentialsRequest) => {
    await Promise.resolve();
    return answer(request);
  };
  const clients = {
    async: createAsyncSyncProtoMethods(
      {
        sync: { syncInstallCredentials: answerLater },
      } as unknown as AsyncEngineProtoClients,
      "seed",
    ),
    sync: createSyncProtoMethods(
      { sync: { syncInstallCredentials: answer } } as unknown as Pick<
        EngineProtoClients,
        "sync"
      >,
      "seed",
    ),
  };
  return { clients, read, sent };
}

describe("syncInstallCredentials wipes the secret keys once the engine has read them", () => {
  const credentials = {
    author: {
      organizationId: "org-1",
      signerDeviceId: "dev-1",
      signerPublicKeyBase64: btoa("public"),
      signerSecretKeyBase64: btoa("author"),
      signerUserId: "alice",
    },
    callerKeys: {
      groupSecretKeysByEpochId: { "epoch-1": btoa("group") },
      userSecretKeysByFingerprint: { "fp-1": btoa("user") },
    },
    knownKeks: { "folder-1": btoa("folder") },
  };

  for (const kind of ["sync", "async"] as const) {
    for (const refusal of [undefined, new Error("refused")]) {
      test(`${kind} client, ${refusal ? "refused" : "installed"}`, async () => {
        const { clients, read, sent } = engineThatReadsSecrets(refusal);
        const install = async () =>
          clients[kind].syncInstallCredentials(credentials);
        if (refusal) {
          await expect(install()).rejects.toThrow("refused");
        } else {
          expect((await install()).credentialsInstalled).toBe(true);
        }
        expect(read).toEqual(SECRETS);
        expect(sent.map((secret) => secret.some((byte) => byte !== 0))).toEqual(
          SECRETS.map(() => false),
        );
      });
    }
  }

  test("open-root syncInstallCredentials carries zero secrets and fails closed after closeIdentity", () => {
    const transport = createNativeCoreTransport();
    const pqc = createPqcClient(transport);
    const sign = pqc.mlDsa87Keygen({ seed: new Uint8Array(32).fill(0x71) });
    const kem = pqc.mlKem1024Keygen({ seed: new Uint8Array(64).fill(0x72) });
    const engine = openNativeMemoryEngine();
    try {
      engine.migrateSchema();
      engine.syncInit({
        apiOrigin: "https://api.example",
        deviceId: "dev-open-root",
        userId: "alice",
      });
      engine.syncSetSession({
        issuedAtMs: 1_775_044_800_000,
        token: "tok-open-root",
        userId: "alice",
      });
      const opened = engine.openIdentity({
        encapsulationPublicKey: kem.publicKey,
        encapsulationSecretKey: kem.secretKey,
        signingPublicKey: sign.publicKey,
        signingSecretKey: sign.secretKey,
      });
      const openCreds = {
        author: {
          organizationId: "org-open-root",
          rootSigningKeyFingerprint: opened.signingFingerprint,
          signerDeviceId: "dev-open-root",
          signerUserId: "alice",
          useOpenRootIdentity: true as const,
        },
        callerKeys: {
          rootSigningKeyFingerprint: opened.signingFingerprint,
          useOpenRootIdentity: true,
        },
      };
      const built = buildSyncInstallCredentialsRequest(openCreds, "seed-1");
      expect(built.secrets).toHaveLength(0);
      expect(
        engine.syncInstallCredentials(openCreds).credentialsInstalled,
      ).toBe(true);
      engine.closeIdentity();
      expect(() => engine.syncInstallCredentials(openCreds)).toThrow(
        /open root identity/i,
      );
    } finally {
      engine.close();
    }
  });
});
