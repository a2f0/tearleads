import { expect, test } from "bun:test";
import type { EngineClient, EngineClientCommand } from "@tearleads/client-sdk";
import { runEngineRefreshRootLane } from "@tearleads/client-sdk/engine-workflows";
import type { EngineWasmSyncStatus } from "@tearleads/core/engine-wasm";
import { makeBaseSyncStatus } from "../../../test/helpers/engineIntegrationHarness";

/** An engine that has confirmed the listing of the roots five times. */
function fakeEngine(
  onRefresh: (engine: FakeEngine) => void,
  onRead: (engine: FakeEngine) => Promise<void> | void = () => undefined,
) {
  const listeners = new Set<(status: EngineWasmSyncStatus) => void>();
  let current = listed(5, false);
  const engine = {
    client: {
      dispatch: async ({ method }: EngineClientCommand) => {
        if (method === "syncRefreshRootLane") {
          onRefresh(engine);
        } else {
          expect(method).toBe("syncStatus");
          await onRead(engine);
        }
        return { kind: "syncStatus", status: current };
      },
      onSyncStatus: (listener: (status: EngineWasmSyncStatus) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    } as unknown as EngineClient,
    listeners,
    say: (generation: number, isRefreshing: boolean) => {
      current = listed(generation, isRefreshing);
      for (const listener of listeners) listener(current);
    },
  };
  return engine;
}
type FakeEngine = {
  readonly say: (generation: number, isRefreshing: boolean) => void;
};

const listed = (generation: number, isRefreshing: boolean) =>
  makeBaseSyncStatus({
    rootListingConfirmed: true,
    rootListingConfirmedGeneration: generation,
    rootRefreshInProgress: isRefreshing,
  });

for (const [name, says, isConfirmed] of [
  ["confirms the listing", [[6, false]], true],
  ["fails", [[5, false]], false],
  [
    "is asked for again before it ends",
    [
      [5, true],
      [6, false],
    ],
    true,
  ],
  ["confirms the listing and starts anew", [[6, true]], true],
] as const) {
  for (const when of ["before the answer arrives", "later"]) {
    test(`a refresh that ${name} ${when}`, async () => {
      const engine = fakeEngine(({ say }) => {
        // An earlier refresh that ends now says nothing about this one.
        say(5, true);
        say(5, false);
        say(5, true);
        const goOn = () => {
          for (const [generation, isRefreshing] of says) {
            say(generation, isRefreshing);
          }
        };
        if (when === "later") setTimeout(goOn, 5);
        else queueMicrotask(goOn);
      });
      const refreshed = runEngineRefreshRootLane(engine.client, {
        timeoutMs: 2_000,
      });
      expect(await refreshed).toBe(isConfirmed);
      expect(engine.listeners.size).toBe(0);
    });
  }
}

// The later one may have listed less than was asked for here.
test("a refresh that fails is not confirmed by the next one", async () => {
  const engine = fakeEngine(({ say }) => {
    say(5, true);
    setTimeout(() => {
      say(5, false);
      say(5, true);
    }, 5);
    setTimeout(() => say(6, false), 10);
  });
  const refreshed = runEngineRefreshRootLane(engine.client, {
    timeoutMs: 2_000,
  });
  expect(await refreshed).toBe(false);
  expect(engine.listeners.size).toBe(0);
});

test("a refresh that does not begin, or is given up, confirms nothing", async () => {
  const idle = fakeEngine(() => undefined);
  expect(await runEngineRefreshRootLane(idle.client)).toBe(false);

  const endless = fakeEngine(({ say }) => say(5, true));
  const { client, listeners } = endless;
  expect(await runEngineRefreshRootLane(client, { timeoutMs: 5 })).toBe(false);
  const signal = AbortSignal.timeout(5);
  expect(await runEngineRefreshRootLane(client, { signal })).toBe(false);
  expect(listeners.size).toBe(0);
});

test("a caller who gives up before the refresh begins starts none", async () => {
  const caller = new AbortController();
  let hasBegun = false;
  const { client } = fakeEngine(
    () => {
      hasBegun = true;
    },
    () => caller.abort(),
  );
  const { signal } = caller;
  expect(await runEngineRefreshRootLane(client, { signal })).toBe(false);
  expect(hasBegun).toBe(false);
});

test("a status that never arrives holds nobody up", async () => {
  let hasBegun = false;
  const { client, listeners } = fakeEngine(
    ({ say }) => {
      hasBegun = true;
      say(5, true);
    },
    () => (hasBegun ? new Promise<void>(() => undefined) : undefined),
  );
  expect(await runEngineRefreshRootLane(client, { timeoutMs: 5 })).toBe(false);
  expect(listeners.size).toBe(0);
});

test("an engine that fails confirms nothing", async () => {
  const client = {
    dispatch: async () => {
      throw new Error("The engine is closed.");
    },
  } as unknown as EngineClient;
  expect(await runEngineRefreshRootLane(client)).toBe(false);
});
