import {
  type EncapsulationKeyPair,
  KeyingVerificationError,
  resolveUserDeviceSigner,
  type SigningKeyPair,
  userDeviceStateCheckpoint,
} from "@tearleads/crypto";
import type { ExecSql } from "../../../src/data/sqlite/sqlSchema";
import {
  type DeviceSignerResolver,
  saveUserDeviceEnrollment,
} from "../../../src/data/trustedUserIdentity";
import {
  createTestUserDeviceState,
  type TestUserDeviceStateFixture,
} from "./userEncryptionKeyFixtures";

const seededDeviceStatesByExecSql = new WeakMap<
  ExecSql,
  Map<string, TestUserDeviceStateFixture>
>();

export function seededUserDeviceChainResult(
  execSql: ExecSql,
  userId: string,
  afterVersion = 0,
) {
  const fixture = seededDeviceStatesByExecSql.get(execSql)?.get(userId);
  if (!fixture?.authored) {
    return {
      ok: true as const,
      data: { head: null, links: [] },
    };
  }
  return {
    ok: true as const,
    data: {
      head: {
        stateHash: fixture.stateHash,
        userId,
        version: fixture.progress.head.version,
      },
      links: afterVersion === 0 ? [fixture.authored.bundle.link] : [],
    },
  };
}

export function testDeviceSignerForSeededExecSql(
  execSql: ExecSql,
): DeviceSignerResolver {
  return async (identity, citation) => {
    const fixture = seededDeviceStatesByExecSql
      .get(execSql)
      ?.get(identity.userId);
    if (!fixture) {
      throw new KeyingVerificationError(
        "missing_dependency",
        `${identity.userId} has no device chain for the cited signer`,
      );
    }
    const signer = resolveUserDeviceSigner({
      ...citation,
      progress: fixture.progress,
    });
    if (!signer.ok) throw signer.error;
    return signer.value.signingPublicKey;
  };
}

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
  let byUser = seededDeviceStatesByExecSql.get(execSql);
  if (!byUser) {
    byUser = new Map();
    seededDeviceStatesByExecSql.set(execSql, byUser);
  }
  byUser.set(input.userId, deviceState);
  return deviceState;
}
