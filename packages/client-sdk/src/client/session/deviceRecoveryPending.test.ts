import { describe, expect, test } from "bun:test";
import type { ApiClient } from "@tearleads/api-client";
import {
  authorUserDeviceState,
  createIdentitySeedPhraseFromEntropy,
  createUserKeyEpochSecret,
  generateIdentityKeyPairsFromSeedPhrase,
  generateUserDeviceKeys,
  userDeviceStateCheckpoint,
  verifyUserDeviceChain,
} from "@tearleads/crypto";
import { createTestExecSql } from "@tearleads/test-utils";
import {
  loadUserDeviceEnrollment,
  saveUserDeviceEnrollment,
} from "../../data/trustedUserIdentity";
import { recoverUserDeviceWithSeedPhrase } from "./deviceRecovery";
import {
  type SessionAuthController,
  signInWithInstallKey,
} from "./sessionDeviceSignIn";
import type { Session, SessionDependencies } from "./sessionTypes";

async function createPendingRecoveryHarness(options: {
  readonly localStatus: "none" | "enrolled" | "removed";
  readonly name: string;
  readonly seedByte: number;
  readonly serverRemovedOldDevice: boolean;
}) {
  const { close, execSql } = await createTestExecSql(options.name);
  const seedPhrase = createIdentitySeedPhraseFromEntropy(
    new Uint8Array(32).fill(options.seedByte),
  );
  const derived = await generateIdentityKeyPairsFromSeedPhrase(seedPhrase);
  const userId = "88888888-8888-4888-8888-888888888888";
  const trustDomain = "https://api.example.test";
  const oldDevice = generateUserDeviceKeys();
  const epoch1 = createUserKeyEpochSecret();
  const identity = {
    rootRecoveryPublicKey: derived.encapsulationKeyPair.publicKey,
    rootSigningPublicKey: derived.signingKeyPair.signingPublicKey,
    userId,
  };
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
      signingPrivateKey: derived.signingKeyPair.signingPrivateKey,
    },
  });
  const v2 = options.serverRemovedOldDevice
    ? await authorUserDeviceState({
        addDevices: [],
        identity,
        keyEpochSecrets: [epoch1, createUserKeyEpochSecret()],
        progress: v1.progress,
        removeDeviceIds: [oldDevice.deviceId],
        signedAt: "2026-12-04T06:05:00.000Z",
        signer: {
          kind: "root",
          signingPrivateKey: derived.signingKeyPair.signingPrivateKey,
        },
      })
    : null;
  if (options.localStatus !== "none") {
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
  }
  if (options.localStatus === "removed") {
    await saveUserDeviceEnrollment(
      execSql,
      { identityTrustDomain: trustDomain, userId },
      { deviceId: oldDevice.deviceId, status: "removed" },
      () => undefined,
    );
  }

  let latestBundle = v2 ? v2.bundle : v1.bundle;
  let latestProgress = v2 ? v2.progress : v1.progress;
  const chainLinks = v2 ? [v1.bundle.link, v2.bundle.link] : [v1.bundle.link];
  const state = {
    commitCalls: 0,
    failPinOnce: true,
    pendingSeenAtCommit: null as string | null,
  };

  const api = {
    authenticate: async () => ({
      authenticated: true,
      isRoot: false,
      organizationId: "org-1",
      rootContainerId: "root-1",
      token: "recovery-token",
      userId,
      wsTicket: "ws-1",
    }),
    commitUserDeviceStateResult: async (bundle: typeof latestBundle) => {
      state.commitCalls += 1;
      const storedAtCommit = await loadUserDeviceEnrollment(execSql, {
        identityTrustDomain: trustDomain,
        userId,
      });
      state.pendingSeenAtCommit =
        storedAtCommit?.status === "pending" ? storedAtCommit.deviceId : null;
      latestBundle = bundle;
      chainLinks.push(bundle.link);
      const verified = await verifyUserDeviceChain({
        identity,
        links: chainLinks,
      });
      if (!verified.ok) throw verified.error;
      latestProgress = verified.value;
      const cp = userDeviceStateCheckpoint(latestProgress);
      return {
        data: {
          head: { stateHash: cp.stateHash, userId, version: cp.version },
        },
        ok: true as const,
        status: 200,
      };
    },
    getUserDeviceChainResult: async () => {
      const cp = userDeviceStateCheckpoint(latestProgress);
      return {
        data: {
          head: { stateHash: cp.stateHash, userId, version: cp.version },
          links: [...chainLinks],
        },
        ok: true as const,
        status: 200,
      };
    },
    getUserDeviceKeysResult: async () => {
      const cp = userDeviceStateCheckpoint(latestProgress);
      return {
        data: {
          head: { stateHash: cp.stateHash, userId, version: cp.version },
          keyEnvelopes: latestBundle.keyEnvelopes,
          sealedUserKeyring: latestBundle.sealedUserKeyring,
        },
        ok: true as const,
        status: 200,
      };
    },
    logout: async () => ({ message: "ok" }),
    setAuthToken: () => undefined,
  } as unknown as ApiClient;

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
  const deps = {
    api,
    commitAuthenticatedSession: async () => undefined,
    database: { execSql, id: "db-1", status: "ready" as const },
    identity: {
      setDeviceBackedIdentity: async (rootIdentity: {
        encapsulationPublicKey: Uint8Array;
        signingFingerprint: string;
        signingPublicKey: Uint8Array;
      }) => {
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
    pinLocalUserIdentity: async () => {
      if (state.failPinOnce) {
        state.failPinOnce = false;
        throw new Error("simulated crash after chain commit");
      }
    },
    reportSecurityIncident: async () => undefined,
    session: () =>
      ({
        authToken: null,
        organizationId: null,
        snapshot: { twoFactorDeviceToken: null },
        userId: null,
      }) as unknown as Session,
  };

  return {
    api,
    close,
    deps,
    execSql,
    oldDevice,
    seedPhrase,
    state,
    trustDomain,
    userId,
  };
}

describe("recoverUserDeviceWithSeedPhrase pending key durability", () => {
  test("persists pending device keys before chain commit and adopts them on retry after a post-commit failure", async () => {
    const h = await createPendingRecoveryHarness({
      localStatus: "removed",
      name: "device-recovery-pending-removed",
      seedByte: 0x88,
      serverRemovedOldDevice: true,
    });
    try {
      await expect(
        recoverUserDeviceWithSeedPhrase(h.deps, h.seedPhrase),
      ).rejects.toThrow("simulated crash after chain commit");
      expect(h.state.commitCalls).toBe(1);
      expect(h.state.pendingSeenAtCommit).not.toBeNull();
      const afterCrash = await loadUserDeviceEnrollment(h.execSql, {
        identityTrustDomain: h.trustDomain,
        userId: h.userId,
      });
      expect(afterCrash?.status).toBe("pending");
      expect(afterCrash?.deviceId).toBe(h.state.pendingSeenAtCommit ?? "");

      const retry = await recoverUserDeviceWithSeedPhrase(h.deps, h.seedPhrase);
      expect(retry).toMatchObject({
        deviceId: h.state.pendingSeenAtCommit,
        status: "recovered",
        userId: h.userId,
      });
      expect(h.state.commitCalls).toBe(1);
      const afterRetry = await loadUserDeviceEnrollment(h.execSql, {
        identityTrustDomain: h.trustDomain,
        userId: h.userId,
      });
      expect(afterRetry?.status).toBe("enrolled");
      expect(afterRetry?.deviceId).toBe(h.state.pendingSeenAtCommit ?? "");
    } finally {
      h.close();
    }
  });

  test("persists pending keys before commit when replacing an active local enrollment via removeOtherDevices", async () => {
    const h = await createPendingRecoveryHarness({
      localStatus: "enrolled",
      name: "device-recovery-pending-active",
      seedByte: 0x89,
      serverRemovedOldDevice: false,
    });
    try {
      await expect(
        recoverUserDeviceWithSeedPhrase(h.deps, h.seedPhrase, {
          removeOtherDevices: true,
        }),
      ).rejects.toThrow("simulated crash after chain commit");
      expect(h.state.commitCalls).toBe(1);
      expect(h.state.pendingSeenAtCommit).not.toBeNull();
      expect(h.state.pendingSeenAtCommit).not.toBe(h.oldDevice.deviceId);
      const afterCrash = await loadUserDeviceEnrollment(h.execSql, {
        identityTrustDomain: h.trustDomain,
        userId: h.userId,
      });
      expect(afterCrash?.status).toBe("pending");
      expect(afterCrash?.deviceId).toBe(h.state.pendingSeenAtCommit ?? "");

      const retry = await recoverUserDeviceWithSeedPhrase(
        h.deps,
        h.seedPhrase,
        { removeOtherDevices: true },
      );
      expect(retry).toMatchObject({
        deviceId: h.state.pendingSeenAtCommit,
        status: "recovered",
        userId: h.userId,
      });
      expect(h.state.commitCalls).toBe(1);
    } finally {
      h.close();
    }
  });

  test("recovers cleanly after an offline-removed local enrollment gets 404 on device sign-in", async () => {
    const h = await createPendingRecoveryHarness({
      localStatus: "enrolled",
      name: "device-recovery-offline-removed",
      seedByte: 0x8a,
      serverRemovedOldDevice: true,
    });
    h.state.failPinOnce = false;
    try {
      const signInApi = {
        ...h.api,
        authenticate: async () => null,
        getRequestFailure: () => ({ status: 404 }),
      } as unknown as ApiClient;
      const signInOutcome = await signInWithInstallKey(
        {
          api: signInApi,
          deviceSignInKey: async () => ({
            key: {
              deviceId: h.oldDevice.deviceId,
              fingerprint: "old-device-fp",
              privateKey: h.oldDevice.signingKeyPair.signingPrivateKey,
              publicKey: h.oldDevice.signingKeyPair.signingPublicKey,
            },
            status: "enrolled",
          }),
          logError: () => undefined,
        } as unknown as SessionDependencies,
        {
          authToken: null,
          clearAuthentication: () => undefined,
          commitContext: () => undefined,
          setContext: () => undefined,
          snapshot: { twoFactorDeviceToken: null },
        } as unknown as SessionAuthController,
        {
          fingerprint: "root-fp",
          isCurrent: () => true,
          privateKey: null,
          signIn: { renewal: false },
          snapshotAtStart: {
            authToken: null,
            twoFactorDeviceToken: null,
          } as Session["snapshot"],
        },
      );
      expect(signInOutcome).toEqual({
        authentication: null,
        deviceKey: null,
        removed: true,
      });

      // Local SQLite still holds the old `enrolled` row from v1 (offline when
      // removed on another device). Cold recovery verifies the server's v2 chain
      // showing this device was removed and recovers cleanly into a new device.
      const recovered = await recoverUserDeviceWithSeedPhrase(
        h.deps,
        h.seedPhrase,
      );
      expect(recovered).toMatchObject({
        status: "recovered",
        userId: h.userId,
      });
      if (recovered.status !== "recovered")
        throw new Error("expected recovery");
      expect(recovered.deviceId).not.toBe(h.oldDevice.deviceId);
    } finally {
      h.close();
    }
  });

  test("revokes other active devices when retrying an interrupted pending recovery with removeOtherDevices=true", async () => {
    const h = await createPendingRecoveryHarness({
      localStatus: "none",
      name: "device-recovery-pending-remove-others",
      seedByte: 0x8b,
      serverRemovedOldDevice: false,
    });
    try {
      // Simulate an interrupted removeOtherDevices=false recovery: new device
      // is committed on-chain alongside `oldDevice`, and local row is `pending`.
      await expect(
        recoverUserDeviceWithSeedPhrase(h.deps, h.seedPhrase, {
          removeOtherDevices: false,
        }),
      ).rejects.toThrow("simulated crash after chain commit");
      expect(h.state.commitCalls).toBe(1);
      const pendingId = h.state.pendingSeenAtCommit;
      expect(pendingId).not.toBeNull();

      // Retrying with removeOtherDevices=true keeps the already-active pending
      // device and revokes `oldDevice` (removedDeviceCount === 1).
      const retry = await recoverUserDeviceWithSeedPhrase(
        h.deps,
        h.seedPhrase,
        { removeOtherDevices: true },
      );
      expect(retry).toMatchObject({
        deviceId: pendingId,
        removedDeviceCount: 1,
        status: "recovered",
        userId: h.userId,
      });
      expect(h.state.commitCalls).toBe(2);
    } finally {
      h.close();
    }
  });

  test("mints a fresh device when a stranded pending device was subsequently removed on the chain", async () => {
    const h = await createPendingRecoveryHarness({
      localStatus: "none",
      name: "device-recovery-pending-removed-on-chain",
      seedByte: 0x8c,
      serverRemovedOldDevice: true,
    });
    h.state.failPinOnce = false;
    try {
      // Seed a stranded local `pending` row whose deviceId (`oldDevice`) was
      // already committed AND removed on the verified chain (v2).
      await saveUserDeviceEnrollment(
        h.execSql,
        { identityTrustDomain: h.trustDomain, userId: h.userId },
        {
          checkpoint: null,
          deviceId: h.oldDevice.deviceId,
          encapsulationKeyPair: h.oldDevice.encapsulationKeyPair,
          keyEpochSecrets: [createUserKeyEpochSecret()],
          signingKeyPair: h.oldDevice.signingKeyPair,
          status: "pending",
        },
        () => undefined,
      );

      const recovered = await recoverUserDeviceWithSeedPhrase(
        h.deps,
        h.seedPhrase,
      );
      expect(recovered).toMatchObject({
        status: "recovered",
        userId: h.userId,
      });
      if (recovered.status !== "recovered")
        throw new Error("expected recovery");
      expect(recovered.deviceId).not.toBe(h.oldDevice.deviceId);
      expect(h.state.commitCalls).toBe(1);
      const stored = await loadUserDeviceEnrollment(h.execSql, {
        identityTrustDomain: h.trustDomain,
        userId: h.userId,
      });
      expect(stored?.status).toBe("enrolled");
      expect(stored?.deviceId).toBe(recovered.deviceId);
    } finally {
      h.close();
    }
  });
});
