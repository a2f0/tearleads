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
import { routeApp } from "../../src/routeApp";
import { fetchUserDeviceChain } from "./api";

type TestActor = ReturnType<typeof createTestUser>;

/**
 * Commits a root-signed device add or removal onto `user`'s device chain and
 * returns the new head `stateHash` (and new `userKeyEpochSecret` on removal).
 */
export async function commitDeviceChange(
  user: TestActor,
  change: {
    readonly add?: ReturnType<typeof generateUserDeviceKeys>;
    readonly removeDeviceId?: string;
    readonly signedAt: string;
  },
): Promise<{
  readonly stateHash: string;
  readonly version: number;
}> {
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
  const authored = await authorUserDeviceState({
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
  const res = await routeApp.fetch(
    new Request("http://localhost/auth/device-state", {
      method: "PUT",
      headers: {
        authorization: `Bearer ${user.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(authored.bundle),
    }),
  );
  expect(res.status).toBe(200);
  const stateHash = authored.progress.stateHashes.at(-1);
  invariant(stateHash, "expected stateHash");
  return { stateHash, version: authored.progress.head.version };
}
