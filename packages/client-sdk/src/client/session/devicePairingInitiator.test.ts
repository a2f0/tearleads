import { describe, expect, test } from "bun:test";
import type { ApiClient } from "@tearleads/api-client";
import {
  authorUserDeviceState,
  computeDevicePairingApprovalTag,
  createUserKeyEpochSecret,
  generateKemSeedAndKeyPair,
  generateSigningSeedAndKeyPair,
  KeyingVerificationError,
  parseDevicePairingToken,
  toFingerprint,
  userDeviceStateCheckpoint,
} from "@tearleads/crypto";
import { base64ToBytes, bytesToBase64 } from "@tearleads/encoding";
import { createTestExecSql } from "@tearleads/test-utils";
import { loadUserDeviceEnrollment } from "../../data/trustedUserIdentity";
import { createDevicePairingInitiator } from "./devicePairingInitiator";
import type { Session } from "./sessionTypes";

interface HarnessOptions {
  readonly activeSigningFingerprint?: string | null;
  readonly authUserIdOverride?: string;
  readonly commitError?: Error;
  readonly omitDeviceFromChain?: boolean;
  readonly overrideHeadHashInApproval?: string;
  readonly pinError?: Error;
  readonly tamperApprovalTag?: boolean;
}

async function createInitiatorHarness(options: HarnessOptions = {}) {
  const { close, execSql } = await createTestExecSql("pairing-initiator-test");
  const rootSigning = generateSigningSeedAndKeyPair();
  const rootRecovery = generateKemSeedAndKeyPair();
  const rootFingerprint = await toFingerprint(rootSigning.signingPublicKey);
  const userId = "11111111-1111-4111-8111-111111111111";
  const identity = {
    rootRecoveryPublicKey: rootRecovery.publicKey,
    rootSigningPublicKey: rootSigning.signingPublicKey,
    userId,
  };
  const epochSecret = createUserKeyEpochSecret();
  const revocations: string[] = [];
  const snapshotRef = {
    current: {
      encapsulationKeyPair: null,
      rootIdentity: null,
      seedPhrase: null,
      signingFingerprint: options.activeSigningFingerprint ?? null,
      signingKeyPair: null,
    } as {
      encapsulationKeyPair: null;
      rootIdentity: {
        encapsulationPublicKey: Uint8Array;
        signingFingerprint: string;
        signingPublicKey: Uint8Array;
      } | null;
      seedPhrase: null;
      signingFingerprint: string | null;
      signingKeyPair: null;
    },
  };

  let createdPairing: {
    deviceId: string;
    encapsulationPublicKey: string;
    pairingId: string;
    signingPublicKey: string;
    statusToken: string;
  } | null = null;
  let committedBundle: Awaited<
    ReturnType<typeof authorUserDeviceState>
  > | null = null;
  let storedToken = "";

  const api = {
    authenticate: async () => ({
      authenticated: true,
      isRoot: false,
      organizationId: "org-1",
      rootContainerId: "root-1",
      token: "new-device-token",
      userId: options.authUserIdOverride ?? userId,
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
      createdPairing = {
        ...body,
        pairingId: "a".repeat(32),
        statusToken: "b".repeat(32),
      };
      return {
        data: {
          expiresAt: new Date(Date.now() + 300_000).toISOString(),
          pairingId: createdPairing.pairingId,
          statusToken: createdPairing.statusToken,
        },
        ok: true as const,
        status: 200,
      };
    },
    getDevicePairingStatusResult: async () => {
      if (!createdPairing || !committedBundle) {
        return { message: "not found", ok: false as const, status: 404 };
      }
      const parsed = parseDevicePairingToken(storedToken);
      if (!parsed) throw new Error("expected token");
      const checkpoint = userDeviceStateCheckpoint(committedBundle.progress);
      const headStateHash =
        options.overrideHeadHashInApproval ?? checkpoint.stateHash;
      const rootSigningPublicKey = bytesToBase64(rootSigning.signingPublicKey);
      const rootRecoveryPublicKey = bytesToBase64(rootRecovery.publicKey);
      const approvalTag = computeDevicePairingApprovalTag({
        headStateHash,
        pairingId: createdPairing.pairingId,
        pairingNonceHex: parsed.pairingNonceHex,
        rootRecoveryPublicKey,
        rootSigningPublicKey,
        userId,
      });
      return {
        data: {
          approvalTag: options.tamperApprovalTag
            ? `${approvalTag.slice(0, -1)}${approvalTag.endsWith("0") ? "1" : "0"}`
            : approvalTag,
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          headStateHash,
          pairingId: createdPairing.pairingId,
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
      if (!committedBundle) {
        return { message: "missing", ok: false as const, status: 404 };
      }
      const checkpoint = userDeviceStateCheckpoint(committedBundle.progress);
      return {
        data: {
          head: {
            stateHash: checkpoint.stateHash,
            userId,
            version: checkpoint.version,
          },
          links: [committedBundle.bundle.link],
        },
        ok: true as const,
        status: 200,
      };
    },
    getUserDeviceKeysResult: async () => {
      if (!committedBundle) {
        return { message: "missing", ok: false as const, status: 404 };
      }
      const checkpoint = userDeviceStateCheckpoint(committedBundle.progress);
      return {
        data: {
          head: {
            stateHash: checkpoint.stateHash,
            userId,
            version: checkpoint.version,
          },
          keyEnvelopes: committedBundle.bundle.keyEnvelopes,
          sealedUserKeyring: committedBundle.bundle.sealedUserKeyring,
        },
        ok: true as const,
        status: 200,
      };
    },
    logout: async (token?: string) => {
      if (token) revocations.push(token);
      return { message: "ok" };
    },
    setAuthToken: () => undefined,
  } as unknown as ApiClient;

  let sessionLogouts = 0;
  let failNextCommit = options.commitError ?? null;
  const initiator = createDevicePairingInitiator({
    api,
    commitAuthenticatedSession: async () => {
      if (failNextCommit) {
        const error = failNextCommit;
        failNextCommit = null;
        throw error;
      }
    },
    database: { execSql, id: "db-1", status: "ready" },
    identity: {
      destroy: () => {
        snapshotRef.current = {
          encapsulationKeyPair: null,
          rootIdentity: null,
          seedPhrase: null,
          signingFingerprint: null,
          signingKeyPair: null,
        };
      },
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
    identityTrustDomain: "https://api.example.test",
    pinLocalUserIdentity: async () => {
      if (options.pinError) throw options.pinError;
    },
    reportSecurityIncident: async () => undefined,
    session: () =>
      ({
        authToken: null,
        logout: () => {
          sessionLogouts += 1;
        },
        organizationId: null,
      }) as unknown as Session,
  });

  async function startAndApprove() {
    const started = await initiator.startPairing();
    if (started.status !== "started" || !createdPairing) {
      throw new Error("expected pairing to start");
    }
    storedToken = started.pairing.token;
    const otherDeviceSigning = generateSigningSeedAndKeyPair();
    const otherDeviceKem = generateKemSeedAndKeyPair();
    committedBundle = await authorUserDeviceState({
      addDevices: options.omitDeviceFromChain
        ? [
            {
              deviceId: crypto.randomUUID(),
              encapsulationPublicKey: otherDeviceKem.publicKey,
              label: null,
              signingPublicKey: otherDeviceSigning.signingPublicKey,
            },
          ]
        : [
            {
              deviceId: createdPairing.deviceId,
              encapsulationPublicKey: base64ToBytes(
                createdPairing.encapsulationPublicKey,
              ),
              label: null,
              signingPublicKey: base64ToBytes(createdPairing.signingPublicKey),
            },
          ],
      identity,
      keyEpochSecrets: [epochSecret],
      progress: null,
      removeDeviceIds: [],
      signedAt: "2026-12-04T06:00:00.000Z",
      signer: {
        kind: "root",
        signingPrivateKey: rootSigning.signingPrivateKey,
      },
    });
    return started.pairing;
  }

  return {
    close,
    execSql,
    getSessionLogouts: () => sessionLogouts,
    initiator,
    revocations,
    rootFingerprint,
    snapshotRef,
    startAndApprove,
    userId,
  };
}

describe("devicePairingInitiator security guards", () => {
  test("rejects a tampered HMAC approvalTag during pollPairing", async () => {
    const h = await createInitiatorHarness({ tamperApprovalTag: true });
    try {
      const pairing = await h.startAndApprove();
      await expect(h.initiator.pollPairing(pairing.pairingId)).rejects.toThrow(
        KeyingVerificationError,
      );
    } finally {
      h.close();
    }
  });

  test("rejects auth.userId mismatch and revokes the issued token", async () => {
    const h = await createInitiatorHarness({
      authUserIdOverride: "user-mallory",
    });
    try {
      const pairing = await h.startAndApprove();
      await expect(
        h.initiator.pollPairing(pairing.pairingId),
      ).resolves.toMatchObject({
        status: "approved",
      });
      await expect(
        h.initiator.finishPairing(pairing.pairingId),
      ).rejects.toThrow(KeyingVerificationError);
      expect(h.revocations).toContain("new-device-token");
    } finally {
      h.close();
    }
  });

  test("rejects an approved headStateHash absent from the verified chain", async () => {
    const h = await createInitiatorHarness({
      overrideHeadHashInApproval: "f".repeat(64),
    });
    try {
      const pairing = await h.startAndApprove();
      await h.initiator.pollPairing(pairing.pairingId);
      await expect(
        h.initiator.finishPairing(pairing.pairingId),
      ).rejects.toThrow(KeyingVerificationError);
      expect(h.revocations).toContain("new-device-token");
    } finally {
      h.close();
    }
  });

  test("rejects when this device's keys are missing from the verified chain", async () => {
    const h = await createInitiatorHarness({ omitDeviceFromChain: true });
    try {
      const pairing = await h.startAndApprove();
      await h.initiator.pollPairing(pairing.pairingId);
      await expect(
        h.initiator.finishPairing(pairing.pairingId),
      ).rejects.toThrow(KeyingVerificationError);
      expect(h.revocations).toContain("new-device-token");
    } finally {
      h.close();
    }
  });

  test("refuses pairing into another active identity's database", async () => {
    const h = await createInitiatorHarness({
      activeSigningFingerprint: "9".repeat(64),
    });
    try {
      const pairing = await h.startAndApprove();
      await h.initiator.pollPairing(pairing.pairingId);
      const outcome = await h.initiator.finishPairing(pairing.pairingId);
      expect(outcome).toMatchObject({ status: "unavailable" });
      expect(h.snapshotRef.current.signingFingerprint).toBe("9".repeat(64));
    } finally {
      h.close();
    }
  });

  test("restores previous identity snapshot, leaves no stranded enrollment, and allows retry if session commit fails", async () => {
    const h = await createInitiatorHarness({
      commitError: new Error("root acknowledgment refused"),
    });
    try {
      const pairing = await h.startAndApprove();
      await h.initiator.pollPairing(pairing.pairingId);
      await expect(
        h.initiator.finishPairing(pairing.pairingId),
      ).rejects.toThrow("root acknowledgment refused");
      expect(h.snapshotRef.current.signingFingerprint).toBeNull();
      expect(h.revocations).toContain("new-device-token");
      expect(
        await loadUserDeviceEnrollment(h.execSql, {
          identityTrustDomain: "https://api.example.test",
          userId: h.userId,
        }),
      ).toBeNull();

      // A fresh pairing attempt with a new deviceId now succeeds cleanly.
      const retry = await h.startAndApprove();
      await h.initiator.pollPairing(retry.pairingId);
      const outcome = await h.initiator.finishPairing(retry.pairingId);
      expect(outcome).toMatchObject({ status: "paired", userId: h.userId });
      expect(
        (
          await loadUserDeviceEnrollment(h.execSql, {
            identityTrustDomain: "https://api.example.test",
            userId: h.userId,
          })
        )?.status,
      ).toBe("enrolled");
    } finally {
      h.close();
    }
  });

  test("logs out, restores identity, and revokes token if enrollment persistence fails after session commit", async () => {
    const h = await createInitiatorHarness({
      pinError: new Error("pin persistence failed"),
    });
    try {
      const pairing = await h.startAndApprove();
      await h.initiator.pollPairing(pairing.pairingId);
      await expect(
        h.initiator.finishPairing(pairing.pairingId),
      ).rejects.toThrow("pin persistence failed");
      expect(h.getSessionLogouts()).toBe(1);
      expect(h.snapshotRef.current.signingFingerprint).toBeNull();
      expect(h.revocations).toContain("new-device-token");
      expect(
        await loadUserDeviceEnrollment(h.execSql, {
          identityTrustDomain: "https://api.example.test",
          userId: h.userId,
        }),
      ).toBeNull();
    } finally {
      h.close();
    }
  });
});
