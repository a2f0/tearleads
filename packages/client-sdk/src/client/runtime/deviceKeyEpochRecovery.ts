import type { ApiClient } from "@tearleads/api-client";
import {
  assertUserDeviceChainExtendsCheckpoint,
  recoverUserKeyEpochSecrets,
  type UserDeviceChainProgress,
  userDeviceStateCheckpoint,
  verifyUserDeviceHeadArtifacts,
} from "@tearleads/crypto";
import { deriveUserEncryptionSecretKeys } from "../../data/shared/unwrapSecretKeys";
import { isSameReadyDatabase } from "../../data/sqlite/availability/databaseUnavailable";
import {
  loadUserDeviceEnrollment,
  saveUserDeviceEnrollment,
} from "../../data/trustedUserIdentity";
import type { Identity } from "../identity";
import type {
  DeviceEncryptionKeyScope,
  InstallDeviceKeyHolder,
} from "../session/installDevice";
import type { Database } from "./database";
import { sameHydrationScope } from "./deviceKeySelfRefresh";

export async function recoverAdvancedEpochKeys(input: {
  readonly api: Pick<ApiClient, "getUserDeviceKeysResult">;
  readonly currentScope: () => DeviceEncryptionKeyScope;
  readonly database: Database;
  readonly deviceKeys: InstallDeviceKeyHolder;
  readonly getIdentity: () => {
    readonly encapsulationKeyPair?:
      | Identity["encapsulationKeyPair"]
      | undefined;
    readonly rootIdentity?: Identity["rootIdentity"] | undefined;
    readonly signingKeyPair?: Identity["signingKeyPair"] | undefined;
  };
  readonly identityTrustDomain: string;
  readonly isDisposed?: (() => boolean) | undefined;
  readonly onEnrolledKeysReady?:
    | ((scope: DeviceEncryptionKeyScope, keyEpochCount: number) => void)
    | undefined;
  readonly progress: UserDeviceChainProgress;
  readonly scope: DeviceEncryptionKeyScope;
}): Promise<void> {
  const execSql = input.database.execSql;
  if (
    input.isDisposed?.() ||
    input.database.status !== "ready" ||
    !execSql ||
    !input.scope.userId
  ) {
    return;
  }
  const identity = input.getIdentity();
  const hasRootIdentity =
    Boolean(identity.rootIdentity) ||
    Boolean(identity.signingKeyPair && identity.encapsulationKeyPair);
  if (!hasRootIdentity) return;
  const userId = input.scope.userId;
  const enrollment = await loadUserDeviceEnrollment(execSql, {
    identityTrustDomain: input.identityTrustDomain,
    userId,
  });
  if (input.isDisposed?.() || enrollment?.status !== "enrolled") return;
  assertUserDeviceChainExtendsCheckpoint(input.progress, enrollment.checkpoint);
  const scopeCurrent = () =>
    !input.isDisposed?.() &&
    isSameReadyDatabase(input.database, execSql) &&
    sameHydrationScope(input.currentScope(), input.scope);
  const assertScopeCurrent = () => {
    if (!scopeCurrent()) {
      throw new Error("Device key refresh superseded by scope change");
    }
  };
  const activeDevice = input.progress.devices.find(
    (device) =>
      device.deviceId === enrollment.deviceId && device.removedVersion === null,
  );
  if (!activeDevice) {
    await saveUserDeviceEnrollment(
      execSql,
      { identityTrustDomain: input.identityTrustDomain, userId },
      {
        status: "removed",
        deviceId: enrollment.deviceId,
      },
      assertScopeCurrent,
    );
    if (scopeCurrent()) {
      input.deviceKeys.adoptUserEncryptionKeys([], input.scope);
    }
    return;
  }
  const keysResult = await input.api.getUserDeviceKeysResult({
    reportErrors: false,
  });
  if (
    input.isDisposed?.() ||
    !keysResult.ok ||
    keysResult.data.head.version < input.progress.head.version
  ) {
    return;
  }
  if (keysResult.data.head.stateHash !== input.progress.stateHashes.at(-1)) {
    return;
  }
  const verified = await verifyUserDeviceHeadArtifacts({
    progress: input.progress,
    keyEnvelopes: keysResult.data.keyEnvelopes,
    sealedUserKeyring: keysResult.data.sealedUserKeyring,
  });
  if (!verified.ok) throw verified.error;
  const keyEpochSecrets = await recoverUserKeyEpochSecrets({
    verified: verified.value,
    deviceId: enrollment.deviceId,
    secretKey: enrollment.encapsulationKeyPair.secretKey,
  });
  await saveUserDeviceEnrollment(
    execSql,
    { identityTrustDomain: input.identityTrustDomain, userId },
    {
      ...enrollment,
      status: "enrolled",
      keyEpochSecrets,
      checkpoint: userDeviceStateCheckpoint(input.progress),
    },
    assertScopeCurrent,
  );
  if (scopeCurrent()) {
    input.deviceKeys.adoptUserEncryptionKeys(
      deriveUserEncryptionSecretKeys(keyEpochSecrets),
      input.scope,
    );
    input.onEnrolledKeysReady?.(input.scope, keyEpochSecrets.length);
  }
}
