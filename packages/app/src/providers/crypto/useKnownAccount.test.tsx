import { afterEach, expect, spyOn, test } from "bun:test";
import type { EngineClientCommandResult } from "@tearleads/client-sdk";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { createFakeEngineClient } from "../../../test/helpers/engine/fakeEngineClient";
import * as IdentityProvider from "../identity/IdentityProvider";
import * as TearleadsProvider from "../sdk/TearleadsProvider";
import { type KnownAccount, useKnownAccount } from "./useKnownAccount";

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

const NOT_ASKED = {
  accountBinding: "unknown",
  lacksDeviceKeys: false,
} as const;
const NOT_READ_YET = { ...NOT_ASKED, accountBinding: "reading" } as const;
const NO_ACCOUNT = { ...NOT_ASKED, accountBinding: "unbound" } as const;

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
      useKnownAccount(client, "https://api.test"),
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
  expect(await answersFor(WIPED)).toEqual([
    NOT_READ_YET,
    { accountBinding: "unbound", lacksDeviceKeys: true },
  ]);
  const byDatabase = { ...WIPED, boundUserId: "user", userId: null };
  expect(await answersFor(byDatabase)).toEqual([
    NOT_READ_YET,
    { accountBinding: "bound", lacksDeviceKeys: true },
  ]);
});

for (const [name, change, before, after] of [
  ["is signed in", { isAuthenticated: true }, NOT_ASKED, NOT_ASKED],
  ["holds no root key", { rootKey: false }, NOT_ASKED, NOT_ASKED],
  ["knows no account", { userId: null }, NOT_READ_YET, NO_ACCOUNT],
  ["has a device", { device: "enrolled" }, NOT_READ_YET, NO_ACCOUNT],
  ["is still being added", { device: "pending" }, NOT_READ_YET, NO_ACCOUNT],
] as const) {
  test(`an install that ${name} is not offered as a new device`, async () => {
    expect(await answersFor({ ...WIPED, ...change })).toEqual([before, after]);
  });
}

for (const [name, change, accountBinding] of [
  ["a device of the account", { device: "enrolled" }, "bound"],
  ["signed in", { isAuthenticated: true }, "unknown"],
  ["without the root key", { rootKey: false }, "unknown"],
] as const) {
  test(`the binding of an install that is ${name} is ${accountBinding}`, async () => {
    const install = { ...WIPED, boundUserId: "user", userId: null, ...change };
    expect((await answersFor(install)).at(-1)).toEqual({
      accountBinding,
      lacksDeviceKeys: false,
    });
  });
}

for (const again of ["after a pause", "when another engine takes over"]) {
  test(`an account that could not be read is read again ${again}`, async () => {
    const spies = mockInstall(
      { ...WIPED, userId: null },
      { signingFingerprint: "root", signingKeyPair: {} },
    );
    let isBroken = true;
    const listeners = new Set<() => void>();
    const restart = () =>
      act(async () => {
        for (const listener of listeners) listener();
      });
    const { client } = createFakeEngineClient({
      dispatch: async ({ method }) => {
        if (isBroken) throw new Error("The database cannot be read.");
        return method === "getBoundUserId"
          ? { kind: "boundUserId", userId: "user" }
          : { enrollment: null, kind: "deviceEnrollment" };
      },
    });
    client.onEngineRestart = (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    };
    try {
      const { result } = renderHook(() =>
        useKnownAccount(client, "https://api.test"),
      );
      await act(async () => undefined);
      expect(result.current).toEqual(NOT_ASKED);
      isBroken = false;
      if (again === "after a pause") {
        await waitFor(() =>
          expect(result.current.accountBinding).toBe("bound"),
        );
        return;
      }
      await restart();
      expect(result.current.accountBinding).toBe("bound");
      // The next engine's failure does not take the answer back.
      isBroken = true;
      await restart();
      expect(result.current.accountBinding).toBe("bound");
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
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
      const answers: KnownAccount[] = [];
      const view = renderHook(() => {
        const answer = useKnownAccount(client, "https://api.test");
        answers.push(answer);
        return answer;
      });
      if (readsFirst) {
        await act(async () => firstRead.resolve());
        await act(async () => undefined);
        expect(view.result.current.accountBinding).toBe("bound");
        expect(view.result.current.lacksDeviceKeys).toBe(true);
      }
      identity.signingFingerprint = "second";
      answers.length = 0;
      view.rerender();
      await act(async () => firstRead.resolve());
      await act(async () => undefined);
      // Not even for one render, in which the autopilot could start a run.
      expect(answers.map(({ accountBinding }) => accountBinding)).not.toContain(
        "bound",
      );
      // The second identity's read failed.
      expect(view.result.current).toEqual(NOT_ASKED);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });
}
