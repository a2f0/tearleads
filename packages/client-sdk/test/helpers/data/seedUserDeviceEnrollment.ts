import {
  type EncapsulationKeyPair,
  type SigningKeyPair,
  userDeviceStateCheckpoint,
} from "@tearleads/crypto";
import type { ExecSql } from "../../../src/data/sqlite/sqlSchema";
import { saveUserDeviceEnrollment } from "../../../src/data/trustedUserIdentity";
import {
  createTestUserDeviceState,
  type TestUserDeviceStateFixture,
} from "./userEncryptionKeyFixtures";

export async function seedTestUserDeviceEnrollment(
  execSql: ExecSql,
  input: {
    readonly encapsulationKeyPair: EncapsulationKeyPair;
    readonly identityTrustDomain?: string | undefined;
    readonly signingKeyPair: SigningKeyPair;
    readonly userId: string;
  },
): Promise<TestUserDeviceStateFixture> {
  const deviceState = await createTestUserDeviceState({
    encapsulationKeyPair: input.encapsulationKeyPair,
    signingKeyPair: input.signingKeyPair,
    userId: input.userId,
  });
  await saveUserDeviceEnrollment(
    execSql,
    {
      identityTrustDomain:
        input.identityTrustDomain ?? "https://api.example.test",
      userId: input.userId,
    },
    {
      checkpoint: userDeviceStateCheckpoint(deviceState.progress),
      deviceId: deviceState.device.deviceId,
      encapsulationKeyPair: deviceState.device.encapsulationKeyPair,
      keyEpochSecrets: [deviceState.epoch1Secret],
      signingKeyPair: deviceState.device.signingKeyPair,
      status: "enrolled",
    },
    () => undefined,
  );
  return deviceState;
}
