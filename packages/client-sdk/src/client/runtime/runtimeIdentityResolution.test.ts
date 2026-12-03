import { expect, test } from "bun:test";
import { createProjectionUserKeyResolver } from "../../data/keyingProjectionVerification/userKeyResolver";
import type {
  DeviceSignerResolver,
  TrustedUserIdentityResolver,
} from "../../data/trustedUserIdentity";
import { createTestTrustedUserIdentity } from "../../data/trustedUserIdentity/testFixtures";
import { bindSessionIdentityResolver } from "./runtimeIdentityResolution";

const identity = createTestTrustedUserIdentity({
  signingKeyFingerprint: "a".repeat(64),
  signingPublicKey: new Uint8Array([1]),
  userId: "user-1",
});
const citation = {
  deviceId: "11111111-1111-4111-8111-111111111111",
  signingKeyFingerprint: "b".repeat(64),
  stateHash: "c".repeat(64),
};
const deviceKey = new Uint8Array([7]);

function resolverWith(
  deviceSigner?: DeviceSignerResolver,
): TrustedUserIdentityResolver {
  const resolve = async () => identity;
  return deviceSigner ? Object.assign(resolve, { deviceSigner }) : resolve;
}

test("a session-bound resolver reads device chains only for its own sign-in", async () => {
  let ended = false;
  const signIn = {
    epoch: 1,
    guard: () => () => {
      if (ended) throw new Error("the sign-in ended");
    },
  };
  const bound = bindSessionIdentityResolver(
    resolverWith(async () => deviceKey),
    signIn,
  )();
  await expect(bound.deviceSigner?.(identity, citation)).resolves.toBe(
    deviceKey,
  );
  ended = true;
  await expect(bound.deviceSigner?.(identity, citation)).rejects.toThrow(
    "the sign-in ended",
  );
});

test("a sign-in that ends while a chain is read gets no key", async () => {
  let ended = false;
  const signIn = {
    epoch: 1,
    guard: () => () => {
      if (ended) throw new Error("the sign-in ended");
    },
  };
  const bound = bindSessionIdentityResolver(
    resolverWith(async () => {
      ended = true;
      return deviceKey;
    }),
    signIn,
  )();
  await expect(bound.deviceSigner?.(identity, citation)).rejects.toThrow(
    "the sign-in ended",
  );
});

test("a resolver that reads no device chains offers no device signer", () => {
  const signIn = { epoch: 1, guard: () => () => undefined };
  expect(
    bindSessionIdentityResolver(resolverWith(), signIn)().deviceSigner,
  ).toBeUndefined();
  expect(
    createProjectionUserKeyResolver({
      resolveTrustedUserIdentity: resolverWith(),
    }).deviceSigner,
  ).toBeUndefined();
});

test("a projection key resolver carries the device signer through", async () => {
  const asked: unknown[] = [];
  const resolve = createProjectionUserKeyResolver({
    resolveTrustedUserIdentity: resolverWith(async (...input) => {
      asked.push(input);
      return deviceKey;
    }),
  });
  await expect(resolve.deviceSigner?.(identity, citation)).resolves.toBe(
    deviceKey,
  );
  expect(asked).toEqual([[identity, citation]]);
});
