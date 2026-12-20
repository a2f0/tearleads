import { expect } from "bun:test";
import {
  authorUserDeviceState,
  createUserKeyEpochSecret,
  type generateUserDeviceKeys,
  type UserDeviceStateLink,
  verifyUserDeviceChain,
} from "@tearleads/crypto";
import type { createTestUser } from "@tearleads/test-utils";
import invariant from "invariant";
import { commitUserDeviceState, fetchUserDeviceChain } from "./api";

type TestActor = ReturnType<typeof createTestUser>;

interface DeviceChange {
  readonly add?: ReturnType<typeof generateUserDeviceKeys>;
  readonly removeDeviceId?: string;
  readonly signedAt: string;
}

/**
 * A root-signed device add or removal that extends `user`'s stored chain. A
 * removal opens a new key epoch.
 */
export async function authorDeviceChange(
  user: TestActor,
  change: DeviceChange,
) {
  const chainRes = await fetchUserDeviceChain(user.userId, user.token);
  expect(chainRes.status).toBe(200);
  const served = (await chainRes.json()) as { links: UserDeviceStateLink[] };
  const identity = {
    userId: user.userId,
    rootSigningPublicKey: user.signing.signingPublicKey,
    rootRecoveryPublicKey: user.kem.publicKey,
  };
  const verified = await verifyUserDeviceChain({
    identity,
    links: served.links,
  });
  invariant(verified.ok, "expected valid device chain");
  return authorUserDeviceState({
    identity,
    progress: verified.value,
    addDevices: change.add
      ? [
          {
            deviceId: change.add.deviceId,
            signingPublicKey: change.add.signingKeyPair.signingPublicKey,
            encapsulationPublicKey: change.add.encapsulationKeyPair.publicKey,
            label: "Secondary",
            descriptor: null,
          },
        ]
      : [],
    removeDeviceIds: change.removeDeviceId ? [change.removeDeviceId] : [],
    keyEpochSecrets: change.removeDeviceId
      ? [user.userKeyEpochSecret, createUserKeyEpochSecret()]
      : [user.userKeyEpochSecret],
    signer: { kind: "root", signingPrivateKey: user.signing.signingPrivateKey },
    signedAt: change.signedAt,
  });
}

/** Commits a device change and returns the new head. */
export async function commitDeviceChange(
  user: TestActor,
  change: DeviceChange,
): Promise<{
  readonly stateHash: string;
  readonly version: number;
}> {
  const authored = await authorDeviceChange(user, change);
  const res = await commitUserDeviceState(authored.bundle, user.token);
  expect(res.status).toBe(200);
  const stateHash = authored.progress.stateHashes.at(-1);
  invariant(stateHash, "expected stateHash");
  return { stateHash, version: authored.progress.head.version };
}
