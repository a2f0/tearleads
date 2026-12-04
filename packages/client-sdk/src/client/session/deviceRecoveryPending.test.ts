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
import type { Session } from "./sessionTypes";

describe("recoverUserDeviceWithSeedPhrase pending key durability", () => {
  test("persists pending device keys before chain commit and adopts them on retry after a post-commit failure", async () => {
    const { close, execSql } = await createTestExecSql(
      "device-recovery-pending",
    );
    try {
      const seedPhrase = createIdentitySeedPhraseFromEntropy(
        new Uint8Array(32).fill(0x88),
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
      const v2 = await authorUserDeviceState({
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
      await saveUserDeviceEnrollment(
        execSql,
        { identityTrustDomain: trustDomain, userId },
        { deviceId: oldDevice.deviceId, status: "removed" },
        () => undefined,
      );

      let latestBundle = v2.bundle;
      let latestProgress = v2.progress;
      const chainLinks = [v1.bundle.link, v2.bundle.link];
      let commitCalls = 0;
      let pendingSeenAtCommit: string | null = null;
      let failPinOnce = true;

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
          commitCalls += 1;
          const storedAtCommit = await loadUserDeviceEnrollment(execSql, {
            identityTrustDomain: trustDomain,
            userId,
          });
          pendingSeenAtCommit =
            storedAtCommit?.status === "pending"
              ? storedAtCommit.deviceId
              : null;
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
          if (failPinOnce) {
            failPinOnce = false;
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

      // First attempt fails right after chain commit: pending keys must already
      // have been persisted BEFORE commitUserDeviceStateResult ran.
      await expect(
        recoverUserDeviceWithSeedPhrase(deps, seedPhrase),
      ).rejects.toThrow("simulated crash after chain commit");
      expect(commitCalls).toBe(1);
      expect(pendingSeenAtCommit).not.toBeNull();
      const afterCrash = await loadUserDeviceEnrollment(execSql, {
        identityTrustDomain: trustDomain,
        userId,
      });
      expect(afterCrash?.status).toBe("pending");
      expect(afterCrash?.deviceId).toBe(pendingSeenAtCommit ?? "");

      // Retrying recovery adopts that exact active pending device WITHOUT
      // issuing a second chain commit or leaving an orphan device.
      const retry = await recoverUserDeviceWithSeedPhrase(deps, seedPhrase);
      expect(retry).toMatchObject({
        deviceId: pendingSeenAtCommit,
        status: "recovered",
        userId,
      });
      expect(commitCalls).toBe(1);
      const afterRetry = await loadUserDeviceEnrollment(execSql, {
        identityTrustDomain: trustDomain,
        userId,
      });
      expect(afterRetry?.status).toBe("enrolled");
      expect(afterRetry?.deviceId).toBe(pendingSeenAtCommit ?? "");
    } finally {
      close();
    }
  });
});
