import { expect } from "bun:test";
import {
  authorUserDeviceState,
  createUserKeyEpochSecret,
  type generateUserDeviceKeys,
  type UserDeviceStateLink,
  verifyUserDeviceChain,
} from "@tearleads/crypto";
import { UserDeviceChainFixture } from "@tearleads/crypto/user-device-state-test-fixtures";
import type { createTestUser } from "@tearleads/test-utils";
import invariant from "invariant";
import { commitUserDeviceState, fetchUserDeviceChain } from "../api";
import { rootSignIn } from "../signIn";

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
    identity: {
      userId: user.userId,
      rootSigningPublicKey: user.signing.signingPublicKey,
      rootRecoveryPublicKey: user.kem.publicKey,
    },
    rootRecoveryKeyPair: user.kem,
    rootSigningKeyPair: user.signing,
  });
}

/** The chain that `user`'s registration started, ready for its next state. */
export async function registeredDeviceChain(
  user: TestActor,
): Promise<UserDeviceChainFixture> {
  const chain = deviceChainOf(user);
  const served = (await (
    await fetchUserDeviceChain(user.userId, user.token)
  ).json()) as { links: UserDeviceStateLink[] };
  const verified = await verifyUserDeviceChain({
    identity: chain.identity,
    links: served.links,
  });
  if (!verified.ok) throw verified.error;
  chain.progress = verified.value;
  chain.secrets[0] = user.userKeyEpochSecret;
  return chain;
}
