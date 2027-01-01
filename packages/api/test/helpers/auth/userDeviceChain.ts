import { expect } from "bun:test";
import {
  authorUserDeviceState,
  createUserKeyEpochSecret,
  type generateUserDeviceKeys,
} from "@tearleads/crypto";
import { UserDeviceChainFixture } from "@tearleads/crypto/user-device-state-test-fixtures";
import type { createTestUser } from "@tearleads/test-utils";
import invariant from "invariant";
import { commitUserDeviceState } from "../api";
import { rootSignIn } from "../signIn";
import { deviceChainIdentity, servedDeviceChain } from "./servedDeviceChain";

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
  return authorUserDeviceState({
    ...(await servedDeviceChain(user)),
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

/**
 * Commits a device change and returns the new head. An addition has a session of
 * its own, which belongs to the new device. A removal has the user's, which
 * would end with it otherwise, since it names no device.
 */
export async function commitDeviceChange(
  user: TestActor,
  change: DeviceChange,
): Promise<{
  readonly stateHash: string;
  readonly version: number;
}> {
  const authored = await authorDeviceChange(user, change);
  const res = await commitUserDeviceState(
    authored.bundle,
    change.add ? await rootSignIn(user) : user.token,
  );
  expect(res.status).toBe(200);
  const stateHash = authored.progress.stateHashes.at(-1);
  invariant(stateHash, "expected stateHash");
  return { stateHash, version: authored.progress.head.version };
}

/** An empty chain of `user`, authored locally with the user's root keys. */
export function deviceChainOf(user: TestActor): UserDeviceChainFixture {
  return new UserDeviceChainFixture({
    identity: deviceChainIdentity(user),
    rootRecoveryKeyPair: user.kem,
    rootSigningKeyPair: user.signing,
  });
}

/** The chain that `user`'s registration started, ready for its next state. */
export async function registeredDeviceChain(
  user: TestActor,
): Promise<UserDeviceChainFixture> {
  const chain = deviceChainOf(user);
  chain.progress = (await servedDeviceChain(user)).progress;
  chain.secrets[0] = user.userKeyEpochSecret;
  return chain;
}
