import { expect, test } from "bun:test";
import { KeyingVerificationError } from "../index";
import {
  createUserDevices,
  UserDeviceChainFixture,
} from "./userDeviceState.testFixtures";
import { createUserKeyEpochSecret } from "./userKeyEpoch";

/*
 * Why a state may not follow a verified chain is `@tearleads/core`'s to say
 * (`keying/device/transition.rs`), and `device/transition.jsonl` holds it to
 * every reason. These are the refusals an author meets.
 */

async function pairedChain() {
  const [laptop, phone] = createUserDevices(2);
  if (!laptop || !phone) throw new Error("missing device");
  const chain = await UserDeviceChainFixture.start(laptop);
  await chain.apply({ add: [phone], signer: laptop });
  return { chain, laptop, phone };
}

async function expectRefusal(
  promise: Promise<unknown>,
  code: string,
  reason: string,
) {
  const error = await promise.then(
    () => null,
    (cause: unknown) => cause,
  );
  expect(error).toBeInstanceOf(KeyingVerificationError);
  expect(error).toHaveProperty("code", code);
  expect(String(error)).toContain(reason);
}

test("a removed device signs nothing further, and neither its id nor its keys return", async () => {
  const { chain, laptop, phone } = await pairedChain();
  await chain.apply({ remove: [phone], signer: laptop });

  await expectRefusal(
    chain.author({ add: createUserDevices(1), signer: phone }),
    "unauthorized",
    "signer_not_active",
  );
  const [fresh] = createUserDevices(1);
  if (!fresh) throw new Error("missing device");
  for (const returning of [
    phone,
    { ...fresh, signingKeyPair: phone.signingKeyPair },
    { ...fresh, encapsulationKeyPair: phone.encapsulationKeyPair },
  ]) {
    await expectRefusal(
      chain.author({ add: [returning], signer: laptop }),
      "duplicate_entry",
      "device_key_reuse",
    );
  }
});

test("removing a device requires a new key epoch", async () => {
  const { chain, laptop, phone } = await pairedChain();

  await expectRefusal(
    chain.author({ remove: [phone], signer: laptop }),
    "key_epoch_reuse",
    "removal_without_key_rotation",
  );
  // The root is held to the same rule.
  await expectRefusal(
    chain.author({ remove: [phone] }),
    "key_epoch_reuse",
    "removal_without_key_rotation",
  );
  const revoked = await chain.apply({ remove: [phone], signer: laptop });
  expect(revoked.progress.head.keyEpoch).toBe(2);
});

test("a later key epoch may not return to an earlier epoch's secret", async () => {
  const { chain, laptop, phone } = await pairedChain();
  // A voluntary rotation needs no removal.
  const rotated = await chain.apply({ rotate: true, signer: laptop });
  expect(rotated.progress.head.keyEpoch).toBe(2);

  // Sealing the keyring refuses the secret before the chain refuses its key.
  const reused = await chain
    .author({ remove: [phone], signer: laptop }, [
      ...chain.secrets,
      chain.secrets[0] ?? createUserKeyEpochSecret(),
    ])
    .catch((error: unknown) => error);
  expect(reused).toBeInstanceOf(KeyingVerificationError);
  expect(reused).toHaveProperty("code", "key_epoch_reuse");
});
