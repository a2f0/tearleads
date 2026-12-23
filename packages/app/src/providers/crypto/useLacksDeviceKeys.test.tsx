import { afterEach, expect, spyOn, test } from "bun:test";
import type { EngineClientCommandResult } from "@tearleads/client-sdk";
import { act, cleanup, renderHook } from "@testing-library/react";
import { createFakeEngineClient } from "../../../test/helpers/fakeEngineClient";
import * as IdentityProvider from "../identity/IdentityProvider";
import * as TearleadsProvider from "../sdk/TearleadsProvider";
import { useLacksDeviceKeys } from "./useLacksDeviceKeys";

afterEach(cleanup);

const WIPED = {
  device: null as "enrolled" | "pending" | null,
  isAuthenticated: false,
  rootKey: true,
  userId: "user" as string | null,
};

/** What the page is told, before the device record was read and after. */
async function answersFor(install: typeof WIPED) {
  const { device, rootKey, ...snapshot } = install;
  const spies = [
    spyOn(TearleadsProvider, "useTearleads").mockReturnValue({
      session: { snapshot, subscribe: () => () => undefined },
    } as unknown as ReturnType<typeof TearleadsProvider.useTearleads>),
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
    const { result } = renderHook(() =>
      useLacksDeviceKeys(client, "https://api.test"),
    );
    const before = result.current;
    await act(async () => undefined);
    return [before, result.current];
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
}

test("an install that knows its account and has no device keys for it says so once it has looked", async () => {
  expect(await answersFor(WIPED)).toEqual([false, true]);
});

for (const [name, change] of [
  ["is signed in", { isAuthenticated: true }],
  ["holds no root key", { rootKey: false }],
  ["does not know an account yet", { userId: null }],
  ["has a device", { device: "enrolled" }],
  ["is still being added", { device: "pending" }],
] as const) {
  test(`an install that ${name} is not offered as a new device`, async () => {
    expect(await answersFor({ ...WIPED, ...change })).toEqual([false, false]);
  });
}
