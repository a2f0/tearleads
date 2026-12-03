import { generateUserDeviceKeys } from "@tearleads/crypto";
import { UserDeviceChainFixture } from "@tearleads/crypto/user-device-state-test-fixtures";
import { createTestUser } from "@tearleads/test-utils";
import { registerUser } from "../../src/services/auth/registration";
import {
  commitUserDeviceState,
  type UserDeviceSessionStore,
} from "../../src/services/auth/userDeviceState";
import {
  createRegistrationRequest,
  createServiceTestRuntime,
} from "./serviceRuntime";

/** A registered user whose chain holds two devices. */
export async function enrolledUser() {
  const runtime = createServiceTestRuntime();
  const user = createTestUser();
  const { userId } = await registerUser(
    runtime,
    await createRegistrationRequest(user),
  );
  const chain = new UserDeviceChainFixture({
    identity: {
      userId,
      rootSigningPublicKey: user.signing.signingPublicKey,
      rootRecoveryPublicKey: user.kem.publicKey,
    },
    rootRecoveryKeyPair: user.kem,
    rootSigningKeyPair: user.signing,
  });
  const laptop = generateUserDeviceKeys();
  const phone = generateUserDeviceKeys();
  const caller = { sessionToken: "caller-token", userId };
  const noSessions: UserDeviceSessionStore = {
    destroyUserSession: async () => true,
    listUserSessions: async () => [],
  };
  const genesis = await chain.apply({ add: [laptop, phone] });
  await commitUserDeviceState(runtime, noSessions, caller, genesis.bundle);
  /** Applies a change to the chain and commits it to the API. */
  const advance = async (change: Parameters<typeof chain.apply>[0]) => {
    const next = await chain.apply(change);
    await commitUserDeviceState(runtime, noSessions, caller, next.bundle);
  };
  return { advance, caller, chain, laptop, phone, runtime, user, userId };
}
