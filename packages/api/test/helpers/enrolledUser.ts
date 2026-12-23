import {
  generateUserDeviceKeys,
  verifyUserDeviceStateBundle,
} from "@tearleads/crypto";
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
  const registrationRequest = await createRegistrationRequest(user);
  const { userId } = await registerUser(runtime, registrationRequest);
  const chain = new UserDeviceChainFixture({
    identity: {
      userId,
      rootSigningPublicKey: user.signing.signingPublicKey,
      rootRecoveryPublicKey: user.kem.publicKey,
    },
    rootRecoveryKeyPair: user.kem,
    rootSigningKeyPair: user.signing,
  });
  const verifiedGenesis = await verifyUserDeviceStateBundle({
    identity: chain.identity,
    progress: null,
    bundle: registrationRequest.initialUserDeviceState,
  });
  if (!verifiedGenesis.ok) throw verifiedGenesis.error;
  chain.progress = verifiedGenesis.value.progress;
  chain.bundles.push(registrationRequest.initialUserDeviceState);
  chain.secrets[0] = user.userKeyEpochSecret;
  const laptop = user.device;
  const phone = generateUserDeviceKeys();
  const caller = {
    sessionDeviceId: null,
    sessionToken: "caller-token",
    userId,
  };
  const noSessions: UserDeviceSessionStore = {
    destroyUserSession: async () => true,
    listUserSessions: async () => [],
    tieSessionToDevice: async () => true,
  };
  const addedPhone = await chain.apply({ add: [phone] });
  await commitUserDeviceState(runtime, noSessions, caller, addedPhone.bundle);
  /** Applies a change to the chain and commits it to the API. */
  const advance = async (change: Parameters<typeof chain.apply>[0]) => {
    const next = await chain.apply(change);
    await commitUserDeviceState(runtime, noSessions, caller, next.bundle);
  };
  return { advance, caller, chain, laptop, phone, runtime, user, userId };
}
