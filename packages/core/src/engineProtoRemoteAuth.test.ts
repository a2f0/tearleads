import { describe, expect, test } from "bun:test";
import { buildRemoteAuthWorkflowRequest } from "./engineProtoRemoteAuthMappers";
import type {
  EngineRemoteAuthWorkflowInput,
  EngineRemoteDeviceActorInput,
  EngineRemoteRootKeysInput,
} from "./engineRemoteWorkflowTypes";
import { encodeBase64 } from "./engineWasmCodec";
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
const dsa = pqc.mlDsa87Keygen({ seed: new Uint8Array(32).fill(1) });
const kem = pqc.mlKem1024Keygen({ seed: new Uint8Array(64).fill(2) });
const SIG_PUB_B64 = encodeBase64(dsa.publicKey);
const SIG_SEC_B64 = encodeBase64(dsa.secretKey);
const KEM_PUB_B64 = encodeBase64(kem.publicKey);
const KEM_SEC_B64 = encodeBase64(kem.secretKey);
const ROOT_KEYS: EngineRemoteRootKeysInput = {
  recoveryPublicKeyBase64: KEM_PUB_B64,
  recoverySecretKeyBase64: KEM_SEC_B64,
  signingPublicKeyBase64: SIG_PUB_B64,
  signingSecretKeyBase64: SIG_SEC_B64,
};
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

function openAuthedAuthHost(): NativeEngineHost {
  const nowMs = Date.now();
  const host = openNativeMemoryEngine();
  host.migrateSchema();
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
  return host;
}

describe("Typed Protobuf round-trip coverage for all 25 RemoteAuthWorkflow operations", () => {
  test("every EngineRemoteAuthWorkflowInput routes cleanly to its Rust executor branch", () => {
    const host = openAuthedAuthHost();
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
            operation: "login",
            signingPublicKeyBase64: SIG_PUB_B64,
            signingSecretKeyBase64: SIG_SEC_B64,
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
            rootKeys: ROOT_KEYS,
            systemContainers: [
              { icon: "users", name: "Contacts", slotNamespace: "contacts" },
            ],
          },
          "POST",
          "/auth/register",
        ],
        [
          {
            operation: "deviceStateRead",
            rootRecoveryPublicKeyBase64: KEM_PUB_B64,
            rootSigningPublicKeyBase64: SIG_PUB_B64,
            selfPinRoot: true,
            userId: USER_ID,
          },
          "GET",
          `/auth/device-states/${USER_ID}`,
        ],
        [
          {
            descriptor: { platform: "web" },
            label: "Laptop",
            operation: "enrollDevice",
            rootKeys: ROOT_KEYS,
            userId: USER_ID,
          },
          "GET",
          `/auth/device-states/${USER_ID}`,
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
        const status = host.remoteAuthWorkflow(input);
        const eff = status.effects.find((e) => e.type === "sendHttp");
        if (eff?.type !== "sendHttp") {
          throw new Error(
            `Expected sendHttp for ${input.operation}, got ${JSON.stringify(status.lastWorkflowResult)}`,
          );
        }
        host.syncDeliverHttpError(eff.requestId, "auth_rt_abort", false);
        expect({
          method: eff.method,
          op: input.operation,
          url: eff.url,
        }).toEqual({
          method,
          op: input.operation,
          url: `${API_ORIGIN}${path}`,
        });
      }

      // Operations that validate local preconditions before emitting HTTP still
      // decode cleanly and settle with their exact executor operation name.
      const localPreconditionCases: ReadonlyArray<EngineRemoteAuthWorkflowInput> =
        [
          {
            claimToken: CLAIM,
            operation: "login",
            useEnrolledDeviceKey: true,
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
            rootSigningPublicKeyBase64: SIG_PUB_B64,
            unwrapSecretKeyBase64: KEM_SEC_B64,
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
            actor: { kind: "root", ...ROOT_KEYS },
            operation: "removeDevice",
          },
          {
            actor: ENROLLED_ACTOR,
            operation: "rotateDeviceKeyEpoch",
            rootRecoveryPublicKeyBase64: KEM_PUB_B64,
            rootSigningPublicKeyBase64: SIG_PUB_B64,
            userId: USER_ID,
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
      const logoutStatus = host.remoteAuthWorkflow({ operation: "logout" });
      const logoutEff = logoutStatus.effects.find((e) => e.type === "sendHttp");
      expect(logoutEff?.type).toBe("sendHttp");
      if (logoutEff?.type === "sendHttp") {
        expect(logoutEff.method).toBe("POST");
        expect(logoutEff.url).toBe(`${API_ORIGIN}/auth/logout`);
      }
    } finally {
      host.close();
    }
  });

  test("buildRemoteAuthWorkflowRequest collects decoded secret buffers for caller zeroization", () => {
    const built = buildRemoteAuthWorkflowRequest({
      ...DEVICE_TARGET,
      actor: DEVICE_ACTOR,
      descriptor: null,
      operation: "updateDeviceDescriptor",
    });
    expect(built.request.clearDescriptor).toBe(true);
    expect(built.secrets).toHaveLength(2);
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
