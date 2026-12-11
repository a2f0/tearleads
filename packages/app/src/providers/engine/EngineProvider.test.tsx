import { afterEach, expect, test } from "bun:test";
import type { EngineClient } from "@tearleads/client-sdk";
import { act, cleanup, render } from "@testing-library/react";
import { createHostConfigForTest } from "../../../test/helpers/testHostConfig";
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

function makeFakeClient(): {
  readonly client: EngineClient;
  closed: () => boolean;
} {
  let isClosed = false;
  const client: EngineClient = {
    async close() {
      isClosed = true;
    },
    async dispatch() {
      throw new Error("not used in provider lifecycle test");
    },
    async getRevisions() {
      return [];
    },
    getSnapshot() {
      throw new Error("not used in provider lifecycle test");
    },
    onSyncError: () => () => undefined,
    onSyncStatus: () => () => undefined,
    async refreshSlice() {
      throw new Error("not used in provider lifecycle test");
    },
    subscribe: () => () => undefined,
  };
  return { client, closed: () => isClosed };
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

test("EngineProvider consumes AppHostConfig.createEngineClient and closes on unmount", async () => {
  const created = makeFakeClient();
  const captured: { host: EngineHostContextValue | null } = { host: null };

  function Probe() {
    captured.host = useOptionalEngineHost();
    return null;
  }

  const hostConfig = createHostConfigForTest({
    apiBaseUrl: "http://localhost:3001",
    createEngineClient: async () => created.client,
    wsUrl: "ws://localhost:3001/events",
  });

  const view = render(
    <AppHostConfigProvider value={hostConfig}>
      <EngineProvider>
        <Probe />
      </EngineProvider>
    </AppHostConfigProvider>,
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
  const captured: { host: EngineHostContextValue | null } = { host: null };

  function Probe() {
    captured.host = useOptionalEngineHost();
    return null;
  }

  const hostConfig = createHostConfigForTest({
    apiBaseUrl: "http://localhost:3001",
    wsUrl: "ws://localhost:3001/events",
  });

  render(
    <AppHostConfigProvider value={hostConfig}>
      <EngineProvider>
        <Probe />
      </EngineProvider>
    </AppHostConfigProvider>,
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
