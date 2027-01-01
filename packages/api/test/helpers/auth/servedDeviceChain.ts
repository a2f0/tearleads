import {
  type UserDeviceStateLink,
  verifyUserDeviceChain,
} from "@tearleads/crypto";
import type { TestUser } from "@tearleads/test-utils";
import invariant from "invariant";
import { fetchUserDeviceChain } from "../api";

/** The root keys that `user`'s device chain is verified against. */
export function deviceChainIdentity(user: TestUser) {
  return {
    userId: user.userId,
    rootSigningPublicKey: user.signing.signingPublicKey,
    rootRecoveryPublicKey: user.kem.publicKey,
  };
}

/** `user`'s stored device chain, fetched as the user and verified. */
export async function servedDeviceChain(user: TestUser) {
  const response = await fetchUserDeviceChain(user.userId, user.token);
  invariant(
    response.status === 200,
    `device chain fetch failed: ${response.status}`,
  );
  const served = (await response.json()) as { links: UserDeviceStateLink[] };
  const identity = deviceChainIdentity(user);
  const verified = await verifyUserDeviceChain({
    identity,
    links: served.links,
  });
  if (!verified.ok) throw verified.error;
  return { identity, progress: verified.value };
}
