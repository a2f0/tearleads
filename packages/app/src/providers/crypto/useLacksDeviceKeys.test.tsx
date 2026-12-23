import { afterEach, expect, spyOn, test } from "bun:test";
import type { EngineClientCommandResult } from "@tearleads/client-sdk";
import { act, cleanup, renderHook } from "@testing-library/react";
import { createFakeEngineClient } from "../../../test/helpers/fakeEngineClient";
import * as IdentityProvider from "../identity/IdentityProvider";
import * as TearleadsProvider from "../sdk/TearleadsProvider";
import { useLacksDeviceKeys } from "./useLacksDeviceKeys";

afterEach(cleanup);

const WIPED = {
  boundUserId: null as string | null,
  device: null as "enrolled" | "pending" | null,
  isAuthenticated: false,
  rootKey: true,
  userId: "user" as string | null,
};

function mockInstall(
  snapshot: Pick<typeof WIPED, "isAuthenticated" | "userId">,
  identity: { signingFingerprint: string; signingKeyPair: object | null },
) {
  return [
    spyOn(TearleadsProvider, "useTearleads").mockReturnValue({
      session: { snapshot, subscribe: () => () => undefined },
    } as unknown as ReturnType<typeof TearleadsProvider.useTearleads>),
    spyOn(IdentityProvider, "useIdentity").mockReturnValue(
      identity as unknown as ReturnType<typeof IdentityProvider.useIdentity>,
    ),
  ];
}

/** What the page is told, before the database was read and after. */
async function answersFor(install: typeof WIPED) {
  const { boundUserId, device, rootKey, ...snapshot } = install;
  const spies = mockInstall(snapshot, {
    signingFingerprint: "root",
    signingKeyPair: rootKey ? {} : null,
  });
  const { client } = createFakeEngineClient({
    dispatch: async ({ method }) =>
      (method === "getBoundUserId"
        ? { kind: "boundUserId", userId: boundUserId }
        : {
            enrollment: device && { status: device },
            kind: "deviceEnrollment",
          }) as unknown as EngineClientCommandResult,
  });
  try {
    const { result } = renderHook(() =>
      useLacksDeviceKeys(client, "https://api.test"),
    );
    const before = result.current;
    // The record is read once the account is known.
    await act(async () => undefined);
    await act(async () => undefined);
    return [before, result.current];
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
}

test("an install that knows its account and has no device keys for it says so once it has looked", async () => {
  expect(await answersFor(WIPED)).toEqual([false, true]);
  const byDatabase = { ...WIPED, boundUserId: "user", userId: null };
  expect(await answersFor(byDatabase)).toEqual([false, true]);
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

for (const readsFirst of [true, false]) {
  test(`an account read for another identity ${readsFirst ? "earlier" : "too late"} does not count`, async () => {
    const identity = { signingFingerprint: "first", signingKeyPair: {} };
    const spies = mockInstall({ ...WIPED, userId: null }, identity);
    const firstRead = Promise.withResolvers<void>();
    const { client } = createFakeEngineClient({
      dispatch: async (command) => {
        if (command.method !== "getBoundUserId")
          return { enrollment: null, kind: "deviceEnrollment" };
        if (command.signingKeyFingerprint !== "first")
          throw new Error("The database cannot be read.");
        await firstRead.promise;
        return { kind: "boundUserId", userId: "user" };
      },
    });
    try {
      const view = renderHook(() =>
        useLacksDeviceKeys(client, "https://api.test"),
      );
      if (readsFirst) {
        await act(async () => firstRead.resolve());
        await act(async () => undefined);
        expect(view.result.current).toBe(true);
      }
      identity.signingFingerprint = "second";
      view.rerender();
      await act(async () => firstRead.resolve());
      await act(async () => undefined);
      expect(view.result.current).toBe(false);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });
}
