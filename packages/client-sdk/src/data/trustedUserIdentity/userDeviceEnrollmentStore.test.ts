import { describe, expect, test } from "bun:test";
import {
  createUserKeyEpochSecret,
  generateUserDeviceKeys,
} from "@tearleads/crypto";
import { createTestExecSql } from "@tearleads/test-utils";
import {
  loadUserDeviceEnrollment,
  saveUserDeviceEnrollment,
  UserDeviceEnrollmentConflictError,
} from "./userDeviceEnrollmentStore";

describe("userDeviceEnrollmentStore recovery replacement rules", () => {
  test("allowRecoveryReplacement replaces a removed enrollment only with a new deviceId and strictly higher version", async () => {
    const { close, execSql } = await createTestExecSql("enrollment-recovery");
    const scope = {
      identityTrustDomain: "https://api.example.test",
      userId: "user-1",
    };
    const oldDevice = generateUserDeviceKeys();
    const newDevice = generateUserDeviceKeys();
    const secret = createUserKeyEpochSecret();
    try {
      await saveUserDeviceEnrollment(
        execSql,
        scope,
        {
          checkpoint: {
            stateHash: "a".repeat(64),
            userId: "user-1",
            version: 2,
          },
          deviceId: oldDevice.deviceId,
          encapsulationKeyPair: oldDevice.encapsulationKeyPair,
          keyEpochSecrets: [secret],
          signingKeyPair: oldDevice.signingKeyPair,
          status: "enrolled",
        },
        () => undefined,
      );
      await saveUserDeviceEnrollment(
        execSql,
        scope,
        { deviceId: oldDevice.deviceId, status: "removed" },
        () => undefined,
      );

      // Without allowRecoveryReplacement, a removed row cannot be replaced.
      await expect(
        saveUserDeviceEnrollment(
          execSql,
          scope,
          {
            checkpoint: {
              stateHash: "b".repeat(64),
              userId: "user-1",
              version: 3,
            },
            deviceId: newDevice.deviceId,
            encapsulationKeyPair: newDevice.encapsulationKeyPair,
            keyEpochSecrets: [secret],
            signingKeyPair: newDevice.signingKeyPair,
            status: "enrolled",
          },
          () => undefined,
        ),
      ).rejects.toThrow(UserDeviceEnrollmentConflictError);

      // Even with allowRecoveryReplacement, reviving the same removed deviceId is rejected.
      await expect(
        saveUserDeviceEnrollment(
          execSql,
          scope,
          {
            checkpoint: {
              stateHash: "b".repeat(64),
              userId: "user-1",
              version: 3,
            },
            deviceId: oldDevice.deviceId,
            encapsulationKeyPair: oldDevice.encapsulationKeyPair,
            keyEpochSecrets: [secret],
            signingKeyPair: oldDevice.signingKeyPair,
            status: "enrolled",
          },
          () => undefined,
          { allowRecoveryReplacement: true },
        ),
      ).rejects.toThrow(UserDeviceEnrollmentConflictError);

      // A brand-new deviceId at a non-advancing chain version is also rejected
      // because the removed marker preserves the last verified chainVersion.
      await expect(
        saveUserDeviceEnrollment(
          execSql,
          scope,
          {
            checkpoint: {
              stateHash: "e".repeat(64),
              userId: "user-1",
              version: 1,
            },
            deviceId: newDevice.deviceId,
            encapsulationKeyPair: newDevice.encapsulationKeyPair,
            keyEpochSecrets: [secret],
            signingKeyPair: newDevice.signingKeyPair,
            status: "enrolled",
          },
          () => undefined,
          { allowRecoveryReplacement: true },
        ),
      ).rejects.toThrow(UserDeviceEnrollmentConflictError);

      // With a brand-new deviceId and higher chain version, recovery replacement succeeds.
      await saveUserDeviceEnrollment(
        execSql,
        scope,
        {
          checkpoint: {
            stateHash: "c".repeat(64),
            userId: "user-1",
            version: 3,
          },
          deviceId: newDevice.deviceId,
          encapsulationKeyPair: newDevice.encapsulationKeyPair,
          keyEpochSecrets: [secret],
          signingKeyPair: newDevice.signingKeyPair,
          status: "enrolled",
        },
        () => undefined,
        { allowRecoveryReplacement: true },
      );

      const loaded = await loadUserDeviceEnrollment(execSql, scope);
      expect(loaded?.status).toBe("enrolled");
      expect(loaded?.deviceId).toBe(newDevice.deviceId);

      // Even with allowRecoveryReplacement, an active enrolled row is never overwritten directly.
      const thirdDevice = generateUserDeviceKeys();
      await expect(
        saveUserDeviceEnrollment(
          execSql,
          scope,
          {
            checkpoint: {
              stateHash: "d".repeat(64),
              userId: "user-1",
              version: 4,
            },
            deviceId: thirdDevice.deviceId,
            encapsulationKeyPair: thirdDevice.encapsulationKeyPair,
            keyEpochSecrets: [secret],
            signingKeyPair: thirdDevice.signingKeyPair,
            status: "enrolled",
          },
          () => undefined,
          { allowRecoveryReplacement: true },
        ),
      ).rejects.toThrow(UserDeviceEnrollmentConflictError);
    } finally {
      close();
    }
  });
});
