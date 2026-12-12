import { describe, expect, test } from "bun:test";
import type { ApiClient } from "@tearleads/api-client";
import {
  createUserKeyEpochSecret,
  generateUserDeviceKeys,
  toFingerprint,
} from "@tearleads/crypto";
import { createTestExecSql } from "@tearleads/test-utils";
import { loadUserDeviceEnrollment } from "../../data/trustedUserIdentity";
import { recoverUserDeviceWithSeedPhrase } from "./deviceRecovery";
import {
  authenticatedAs,
  createChainServer,
  createDeviceBackedIdentity,
  createRecoveryAccount,
  emptyIdentitySnapshot,
  recoveryDependencies,
  seedLocalEnrollment,
  seedPhraseFromByte,
} from "./deviceRecovery.testFixtures";

describe("recoverUserDeviceWithSeedPhrase", () => {
  test("returns invalid_seed_phrase for invalid input", async () => {
    const { close, execSql } = await createTestExecSql("recovery-invalid-test");
    try {
      const outcome = await recoverUserDeviceWithSeedPhrase(
        recoveryDependencies(execSql),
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
      const outcome = await recoverUserDeviceWithSeedPhrase(
        recoveryDependencies(execSql, {
          identity: {
            snapshot: {
              ...emptyIdentitySnapshot(),
              signingFingerprint: "8".repeat(64),
            },
          },
        }),
        seedPhraseFromByte(0x41),
      );
      expect(outcome).toMatchObject({ status: "unavailable" });
    } finally {
      close();
    }
  });

  test("replaces a removed enrollment via allowRecoveryReplacement and revokes deviceAuth on commit error", async () => {
    const { close, execSql } = await createTestExecSql("recovery-replace");
    try {
      const account = await createRecoveryAccount(
        0x42,
        "22222222-2222-4222-8222-222222222222",
      );
      const { userId } = account;
      const rootFingerprint = await toFingerprint(
        account.identity.rootSigningPublicKey,
      );
      const oldDevice = generateUserDeviceKeys();
      const epochSecret = createUserKeyEpochSecret();
      const genesis = await account.author({
        addDevices: [oldDevice],
        keyEpochSecrets: [epochSecret],
        progress: null,
        signedAt: "2026-12-04T06:00:00.000Z",
      });
      // Enroll then mark the old device as removed in SQLite.
      await seedLocalEnrollment(execSql, account, {
        device: oldDevice,
        epochSecret,
        progress: genesis.progress,
        removed: true,
      });
      const removed = await account.author({
        keyEpochSecrets: [epochSecret, createUserKeyEpochSecret()],
        progress: genesis.progress,
        removeDeviceIds: [oldDevice.deviceId],
        signedAt: "2026-12-04T06:05:00.000Z",
      });
      const server = createChainServer(account, removed, [
        genesis.bundle.link,
        removed.bundle.link,
      ]);
      const identity = createDeviceBackedIdentity();
      let authCalls = 0;
      let failSessionCommitOnce = true;
      const recoveryDeps = recoveryDependencies(execSql, {
        api: {
          ...server.api,
          authenticate: async () => {
            authCalls += 1;
            return authenticatedAs(
              userId,
              authCalls === 1 ? "root-temp-token" : "device-new-token",
            );
          },
        } as unknown as ApiClient,
        commitAuthenticatedSession: async () => {
          if (failSessionCommitOnce) {
            failSessionCommitOnce = false;
            throw new Error("session commit refused");
          }
        },
        identity,
      });
      await expect(
        recoverUserDeviceWithSeedPhrase(recoveryDeps, account.seedPhrase),
      ).rejects.toThrow("session commit refused");

      // Both the temporary root token AND the uncommitted device token were revoked,
      // identity was restored to null, and the new enrollment replaced the removed row.
      expect(server.state.revocations).toContain("root-temp-token");
      expect(server.state.revocations).toContain("device-new-token");
      expect(identity.snapshot.signingFingerprint).toBeNull();
      const stored = await loadUserDeviceEnrollment(execSql, {
        identityTrustDomain: account.trustDomain,
        userId,
      });
      expect(stored?.status).toBe("enrolled");
      expect(stored?.deviceId).not.toBe(oldDevice.deviceId);
      expect(server.state.commits).toBe(1);
      expect(rootFingerprint).toHaveLength(64);

      // Retrying recovery after a failure between enrollment and session commit
      // adopts the active enrolled device without committing a duplicate device.
      const retried = await recoverUserDeviceWithSeedPhrase(
        recoveryDeps,
        account.seedPhrase,
      );
      expect(retried).toMatchObject({
        deviceId: stored?.deviceId,
        status: "recovered",
        userId,
      });
      expect(server.state.commits).toBe(1);
    } finally {
      close();
    }
  });

  test("refuses recovery with removeOtherDevices=false BEFORE committing when an off-chain active local enrollment exists", async () => {
    const { close, execSql } = await createTestExecSql("recovery-no-orphan");
    try {
      const account = await createRecoveryAccount(
        0x58,
        "55555555-5555-4555-8555-555555555555",
      );
      const chainDevice = generateUserDeviceKeys();
      const localUnchainedDevice = generateUserDeviceKeys();
      const epochSecret = createUserKeyEpochSecret();
      const genesis = await account.author({
        addDevices: [chainDevice],
        keyEpochSecrets: [epochSecret],
        progress: null,
        signedAt: "2026-12-04T06:00:00.000Z",
      });
      await seedLocalEnrollment(execSql, account, {
        device: localUnchainedDevice,
        epochSecret,
        progress: genesis.progress,
      });
      const server = createChainServer(
        account,
        genesis,
        [genesis.bundle.link],
        { refuseCommit: "should not commit" },
      );

      const outcome = await recoverUserDeviceWithSeedPhrase(
        recoveryDependencies(execSql, {
          api: {
            ...server.api,
            authenticate: async () =>
              authenticatedAs(account.userId, "root-temp-token"),
          } as unknown as ApiClient,
        }),
        account.seedPhrase,
        { removeOtherDevices: false },
      );
      expect(outcome.status).toBe("unavailable");
      expect(server.state.commits).toBe(0);
    } finally {
      close();
    }
  });
});
