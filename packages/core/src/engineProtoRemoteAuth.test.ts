import { describe, expect, test } from "bun:test";
import { buildRemoteAuthWorkflowRequest } from "./engineProtoRemoteAuthMappers";
import type {
  EngineRemoteAuthWorkflowInput,
  EngineRemoteDeviceActorInput,
} from "./engineRemoteWorkflowTypes";
import { encodeBase64 } from "./engineWasmCodec";
import { createUserDeviceStateServiceClient } from "./generated/tearleads/core/v1/keying_user_device_client";
import { createPqcClient } from "./index";
import {
  createNativeCoreTransport,
  type NativeEngineHost,
  openNativeMemoryEngine,
} from "./native";

const API_ORIGIN = "https://api.example.test";
const USER_ID = "11111111-1111-4111-8111-111111111111";
const DEVICE_ID = "22222222-2222-4222-8222-222222222222";
const TARGET_DEVICE_ID = "33333333-3333-4333-8333-333333333333";
const CLAIM = "auth-proto-roundtrip-claim-token-0123";

const pqc = createPqcClient(createNativeCoreTransport());
const deviceKeying = createUserDeviceStateServiceClient(
  createNativeCoreTransport(),
);
const dsa = pqc.mlDsa87Keygen({ seed: new Uint8Array(32).fill(1) });
const kem = pqc.mlKem1024Keygen({ seed: new Uint8Array(64).fill(2) });
const devDsa = pqc.mlDsa87Keygen({ seed: new Uint8Array(32).fill(3) });
const devKem = pqc.mlKem1024Keygen({ seed: new Uint8Array(64).fill(4) });

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function buildValidPairingSessionHandoff(
  pairingId: string,
): Readonly<Record<string, unknown>> {
  const devSigPubB64 = encodeBase64(devDsa.publicKey);
  const devKemPubB64 = encodeBase64(devKem.publicKey);
  const pairingNonceHex = "ab".repeat(16);
  const headStateHash = "cd".repeat(32);
  const commRes = deviceKeying.devicePairingCommitment({
    pairing: {
      json: JSON.stringify({
        deviceId: DEVICE_ID,
        encapsulationPublicKey: devKemPubB64,
        pairingId,
        signingPublicKey: devSigPubB64,
      }),
    },
  });
  if (commRes.outcome.case !== "digest") {
    throw new Error("Expected pairing commitment digest");
  }
  const tagRes = deviceKeying.devicePairingApprovalTag({
    approval: {
      json: JSON.stringify({
        headStateHash,
        pairingId,
        rootRecoveryPublicKey: KEM_PUB_B64,
        rootSigningPublicKey: SIG_PUB_B64,
        userId: USER_ID,
      }),
    },
    pairingNonceHex,
  });
  if (tagRes.outcome.case !== "tag") {
    throw new Error("Expected pairing approval tag");
  }
  return {
    approved: {
      approvalTag: bytesToHex(tagRes.outcome.value),
      expiresAt: "2030-01-01T00:00:00.000Z",
      headStateHash,
      rootRecoveryPublicKeyBase64: KEM_PUB_B64,
      rootSigningPublicKeyBase64: SIG_PUB_B64,
      userId: USER_ID,
    },
    commitmentHex: bytesToHex(commRes.outcome.value),
    deviceId: DEVICE_ID,
    encapsulationPublicKeyBase64: devKemPubB64,
    encapsulationSecretKeyBase64: encodeBase64(devKem.secretKey),
    expiresAt: "2030-01-01T00:00:00.000Z",
    pairingId,
    pairingNonceHex,
    pairingToken: "tlpair_roundtrip_test",
    sasCode: "1234-5678",
    signingPublicKeyBase64: devSigPubB64,
    signingSecretKeyBase64: encodeBase64(devDsa.secretKey),
    statusToken: "ef".repeat(16),
  };
}
const SIG_PUB_B64 = encodeBase64(dsa.publicKey);
const SIG_SEC_B64 = encodeBase64(dsa.secretKey);
const KEM_PUB_B64 = encodeBase64(kem.publicKey);
const KEM_SEC_B64 = encodeBase64(kem.secretKey);
const ENROLLED_ACTOR: EngineRemoteDeviceActorInput = { kind: "enrolledDevice" };
const DEVICE_ACTOR: EngineRemoteDeviceActorInput = {
  deviceId: DEVICE_ID,
  encapsulationSecretKeyBase64: KEM_SEC_B64,
  kind: "device",
  signingSecretKeyBase64: SIG_SEC_B64,
};
const DEVICE_TARGET = {
  rootRecoveryPublicKeyBase64: KEM_PUB_B64,
  rootSigningPublicKeyBase64: SIG_PUB_B64,
  targetDeviceId: TARGET_DEVICE_ID,
  userId: USER_ID,
} as const;

function openAuthedAuthHost(): {
  readonly host: NativeEngineHost;
  readonly signingFingerprint: string;
} {
  const nowMs = Date.now();
  const host = openNativeMemoryEngine();
  host.migrateSchema();
  const opened = host.openIdentity({
    encapsulationPublicKey: kem.publicKey,
    encapsulationSecretKey: kem.secretKey,
    signingPublicKey: dsa.publicKey,
    signingSecretKey: dsa.secretKey,
  });
  host.syncInit({
    apiOrigin: API_ORIGIN,
    deviceId: DEVICE_ID,
    userId: USER_ID,
  });
  host.syncSetSession({
    issuedAtMs: nowMs,
    loginWsTicket: { issuedAtMs: nowMs, ticket: "ws-auth-rt" },
    token: "tok-auth-rt",
    userId: USER_ID,
  });
  return { host, signingFingerprint: opened.signingFingerprint };
}

function expectSendHttp(
  status: ReturnType<NativeEngineHost["remoteAuthWorkflow"]>,
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
  path: string,
): number {
  const eff = status.effects.find((e) => e.type === "sendHttp");
  if (eff?.type !== "sendHttp") {
    throw new Error(
      `Expected sendHttp ${method} ${path}, got ${JSON.stringify(status.lastWorkflowResult)}`,
    );
  }
  expect({ method: eff.method, url: eff.url }).toEqual({
    method,
    url: `${API_ORIGIN}${path}`,
  });
  return eff.requestId;
}

describe("Typed Protobuf round-trip coverage for all 22 RemoteAuthWorkflow operations", () => {
  test("every EngineRemoteAuthWorkflowInput routes cleanly to its Rust executor branch", () => {
    const { host, signingFingerprint } = openAuthedAuthHost();
    try {
      const httpCases: ReadonlyArray<
        readonly [
          EngineRemoteAuthWorkflowInput,
          "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
          string,
        ]
      > = [
        [
          {
            claimToken: CLAIM,
            deviceDescriptor: { platform: "web" },
            operation: "login",
            rootSigningKeyFingerprint: signingFingerprint,
            useOpenRootIdentity: true,
          },
          "POST",
          "/auth/challenge",
        ],
        [
          {
            claimToken: CLAIM,
            descriptor: { os: "macOS", platform: "desktop" },
            operation: "startDevicePairing",
          },
          "POST",
          "/auth/device-pairing",
        ],
        [
          {
            acceptedLegalTermsVersion: "2026-01",
            deviceDescriptor: { os: "macOS", platform: "desktop" },
            deviceLabel: "Primary",
            operation: "register",
            rootSigningKeyFingerprint: signingFingerprint,
            systemContainers: [
              { icon: "users", name: "Contacts", slotNamespace: "contacts" },
            ],
          },
          "POST",
          "/auth/register",
        ],
        [{ operation: "twoFactorStatus" }, "GET", "/auth/two-factor"],
        [
          {
            claimToken: CLAIM,
            operation: "twoFactorSetup",
            rootSigningPublicKeyBase64: SIG_PUB_B64,
            rootSigningSecretKeyBase64: SIG_SEC_B64,
          },
          "POST",
          "/auth/challenge",
        ],
        [
          {
            claimToken: CLAIM,
            operation: "twoFactorEnable",
            rememberDevice: true,
            rootSigningPublicKeyBase64: SIG_PUB_B64,
            rootSigningSecretKeyBase64: SIG_SEC_B64,
            setupChallenge: "ab".repeat(32),
            totpCode: "123456",
          },
          "POST",
          "/auth/two-factor/enable",
        ],
        [
          { code: "123456", method: "totp", operation: "twoFactorDisable" },
          "POST",
          "/auth/two-factor/disable",
        ],
        [
          {
            claimToken: CLAIM,
            code: "REC-01",
            method: "recovery_code",
            operation: "twoFactorRegenerateRecoveryCodes",
          },
          "POST",
          "/auth/two-factor/recovery-codes",
        ],
        [{ operation: "listSessions" }, "GET", "/auth/sessions"],
        [
          { operation: "revokeSession", sessionId: "a".repeat(64) },
          "DELETE",
          `/auth/sessions/${"a".repeat(64)}`,
        ],
      ];

      for (const [input, method, path] of httpCases) {
        const requestId = expectSendHttp(
          host.remoteAuthWorkflow(input),
          method,
          path,
        );
        host.syncDeliverHttpError(requestId, "auth_rt_abort", false);
      }

      // Operations that validate local preconditions before emitting HTTP still
      // decode cleanly and settle with their exact executor operation name.
      const localPreconditionCases: ReadonlyArray<EngineRemoteAuthWorkflowInput> =
        [
          {
            claimToken: CLAIM,
            operation: "login",
            userId: USER_ID,
          },
          { operation: "pollDevicePairingStatus", pairingId: "missing-pair" },
          { operation: "cancelDevicePairing", pairingId: "missing-pair" },
          {
            claimToken: CLAIM,
            operation: "exportPairingSession",
            pairingId: "missing-pair",
          },
          {
            claimToken: CLAIM,
            operation: "finishDevicePairing",
            pairingId: "missing-pair",
          },
          {
            actor: ENROLLED_ACTOR,
            operation: "approveDevicePairing",
            pairingId: "missing-pair",
            rootRecoveryPublicKeyBase64: KEM_PUB_B64,
            rootSigningPublicKeyBase64: SIG_PUB_B64,
            userId: USER_ID,
          },
          {
            operation: "inspectDevicePairing",
            pairingToken: "not-a-valid-pairing-token",
          },
          {
            claimToken: CLAIM,
            operation: "recoverWithSeedPhrase",
            seedPhrase: "not a valid bip39 phrase",
          },
          {
            currentDeviceId: DEVICE_ID,
            operation: "listDevices",
            rootRecoveryPublicKeyBase64: KEM_PUB_B64,
            rootSigningKeyFingerprint: signingFingerprint,
            rootSigningPublicKeyBase64: SIG_PUB_B64,
            useOpenRootIdentity: true,
            userId: USER_ID,
          },
          {
            ...DEVICE_TARGET,
            actor: DEVICE_ACTOR,
            newLabel: "Renamed",
            operation: "renameDevice",
          },
          {
            ...DEVICE_TARGET,
            actor: ENROLLED_ACTOR,
            descriptor: { os: "iOS 19", platform: "ios" },
            operation: "updateDeviceDescriptor",
          },
          {
            ...DEVICE_TARGET,
            actor: ENROLLED_ACTOR,
            descriptor: null,
            operation: "updateDeviceDescriptor",
          },
          {
            ...DEVICE_TARGET,
            actor: {
              kind: "root",
              rootSigningKeyFingerprint: signingFingerprint,
            },
            operation: "removeDevice",
          },
        ];

      for (const input of localPreconditionCases) {
        const status = host.remoteAuthWorkflow(input);
        expect(status.lastWorkflowResult).toMatchObject({
          kind: "remoteAuthWorkflow",
          ok: input.operation === "recoverWithSeedPhrase",
          operation: input.operation,
        });
      }

      // Claim-token enforcement still rejects secret-bearing operations before HTTP.
      expect(() =>
        host.remoteAuthWorkflow({
          operation: "twoFactorRegenerateRecoveryCodes",
          code: "123456",
          method: "totp",
        } as unknown as EngineRemoteAuthWorkflowInput),
      ).toThrow(/claimToken/);

      // Logout runs last because it transitions the engine to logged out.
      expectSendHttp(
        host.remoteAuthWorkflow({ operation: "logout" }),
        "POST",
        "/auth/logout",
      );
    } finally {
      host.close();
    }
  });

  test("finishDevicePairing round-trips a verified pairingSessionHandoff over typed Protobuf", () => {
    const pairingId = "0123456789abcdef0123456789abcdef";
    const handoff = buildValidPairingSessionHandoff(pairingId);
    const { host } = openAuthedAuthHost();
    try {
      expectSendHttp(
        host.remoteAuthWorkflow({
          claimToken: CLAIM,
          installSession: false,
          operation: "finishDevicePairing",
          pairingId,
          pairingSessionHandoff: handoff,
          twoFactor: { code: "123456", method: "totp", rememberDevice: true },
        }),
        "POST",
        "/auth/challenge",
      );
    } finally {
      host.close();
    }
  });

  test("openIdentity holds root keys for register/login and closeIdentity clears them", () => {
    const { host, signingFingerprint } = openAuthedAuthHost();
    try {
      host.closeIdentity();
      expect(() =>
        host.remoteAuthWorkflow({
          acceptedLegalTermsVersion: "2026-01",
          operation: "register",
          rootSigningKeyFingerprint: signingFingerprint,
        }),
      ).toThrow(/open root identity/i);
      expect(() =>
        host.remoteAuthWorkflow({
          operation: "listDevices",
          rootRecoveryPublicKeyBase64: KEM_PUB_B64,
          rootSigningKeyFingerprint: signingFingerprint,
          rootSigningPublicKeyBase64: SIG_PUB_B64,
          useOpenRootIdentity: true,
          userId: USER_ID,
        }),
      ).toThrow(/open root identity/i);
      expect(() =>
        host.remoteAuthWorkflow({
          ...DEVICE_TARGET,
          actor: {
            kind: "root",
            rootSigningKeyFingerprint: signingFingerprint,
          },
          operation: "removeDevice",
        }),
      ).toThrow(/open root identity/i);
    } finally {
      host.close();
    }
  });

  test("buildRemoteAuthWorkflowRequest collects decoded secret buffers for caller zeroization", () => {
    const loginBuilt = buildRemoteAuthWorkflowRequest({
      claimToken: CLAIM,
      operation: "login",
      rootSigningKeyFingerprint: "ab".repeat(32),
    });
    expect(loginBuilt.secrets).toHaveLength(0);
    const registerBuilt = buildRemoteAuthWorkflowRequest({
      acceptedLegalTermsVersion: "2026-01",
      operation: "register",
      rootSigningKeyFingerprint: "ab".repeat(32),
    });
    expect(registerBuilt.secrets).toHaveLength(0);
    const listBuilt = buildRemoteAuthWorkflowRequest({
      operation: "listDevices",
      rootRecoveryPublicKeyBase64: KEM_PUB_B64,
      rootSigningKeyFingerprint: "ab".repeat(32),
      rootSigningPublicKeyBase64: SIG_PUB_B64,
      useOpenRootIdentity: true,
      userId: USER_ID,
    });
    expect(listBuilt.secrets).toHaveLength(0);
    const removeRootBuilt = buildRemoteAuthWorkflowRequest({
      ...DEVICE_TARGET,
      actor: { kind: "root", rootSigningKeyFingerprint: "ab".repeat(32) },
      operation: "removeDevice",
    });
    expect(removeRootBuilt.secrets).toHaveLength(0);
    const built = buildRemoteAuthWorkflowRequest({
      ...DEVICE_TARGET,
      actor: DEVICE_ACTOR,
      descriptor: null,
      operation: "updateDeviceDescriptor",
    });
    expect(built.request.clearDescriptor).toBe(true);
    expect(built.secrets).toHaveLength(2);
    const removeBuilt = buildRemoteAuthWorkflowRequest({
      ...DEVICE_TARGET,
      actor: { kind: "enrolledDevice" },
      operation: "removeDevice",
      organizationId: "org-personal",
    });
    expect(removeBuilt.request.organizationId).toBe("org-personal");
    expect(() =>
      buildRemoteAuthWorkflowRequest({
        ...DEVICE_TARGET,
        actor: {
          deviceId: DEVICE_ID,
          encapsulationSecretKeyBase64: "!!!not-base64!!!",
          kind: "device",
          signingSecretKeyBase64: SIG_SEC_B64,
        },
        operation: "removeDevice",
      }),
    ).toThrow(/canonical base64/i);
  });
});
