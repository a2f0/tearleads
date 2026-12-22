import { afterEach, beforeEach, expect, jest, mock, test } from "bun:test";
import type {
  EngineClient,
  OrganizationDirectoryAndGroups,
} from "@tearleads/client-sdk";
import { hydrateEngineCustomGroupNames } from "@tearleads/client-sdk/engine-workflows";
import { cleanup, renderHook } from "@testing-library/react";
import { useOrgManagerGroupNameRetry } from "./useOrgManagerGroupNameRetry";

const HOUR_MS = 3_600_000;
type Groups = OrganizationDirectoryAndGroups["groups"];

const directory = {
  groups: [
    {
      currentState: { stateHash: "a".repeat(64) },
      groupId: "group-1",
      isBuiltin: false,
      name: "",
      nameUnreadable: false,
    },
  ],
  memberGroupId: "members",
} as unknown as OrganizationDirectoryAndGroups;

beforeEach(() => {
  jest.useFakeTimers({ now: 1_800_000_000_000 });
});

afterEach(() => {
  cleanup();
  jest.useRealTimers();
});

/** Org Manager, shortly after it could not read the name of its one group. */
async function install() {
  let status = "loading";
  let listener: (() => void) | undefined;
  const engineClient = {
    getSnapshot: () => ({ state: {}, status }),
    subscribe: (_slice: string, next: () => void) => {
      listener = next;
      return () => {
        if (listener === next) listener = undefined;
      };
    },
  } as unknown as EngineClient;
  const load = async (): Promise<Groups> => {
    const { groups } = await hydrateEngineCustomGroupNames({
      client: engineClient,
      directory,
      tearleads: {
        identity: { signingFingerprint: null },
        runtime: {
          input: () => ({ auth: { isAuthenticated: false }, crypto: {} }),
        },
        session: { organizationId: null, userId: null },
      } as never,
    });
    return groups;
  };
  const readAgain = mock(() => undefined);
  const groups = await load();
  const view = renderHook(
    (props: { groups: Groups; paused: boolean; scopeKey: string }) =>
      useOrgManagerGroupNameRetry({ ...props, engineClient, readAgain }),
    { initialProps: { groups, paused: false, scopeKey: "scope-1" } },
  );
  return {
    finishSync: () => {
      status = "ready";
      listener?.();
    },
    groups,
    load,
    readAgain,
    show: (props: Partial<Parameters<typeof view.rerender>[0] & object>) =>
      view.rerender({ groups, paused: false, scopeKey: "scope-1", ...props }),
  };
}

test("a sync brings another read of a missed name, once its wait is over", async () => {
  const { finishSync, load, readAgain, show } = await install();
  // What the engine already held says nothing about a sync.
  finishSync();
  jest.advanceTimersByTime(HOUR_MS);
  expect(readAgain).toHaveBeenCalledTimes(0);
  finishSync();
  expect(readAgain).toHaveBeenCalledTimes(1);

  // Missed again: the next read needs a sync of its own, and waits longer.
  show({ groups: await load() });
  jest.advanceTimersByTime(HOUR_MS);
  expect(readAgain).toHaveBeenCalledTimes(1);
  show({ groups: await load() });
  finishSync();
  jest.advanceTimersByTime(9_999);
  expect(readAgain).toHaveBeenCalledTimes(1);
  jest.advanceTimersByTime(HOUR_MS);
  expect(readAgain).toHaveBeenCalledTimes(2);
});

test("a change or the first catch-up is not cut off, and the read follows it", async () => {
  const { finishSync, readAgain, show } = await install();
  finishSync();
  show({ paused: true });
  finishSync();
  jest.advanceTimersByTime(HOUR_MS);
  expect(readAgain).toHaveBeenCalledTimes(0);
  show({ paused: false });
  expect(readAgain).toHaveBeenCalledTimes(1);
});

test("another scope with the same groups still waits for their names", async () => {
  const { finishSync, readAgain, show } = await install();
  finishSync();
  show({ scopeKey: "scope-2" });
  finishSync();
  jest.advanceTimersByTime(10_000);
  expect(readAgain).toHaveBeenCalledTimes(1);
});
