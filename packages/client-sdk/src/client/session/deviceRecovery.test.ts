import { describe, expect, test } from "bun:test";
import type { ApiClient } from "@tearleads/api-client";
import {
  authorUserDeviceState,
  createIdentitySeedPhraseFromEntropy,
  createUserKeyEpochSecret,
  generateIdentityKeyPairsFromSeedPhrase,
  generateUserDeviceKeys,
  toFingerprint,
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

describe("recoverUserDeviceWithSeedPhrase", () => {
  test("returns invalid_seed_phrase for invalid input", async () => {
    const { close, execSql } = await createTestExecSql("recovery-invalid-test");
    try {
      const outcome = await recoverUserDeviceWithSeedPhrase(
        {
          api: {} as ApiClient,
          commitAuthenticatedSession: async () => undefined,
          database: { execSql, id: "db-1", status: "ready" },
          identity: {
            snapshot: {
              encapsulationKeyPair: null,
              rootIdentity: null,
              seedPhrase: null,
              signingFingerprint: null,
              signingKeyPair: null,
            },
          },
          identityTrustDomain: "https://api.example.test",
          pinLocalUserIdentity: async () => undefined,
          reportSecurityIncident: async () => undefined,
          session: () =>
            ({
              authToken: null,
              organizationId: null,
              userId: null,
            }) as unknown as Session,
        },
        "not a valid recovery phrase",
      );
      expect(outcome).toEqual({ status: "invalid_seed_phrase" });
    } finally {
      close();
    }
  });

  test("refuses recovery into another active identity's database", async () => {
    const { close, execSql } = await createTestExecSql("recovery-mismatch");
    try {
      const seedPhrase = createIdentitySeedPhraseFromEntropy(
        new Uint8Array(32).fill(0x41),
      );
      const outcome = await recoverUserDeviceWithSeedPhrase(
        {
          api: {} as ApiClient,
          commitAuthenticatedSession: async () => undefined,
          database: { execSql, id: "db-1", status: "ready" },
          identity: {
            snapshot: {
              encapsulationKeyPair: null,
              rootIdentity: null,
              seedPhrase: null,
              signingFingerprint: "8".repeat(64),
              signingKeyPair: null,
            },
          },
          identityTrustDomain: "https://api.example.test",
          pinLocalUserIdentity: async () => undefined,
          reportSecurityIncident: async () => undefined,
          session: () =>
            ({
              authToken: null,
              organizationId: null,
              userId: null,
            }) as unknown as Session,
        },
        seedPhrase,
      );
      expect(outcome).toMatchObject({ status: "unavailable" });
    } finally {
      close();
    }
  });

  test("replaces a removed enrollment via allowRecoveryReplacement and revokes deviceAuth on commit error", async () => {
    const { close, execSql } = await createTestExecSql("recovery-replace");
    try {
      const seedPhrase = createIdentitySeedPhraseFromEntropy(
        new Uint8Array(32).fill(0x42),
      );
      const derived = await generateIdentityKeyPairsFromSeedPhrase(seedPhrase);
      const rootFingerprint = await toFingerprint(
        derived.signingKeyPair.signingPublicKey,
      );
      const userId = "22222222-2222-4222-8222-222222222222";
      const trustDomain = "https://api.example.test";
      const oldDevice = generateUserDeviceKeys();
      const epochSecret = createUserKeyEpochSecret();
      const genesis = await authorUserDeviceState({
        addDevices: [
          {
            deviceId: oldDevice.deviceId,
            encapsulationPublicKey: oldDevice.encapsulationKeyPair.publicKey,
            descriptor: null,
            label: null,
            signingPublicKey: oldDevice.signingKeyPair.signingPublicKey,
          },
        ],
        identity: {
          rootRecoveryPublicKey: derived.encapsulationKeyPair.publicKey,
          rootSigningPublicKey: derived.signingKeyPair.signingPublicKey,
          userId,
        },
        keyEpochSecrets: [epochSecret],
        progress: null,
        removeDeviceIds: [],
        signedAt: "2026-12-04T06:00:00.000Z",
        signer: {
          kind: "root",
          signingPrivateKey: derived.signingKeyPair.signingPrivateKey,
        },
      });
      // Enroll then mark the old device as removed in SQLite.
      await saveUserDeviceEnrollment(
        execSql,
        { identityTrustDomain: trustDomain, userId },
        {
          checkpoint: userDeviceStateCheckpoint(genesis.progress),
          deviceId: oldDevice.deviceId,
          encapsulationKeyPair: oldDevice.encapsulationKeyPair,
          keyEpochSecrets: [epochSecret],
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

      const removed = await authorUserDeviceState({
        addDevices: [],
        identity: {
          rootRecoveryPublicKey: derived.encapsulationKeyPair.publicKey,
          rootSigningPublicKey: derived.signingKeyPair.signingPublicKey,
          userId,
        },
        keyEpochSecrets: [epochSecret, createUserKeyEpochSecret()],
        progress: genesis.progress,
        removeDeviceIds: [oldDevice.deviceId],
        signedAt: "2026-12-04T06:05:00.000Z",
        signer: {
          kind: "root",
          signingPrivateKey: derived.signingKeyPair.signingPrivateKey,
        },
      });
      let latestBundle = removed.bundle;
      let latestProgress = removed.progress;
      const chainLinks = [genesis.bundle.link, removed.bundle.link];
      const rootIdentity = {
        rootRecoveryPublicKey: derived.encapsulationKeyPair.publicKey,
        rootSigningPublicKey: derived.signingKeyPair.signingPublicKey,
        userId,
      };
      const revocations: string[] = [];
      let authCalls = 0;
      let commitCalls = 0;
      let failSessionCommitOnce = true;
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
        authenticate: async () => {
          authCalls += 1;
          return {
            authenticated: true,
            isRoot: false,
            organizationId: "org-1",
            rootContainerId: "root-1",
            token: authCalls === 1 ? "root-temp-token" : "device-new-token",
            userId,
            wsTicket: "ws-1",
          };
        },
        commitUserDeviceStateResult: async (bundle: typeof latestBundle) => {
          commitCalls += 1;
          latestBundle = bundle;
          chainLinks.push(bundle.link);
          const verified = await verifyUserDeviceChain({
            identity: rootIdentity,
            links: chainLinks,
          });
          if (!verified.ok) throw verified.error;
          latestProgress = verified.value;
          const nextHash = userDeviceStateCheckpoint(latestProgress).stateHash;
          return {
            data: {
              head: {
                stateHash: nextHash,
                userId,
                version: bundle.link.state.version,
              },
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
        logout: async (token?: string) => {
          if (token) revocations.push(token);
          return { message: "ok" };
        },
        setAuthToken: () => undefined,
      } as unknown as ApiClient;

      const recoveryDeps = {
        api,
        commitAuthenticatedSession: async () => {
          if (failSessionCommitOnce) {
            failSessionCommitOnce = false;
            throw new Error("session commit refused");
          }
        },
        database: { execSql, id: "db-1", status: "ready" as const },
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
        pinLocalUserIdentity: async () => undefined,
        reportSecurityIncident: async () => undefined,
        session: () =>
          ({
            authToken: null,
            organizationId: null,
            userId: null,
          }) as unknown as Session,
      };
      await expect(
        recoverUserDeviceWithSeedPhrase(recoveryDeps, seedPhrase),
      ).rejects.toThrow("session commit refused");

      // Both the temporary root token AND the uncommitted device token were revoked,
      // identity was restored to null, and the new enrollment replaced the removed row.
      expect(revocations).toContain("root-temp-token");
      expect(revocations).toContain("device-new-token");
      expect(snapshotRef.current.signingFingerprint).toBeNull();
      const stored = await loadUserDeviceEnrollment(execSql, {
        identityTrustDomain: trustDomain,
        userId,
      });
      expect(stored?.status).toBe("enrolled");
      expect(stored?.deviceId).not.toBe(oldDevice.deviceId);
      expect(commitCalls).toBe(1);
      expect(rootFingerprint).toHaveLength(64);

      // Retrying recovery after a failure between enrollment and session commit
      // adopts the active enrolled device without committing a duplicate device.
      const retried = await recoverUserDeviceWithSeedPhrase(
        recoveryDeps,
        seedPhrase,
      );
      expect(retried).toMatchObject({
        deviceId: stored?.deviceId,
        status: "recovered",
        userId,
      });
      expect(commitCalls).toBe(1);
    } finally {
      close();
    }
  });

  test("refuses recovery with removeOtherDevices=false BEFORE committing when an off-chain active local enrollment exists", async () => {
    const { close, execSql } = await createTestExecSql("recovery-no-orphan");
    try {
      const seedPhrase = createIdentitySeedPhraseFromEntropy(
        new Uint8Array(32).fill(0x58),
      );
      const derived = await generateIdentityKeyPairsFromSeedPhrase(seedPhrase);
      const userId = "55555555-5555-4555-8555-555555555555";
      const trustDomain = "https://api.example.test";
      const chainDevice = generateUserDeviceKeys();
      const localUnchainedDevice = generateUserDeviceKeys();
      const epochSecret = createUserKeyEpochSecret();
      const genesis = await authorUserDeviceState({
        addDevices: [
          {
            deviceId: chainDevice.deviceId,
            encapsulationPublicKey: chainDevice.encapsulationKeyPair.publicKey,
            descriptor: null,
            label: null,
            signingPublicKey: chainDevice.signingKeyPair.signingPublicKey,
          },
        ],
        identity: {
          rootRecoveryPublicKey: derived.encapsulationKeyPair.publicKey,
          rootSigningPublicKey: derived.signingKeyPair.signingPublicKey,
          userId,
        },
        keyEpochSecrets: [epochSecret],
        progress: null,
        removeDeviceIds: [],
        signedAt: "2026-12-04T06:00:00.000Z",
        signer: {
          kind: "root",
          signingPrivateKey: derived.signingKeyPair.signingPrivateKey,
        },
      });
      await saveUserDeviceEnrollment(
        execSql,
        { identityTrustDomain: trustDomain, userId },
        {
          checkpoint: userDeviceStateCheckpoint(genesis.progress),
          deviceId: localUnchainedDevice.deviceId,
          encapsulationKeyPair: localUnchainedDevice.encapsulationKeyPair,
          keyEpochSecrets: [epochSecret],
          signingKeyPair: localUnchainedDevice.signingKeyPair,
          status: "enrolled",
        },
        () => undefined,
      );
      let commitCalls = 0;
      const cp = userDeviceStateCheckpoint(genesis.progress);
      const api = {
        authenticate: async () => ({
          authenticated: true,
          isRoot: false,
          organizationId: "org-1",
          rootContainerId: "root-1",
          token: "root-temp-token",
          userId,
          wsTicket: "ws-1",
        }),
        commitUserDeviceStateResult: async () => {
          commitCalls += 1;
          throw new Error("should not commit");
        },
        getUserDeviceChainResult: async () => ({
          data: {
            head: { stateHash: cp.stateHash, userId, version: cp.version },
            links: [genesis.bundle.link],
          },
          ok: true as const,
          status: 200,
        }),
        getUserDeviceKeysResult: async () => ({
          data: {
            head: { stateHash: cp.stateHash, userId, version: cp.version },
            keyEnvelopes: genesis.bundle.keyEnvelopes,
            sealedUserKeyring: genesis.bundle.sealedUserKeyring,
          },
          ok: true as const,
          status: 200,
        }),
        logout: async () => ({ message: "ok" }),
        setAuthToken: () => undefined,
      } as unknown as ApiClient;

      const outcome = await recoverUserDeviceWithSeedPhrase(
        {
          api,
          commitAuthenticatedSession: async () => undefined,
          database: { execSql, id: "db-1", status: "ready" },
          identity: {
            snapshot: {
              encapsulationKeyPair: null,
              rootIdentity: null,
              seedPhrase: null,
              signingFingerprint: null,
              signingKeyPair: null,
            },
          },
          identityTrustDomain: trustDomain,
          pinLocalUserIdentity: async () => undefined,
          reportSecurityIncident: async () => undefined,
          session: () =>
            ({
              authToken: null,
              organizationId: null,
              userId: null,
            }) as unknown as Session,
        },
        seedPhrase,
        { removeOtherDevices: false },
      );
      expect(outcome.status).toBe("unavailable");
      expect(commitCalls).toBe(0);
    } finally {
      close();
    }
  });
});
