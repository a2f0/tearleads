import { afterEach, expect, spyOn, test } from "bun:test";
import type {
  EngineClientCommandResult,
  SessionSnapshot,
} from "@tearleads/client-sdk";
import { act, cleanup, renderHook } from "@testing-library/react";
import { createFakeEngineClient } from "../../../test/helpers/fakeEngineClient";
import * as IdentityProvider from "../identity/IdentityProvider";
import * as TearleadsProvider from "../sdk/TearleadsProvider";
import { useUnknownDeviceNotice } from "./useUnknownDeviceNotice";

afterEach(cleanup);

const WIPED = {
  device: null as "enrolled" | "pending" | null,
  isAuthenticated: false,
  rootKey: true,
  signInRefusal: null as SessionSnapshot["signInRefusal"],
  userId: "user" as string | null,
};

/** What the session says about its sign-in once the device record was read. */
async function noticeFor(install: typeof WIPED) {
  const { device, rootKey, ...session } = install;
  const snapshot = { ...session };
  const sdk = {
    session: {
      snapshot,
      subscribe: () => () => undefined,
      setContext: (context: Partial<SessionSnapshot>) =>
        Object.assign(snapshot, context),
    },
  };
  const spies = [
    spyOn(TearleadsProvider, "useTearleads").mockReturnValue(
      sdk as unknown as ReturnType<typeof TearleadsProvider.useTearleads>,
    ),
    spyOn(IdentityProvider, "useIdentity").mockReturnValue({
      signingKeyPair: rootKey ? {} : null,
    } as unknown as ReturnType<typeof IdentityProvider.useIdentity>),
  ];
  const { client } = createFakeEngineClient({
    dispatch: async () =>
      ({
        enrollment: device && { status: device },
        kind: "deviceEnrollment",
      }) as unknown as EngineClientCommandResult,
  });
  try {
    await act(async () => {
      renderHook(() => useUnknownDeviceNotice(client, "https://api.test"));
    });
    return snapshot.signInRefusal;
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
}

test("an install that knows its account and has no device keys for it says so before a sign-in", async () => {
  expect(await noticeFor(WIPED)).toBe("device_unknown");
});

for (const [name, change] of [
  ["is signed in", { isAuthenticated: true }],
  ["holds no root key", { rootKey: false }],
  ["does not know an account yet", { userId: null }],
  ["has a device", { device: "enrolled" }],
  ["is still being added", { device: "pending" }],
] as const) {
  test(`an install that ${name} is not offered as a new device`, async () => {
    expect(await noticeFor({ ...WIPED, ...change })).toBeNull();
  });
}

test("that the device was removed goes before that its keys are gone", async () => {
  expect(await noticeFor({ ...WIPED, signInRefusal: "device_removed" })).toBe(
    "device_removed",
  );
});
