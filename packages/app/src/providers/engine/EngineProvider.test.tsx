import { afterEach, expect, test } from "bun:test";
import type { EngineClient } from "@tearleads/client-sdk";
import { act, cleanup, render } from "@testing-library/react";
import {
  createFakeEngineClient,
  type FakeEngineClientHandle,
} from "../../../test/helpers/engine/fakeEngineClient";
import { createHostConfigForTest } from "../../../test/helpers/testHostConfig";
import type { CreateEngineClientOptions } from "../../host/AppHostConfig";
import { AppHostConfigProvider } from "../host/AppHostConfigProvider";
import {
  type EngineHostContextValue,
  EngineProvider,
  useOptionalEngineHost,
} from "./EngineProvider";
import {
  INITIAL_ENGINE_PROVIDER_STATE,
  transitionEngineProviderState,
} from "./engineProviderMachine";

afterEach(cleanup);

function makeFakeClient(): FakeEngineClientHandle {
  return createFakeEngineClient();
}

test("transitionEngineProviderState tags opens and returns superseded clients for teardown", () => {
  const first = makeFakeClient();
  const second = makeFakeClient();

  const opening1 = transitionEngineProviderState(
    INITIAL_ENGINE_PROVIDER_STATE,
    {
      requestId: 1,
      type: "OPEN_STARTED",
    },
  );
  expect(opening1.state).toEqual({ requestId: 1, status: "opening" });
  expect(opening1.closeClients).toEqual([]);

  const opening2 = transitionEngineProviderState(opening1.state, {
    requestId: 2,
    type: "OPEN_STARTED",
  });
  // Stale completion for request 1 is returned in closeClients and does not replace request 2.
  const stale = transitionEngineProviderState(opening2.state, {
    client: first.client,
    requestId: 1,
    type: "OPEN_SUCCEEDED",
  });
  expect(stale.state).toEqual({ requestId: 2, status: "opening" });
  expect(stale.closeClients).toEqual([first.client]);

  const ready = transitionEngineProviderState(stale.state, {
    client: second.client,
    requestId: 2,
    type: "OPEN_SUCCEEDED",
  });
  expect(ready.state).toEqual({
    client: second.client,
    requestId: 2,
    status: "ready",
  });

  const closed = transitionEngineProviderState(ready.state, { type: "CLOSED" });
  expect(closed.state).toEqual(INITIAL_ENGINE_PROVIDER_STATE);
  expect(closed.closeClients).toEqual([second.client]);
});

function renderEngineHost(
  hostConfig: ReturnType<typeof createHostConfigForTest>,
) {
  const captured: { host: EngineHostContextValue | null } = { host: null };
  function Probe() {
    captured.host = useOptionalEngineHost();
    return null;
  }
  const view = render(
    <AppHostConfigProvider value={hostConfig}>
      <EngineProvider>
        <Probe />
      </EngineProvider>
    </AppHostConfigProvider>,
  );
  return { captured, view };
}

test("EngineProvider consumes AppHostConfig.createEngineClient and closes on unmount", async () => {
  const created = makeFakeClient();
  const { captured, view } = renderEngineHost(
    createHostConfigForTest({
      apiBaseUrl: "http://localhost:3001",
      createEngineClient: async () => created.client,
      wsUrl: "ws://localhost:3001/events",
    }),
  );

  expect(captured.host?.available).toBe(true);
  expect(captured.host?.state.status).toBe("idle");

  await act(async () => {
    await captured.host?.open({
      dbName: "app-vault",
      key: "secret",
      persistence: "memory",
      scopeKey: "scope-1",
    });
  });

  expect(captured.host?.state.status).toBe("ready");
  expect(captured.host?.client).toBe(created.client);

  view.unmount();
  expect(created.closed()).toBe(true);
});

test("EngineProvider reports unavailable when hostConfig omits createEngineClient", async () => {
  const { captured } = renderEngineHost(
    createHostConfigForTest({
      apiBaseUrl: "http://localhost:3001",
      wsUrl: "ws://localhost:3001/events",
    }),
  );

  expect(captured.host?.available).toBe(false);
  await expect(
    captured.host?.open({
      dbName: "app-vault",
      key: "secret",
      persistence: "memory",
      scopeKey: "scope-1",
    }),
  ).rejects.toThrow("unavailable");
});

test("EngineProvider wires deleteDatabase, purgeIdentityDatabase (active and unopened), terminateNow, and engineWait", async () => {
  const created = makeFakeClient();
  const unopenedDeletes: Array<{
    readonly dbName: string;
    readonly persistence: string;
    readonly scopeKey: string;
  }> = [];
  let emitWaiting: CreateEngineClientOptions["onEngineWait"];
  let resolveOpen!: (client: EngineClient) => void;
  const { captured, view } = renderEngineHost(
    createHostConfigForTest({
      apiBaseUrl: "http://localhost:3001",
      createEngineClient: (options) => {
        emitWaiting = options.onEngineWait;
        return new Promise<EngineClient>((resolve) => {
          resolveOpen = resolve;
        });
      },
      deleteEngineDatabase: async (options) => {
        unopenedDeletes.push(options);
      },
      localIdentityNamespace: "pane-a",
      storagePersistence: {
        databasePersistence: "opfs-sahpool",
        requestPersistentStorage: false,
      },
      wsUrl: "ws://localhost:3001/events",
    }),
  );

  let openPromise: Promise<EngineClient> | undefined;
  await act(async () => {
    openPromise = captured.host?.open({
      dbName: "/app-identity-fp-active.db",
      key: "k-active",
      persistence: "opfs-sahpool",
      scopeKey: "pane-a:fp-active",
    });
  });

  act(() => {
    emitWaiting?.("busy");
  });
  expect(captured.host?.engineWait).toBe("busy");

  await act(async () => {
    resolveOpen(created.client);
    await openPromise;
  });
  // The client can be there before the engine serves this tab, which the
  // engine reports itself.
  expect(captured.host?.state.status).toBe("ready");
  expect(captured.host?.engineWait).toBe("busy");
  act(() => {
    emitWaiting?.(null);
  });
  expect(captured.host?.engineWait).toBeNull();

  // Purging a different identity delegates to hostConfig.deleteEngineDatabase without closing active engine.
  await act(async () => {
    await captured.host?.purgeIdentityDatabase("fp-other");
  });
  expect(unopenedDeletes).toEqual([
    {
      dbName: "/app-identity-fp-other.db",
      persistence: "opfs-sahpool",
      scopeKey: "pane-a:fp-other",
    },
  ]);
  expect(created.closed()).toBe(false);
  expect(captured.host?.state.status).toBe("ready");

  // Purging the active identity delegates to active client.deleteDatabase().
  await act(async () => {
    await captured.host?.purgeIdentityDatabase("fp-active");
  });
  expect(created.deleted()).toBe(true);
  expect(captured.host?.state.status).toBe("idle");

  // Reopen and verify terminateNow releases synchronously.
  const second = makeFakeClient();
  let reopenPromise: Promise<EngineClient> | undefined;
  await act(async () => {
    reopenPromise = captured.host?.open({
      dbName: "/app-identity-fp-active.db",
      key: "k-active",
      persistence: "opfs-sahpool",
      scopeKey: "pane-a:fp-active",
    });
  });
  await act(async () => {
    resolveOpen(second.client);
    await reopenPromise;
  });
  act(() => {
    captured.host?.terminateNow();
  });
  expect(second.terminated()).toBe(true);
  expect(captured.host?.state.status).toBe("idle");

  view.unmount();
});

test("EngineProvider tracks opening-state deleteDatabase as deleting and blocks concurrent open until host delete finishes", async () => {
  const events: string[] = [];
  let resolveFirstOpen!: (client: EngineClient) => void;
  let resolveHostDelete!: () => void;
  let openCalls = 0;
  const firstClient = makeFakeClient();
  const secondClient = makeFakeClient();

  const { captured, view } = renderEngineHost(
    createHostConfigForTest({
      apiBaseUrl: "http://localhost:3001",
      createEngineClient: () => {
        openCalls += 1;
        events.push(`open:${openCalls}`);
        if (openCalls === 1) {
          return new Promise<EngineClient>((resolve) => {
            resolveFirstOpen = resolve;
          });
        }
        return Promise.resolve(secondClient.client);
      },
      deleteEngineDatabase: () => {
        events.push("delete-start");
        return new Promise<void>((resolve) => {
          resolveHostDelete = () => {
            events.push("delete-done");
            resolve();
          };
        });
      },
      wsUrl: "ws://localhost:3001/events",
    }),
  );

  let firstOpenPromise: Promise<EngineClient> | undefined;
  const raceOptions = {
    dbName: "/app-identity-fp-race.db",
    key: "k-race",
    persistence: "opfs-sahpool" as const,
    scopeKey: "fp-race",
  };
  await act(async () => {
    firstOpenPromise = captured.host?.open(raceOptions);
  });
  expect(captured.host?.state.status).toBe("opening");

  let deletePromise: Promise<void> | undefined;
  act(() => {
    deletePromise = captured.host?.deleteDatabase();
  });
  expect(captured.host?.state.status).toBe("deleting");

  // Late first open resolves and closes cleanly before host delete runs.
  await act(async () => {
    resolveFirstOpen(firstClient.client);
    await expect(firstOpenPromise).rejects.toThrow("superseded");
  });
  expect(firstClient.closed()).toBe(true);
  expect(events).toEqual(["open:1", "delete-start"]);

  // A concurrent open waits behind the in-flight host delete.
  let secondOpenPromise: Promise<EngineClient> | undefined;
  act(() => {
    secondOpenPromise = captured.host?.open(raceOptions);
  });
  expect(openCalls).toBe(1);

  await act(async () => {
    resolveHostDelete();
    await deletePromise;
    await secondOpenPromise;
  });
  expect(events).toEqual(["open:1", "delete-start", "delete-done", "open:2"]);
  expect(captured.host?.client).toBe(secondClient.client);

  view.unmount();
});
