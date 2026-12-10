import { expect, test } from "bun:test";
import {
  generateKemSeedAndKeyPair,
  generateSigningSeedAndKeyPair,
} from "@tearleads/crypto";
import { setGeneratedIdentity } from "../../../test/helpers/data/clientTestSupport";
import { createApi, createSessionHarness } from "./session.testFixtures";
import type { DeviceEnroller } from "./sessionTypes";

const signedIn = {
  authenticated: true,
  isRoot: false,
  organizationId: "org-1",
  rootContainerId: "server-root",
  token: "token",
  userDeviceHead: {
    stateHash: "a".repeat(64),
    userId: "user-1",
    version: 3,
  },
  userId: "user-1",
  wsTicket: "ws-ticket",
} as const;

async function harness() {
  const calls: Parameters<DeviceEnroller>[0][] = [];
  const created = createSessionHarness({
    api: createApi({ authenticate: async () => signedIn }),
    enrollDevice: async (input) => {
      calls.push(input);
    },
  });
  await setGeneratedIdentity(created.identity);
  return { ...created, calls };
}

test("a sign-in enrolls the device with the root keys it signed in with", async () => {
  const { calls, identity, session } = await harness();
  await expect(session.login()).resolves.toBe(true);

  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({
    userId: "user-1",
    rootSigningKeyPair: identity.signingKeyPair,
    rootRecoveryKeyPair: identity.encapsulationKeyPair,
    // The head the sign-in's response reported reaches enrollment.
    signInHead: signedIn.userDeviceHead,
  });
  // The check holds for the session the sign-in produced.
  expect(calls[0]?.isCurrent()).toBe(true);
});

test("the enrollment's sign-in ends with the session or the identity", async () => {
  const first = await harness();
  await first.session.login();
  await first.session.logout();
  expect(first.calls[0]?.isCurrent()).toBe(false);

  const second = await harness();
  await second.session.login();
  await second.identity.setKeyPairs({
    encapsulationKeyPair: generateKemSeedAndKeyPair(),
    signingKeyPair: generateSigningSeedAndKeyPair(),
  });
  expect(second.calls[0]?.isCurrent()).toBe(false);
});

test("a renewal does not enroll again", async () => {
  const { calls, session } = await harness();
  await session.login();
  await expect(session.renewExpired()).resolves.toBe(true);
  expect(calls).toHaveLength(1);
});

test("a sign-in a listener already ended does not enroll", async () => {
  const { calls, session } = await harness();
  // A listener signs out as soon as the sign-in is published.
  const unsubscribe = session.subscribe(() => {
    if (session.isAuthenticated) void session.logout();
  });
  await session.login();
  unsubscribe();

  expect(session.isAuthenticated).toBe(false);
  expect(calls).toHaveLength(0);
});
