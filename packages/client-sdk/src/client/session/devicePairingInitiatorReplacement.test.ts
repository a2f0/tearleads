import { describe, expect, test } from "bun:test";
import type { ApiClient } from "@tearleads/api-client";
import {
  authorUserDeviceState,
  computeDevicePairingApprovalTag,
  createUserKeyEpochSecret,
  generateKemSeedAndKeyPair,
  generateSigningSeedAndKeyPair,
  generateUserDeviceKeys,
  parseDevicePairingToken,
  toFingerprint,
  userDeviceStateCheckpoint,
} from "@tearleads/crypto";
import { base64ToBytes, bytesToBase64 } from "@tearleads/encoding";
import { createTestExecSql } from "@tearleads/test-utils";
import {
  loadUserDeviceEnrollment,
  saveUserDeviceEnrollment,
  UserDeviceEnrollmentConflictError,
} from "../../data/trustedUserIdentity";
import { createDevicePairingInitiator } from "./devicePairingInitiator";
import type { Session } from "./sessionTypes";

async function runReplacementPairing(input: {
  readonly localStatus: "enrolled" | "removed";
  readonly removeOldOnChain: boolean;
}) {
  const { close, execSql } = await createTestExecSql("pairing-replacement");
  try {
    const rootSigning = generateSigningSeedAndKeyPair();
    const rootRecovery = generateKemSeedAndKeyPair();
    const userId = "11111111-1111-4111-8111-111111111111";
    const trustDomain = "https://api.example.test";
    const identity = {
      rootRecoveryPublicKey: rootRecovery.publicKey,
      rootSigningPublicKey: rootSigning.signingPublicKey,
      userId,
    };
    const oldDevice = generateUserDeviceKeys();
    const epoch1 = createUserKeyEpochSecret();
    const v1 = await authorUserDeviceState({
      addDevices: [
        {
          deviceId: oldDevice.deviceId,
          encapsulationPublicKey: oldDevice.encapsulationKeyPair.publicKey,
          descriptor: null,
          label: null,
          signingPublicKey: oldDevice.signingKeyPair.signingPublicKey,
        },
      ],
      identity,
      keyEpochSecrets: [epoch1],
      progress: null,
      removeDeviceIds: [],
      signedAt: "2026-12-04T06:00:00.000Z",
      signer: {
        kind: "root",
        signingPrivateKey: rootSigning.signingPrivateKey,
      },
    });
    await saveUserDeviceEnrollment(
      execSql,
      { identityTrustDomain: trustDomain, userId },
      {
        checkpoint: userDeviceStateCheckpoint(v1.progress),
        deviceId: oldDevice.deviceId,
        encapsulationKeyPair: oldDevice.encapsulationKeyPair,
        keyEpochSecrets: [epoch1],
        signingKeyPair: oldDevice.signingKeyPair,
        status: "enrolled",
      },
      () => undefined,
    );
    if (input.localStatus === "removed") {
      await saveUserDeviceEnrollment(
        execSql,
        { identityTrustDomain: trustDomain, userId },
        { deviceId: oldDevice.deviceId, status: "removed" },
        () => undefined,
      );
    }

    const createdRef = {
      current: null as {
        deviceId: string;
        encapsulationPublicKey: string;
        pairingId: string;
        signingPublicKey: string;
        statusToken: string;
      } | null,
    };
    let v2: Awaited<ReturnType<typeof authorUserDeviceState>> | null = null;
    let token = "";
    const snapshotRef = {
      current: {
        encapsulationKeyPair: null,
        rootIdentity: null as {
          encapsulationPublicKey: Uint8Array;
          signingFingerprint: string;
          signingPublicKey: Uint8Array;
        } | null,
        seedPhrase: null,
        signingFingerprint: null as string | null,
        signingKeyPair: null,
      },
    };
    const api = {
      authenticate: async () => ({
        authenticated: true,
        isRoot: false,
        organizationId: "org-1",
        rootContainerId: "root-1",
        token: "new-device-token",
        userId,
        wsTicket: "ws-1",
      }),
      cancelDevicePairingResult: async () => ({
        data: { cancelled: true },
        ok: true as const,
        status: 200,
      }),
      createDevicePairingResult: async (body: {
        deviceId: string;
        encapsulationPublicKey: string;
        signingPublicKey: string;
      }) => {
        createdRef.current = {
          ...body,
          pairingId: "a".repeat(32),
          statusToken: "b".repeat(32),
        };
        return {
          data: {
            expiresAt: new Date(Date.now() + 300_000).toISOString(),
            pairingId: createdRef.current.pairingId,
            statusToken: createdRef.current.statusToken,
          },
          ok: true as const,
          status: 200,
        };
      },
      getDevicePairingStatusResult: async () => {
        const created = createdRef.current;
        if (!created || !v2) {
          return { message: "missing", ok: false as const, status: 404 };
        }
        const parsed = parseDevicePairingToken(token);
        if (!parsed) throw new Error("expected token");
        const cp = userDeviceStateCheckpoint(v2.progress);
        const rootSigningPublicKey = bytesToBase64(
          rootSigning.signingPublicKey,
        );
        const rootRecoveryPublicKey = bytesToBase64(rootRecovery.publicKey);
        return {
          data: {
            approvalTag: computeDevicePairingApprovalTag({
              headStateHash: cp.stateHash,
              pairingId: created.pairingId,
              pairingNonceHex: parsed.pairingNonceHex,
              rootRecoveryPublicKey,
              rootSigningPublicKey,
              userId,
            }),
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
            headStateHash: cp.stateHash,
            pairingId: created.pairingId,
            rootRecoveryPublicKey,
            rootSigningPublicKey,
            status: "completed" as const,
            userId,
          },
          ok: true as const,
          status: 200,
        };
      },
      getUserDeviceChainResult: async () => {
        if (!v2) throw new Error("expected v2");
        const cp = userDeviceStateCheckpoint(v2.progress);
        return {
          data: {
            head: { stateHash: cp.stateHash, userId, version: cp.version },
            links: [v1.bundle.link, v2.bundle.link],
          },
          ok: true as const,
          status: 200,
        };
      },
      getUserDeviceKeysResult: async () => {
        if (!v2) throw new Error("expected v2");
        const cp = userDeviceStateCheckpoint(v2.progress);
        return {
          data: {
            head: { stateHash: cp.stateHash, userId, version: cp.version },
            keyEnvelopes: v2.bundle.keyEnvelopes,
            sealedUserKeyring: v2.bundle.sealedUserKeyring,
          },
          ok: true as const,
          status: 200,
        };
      },
      logout: async () => ({ message: "ok" }),
      setAuthToken: () => undefined,
    } as unknown as ApiClient;

    const initiator = createDevicePairingInitiator({
      api,
      commitAuthenticatedSession: async () => undefined,
      database: { execSql, id: "db-1", status: "ready" },
      identity: {
        setDeviceBackedIdentity: async (rootIdentity) => {
          snapshotRef.current = {
            encapsulationKeyPair: null,
            rootIdentity,
            seedPhrase: null,
            signingFingerprint: rootIdentity.signingFingerprint,
            signingKeyPair: null,
          };
          return snapshotRef.current;
        },
        get snapshot() {
          return snapshotRef.current;
        },
      },
      identityTrustDomain: trustDomain,
      pinLocalUserIdentity: async () => undefined,
      reportSecurityIncident: async () => undefined,
      session: () =>
        ({
          authToken: null,
          logout: () => undefined,
          organizationId: null,
        }) as unknown as Session,
    });

    const started = await initiator.startPairing();
    const created = createdRef.current;
    if (started.status !== "started" || !created) {
      throw new Error("expected pairing to start");
    }
    token = started.pairing.token;
    const epochSecrets = input.removeOldOnChain
      ? [epoch1, createUserKeyEpochSecret()]
      : [epoch1];
    v2 = await authorUserDeviceState({
      addDevices: [
        {
          deviceId: created.deviceId,
          encapsulationPublicKey: base64ToBytes(created.encapsulationPublicKey),
          descriptor: null,
          label: null,
          signingPublicKey: base64ToBytes(created.signingPublicKey),
        },
      ],
      identity,
      keyEpochSecrets: epochSecrets,
      progress: v1.progress,
      removeDeviceIds: input.removeOldOnChain ? [oldDevice.deviceId] : [],
      signedAt: "2026-12-04T06:05:00.000Z",
      signer: {
        kind: "root",
        signingPrivateKey: rootSigning.signingPrivateKey,
      },
    });
    await initiator.pollPairing(started.pairing.pairingId);
    const outcome = await initiator.finishPairing(started.pairing.pairingId);
    const stored = await loadUserDeviceEnrollment(execSql, {
      identityTrustDomain: trustDomain,
      userId,
    });
    return {
      newDeviceId: created.deviceId,
      outcome,
      rootFingerprint: await toFingerprint(rootSigning.signingPublicKey),
      stored,
    };
  } finally {
    close();
  }
}

describe("devicePairingInitiator re-pairing over prior enrollments", () => {
  test("re-pairs cleanly over a locally marked removed enrollment on a newer chain version", async () => {
    const result = await runReplacementPairing({
      localStatus: "removed",
      removeOldOnChain: true,
    });
    expect(result.outcome).toMatchObject({
      deviceId: result.newDeviceId,
      status: "paired",
    });
    expect(result.stored?.status).toBe("enrolled");
    expect(result.stored?.deviceId).toBe(result.newDeviceId);
  });

  test("re-pairs cleanly over a stale local enrolled row once the verified chain shows it removed", async () => {
    const result = await runReplacementPairing({
      localStatus: "enrolled",
      removeOldOnChain: true,
    });
    expect(result.outcome).toMatchObject({
      deviceId: result.newDeviceId,
      status: "paired",
    });
    expect(result.stored?.status).toBe("enrolled");
    expect(result.stored?.deviceId).toBe(result.newDeviceId);
  });

  test("refuses replacing an enrollment that is still active on the verified chain", async () => {
    await expect(
      runReplacementPairing({
        localStatus: "enrolled",
        removeOldOnChain: false,
      }),
    ).rejects.toThrow(UserDeviceEnrollmentConflictError);
  });
});
