import { afterEach, expect, test } from "bun:test";
import type { EngineClientCommand } from "@tearleads/client-sdk";
import {
  enqueueClientWorkflow,
  INITIAL_ENGINE_LIVE_SYNC_STATE,
  transitionEngineLiveSyncState,
} from "@tearleads/client-sdk/engine-workflows";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import {
  LiveSyncHarness,
  makeLiveSyncFixture,
  makeTarget,
} from "../../../../test/helpers/engine/engineLiveSyncFixtures";
import type { HostConnectionEvent } from "../../../host/AppHostConfig";
import type { UseEngineLiveSyncInput } from "./useEngineLiveSync";

afterEach(cleanup);

/** Lets every queued live sync effect reach the fake engine. */
async function settleEffects(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
}

const methodsOf = (commands: ReadonlyArray<EngineClientCommand>) =>
  commands.map((command) => command.method);

async function waitForStarted(
  dispatched: ReadonlyArray<EngineClientCommand>,
): Promise<void> {
  await waitFor(() =>
    expect(methodsOf(dispatched)).toEqual([
      "syncStart",
      "openIdentity",
      "syncInstallCredentials",
    ]),
  );
}

async function renderWithHostConnection(
  overrides: Partial<UseEngineLiveSyncInput> = {},
) {
  const { baseInput, dispatched, emitTrace } = makeLiveSyncFixture();
  let listener: ((event: HostConnectionEvent) => void) | null = null;
  const input: UseEngineLiveSyncInput = {
    ...baseInput,
    subscribeHostConnection: (next) => {
      listener = next;
      return () => {
        listener = null;
      };
    },
    ...overrides,
  };
  const view = render(<LiveSyncHarness input={input} />);
  if (input.syncEnabled) await waitForStarted(dispatched);
  const onlineCalls = () =>
    dispatched.flatMap((command) =>
      command.method === "syncSetOnline" ? [command.online] : [],
    );
  return {
    dispatched,
    emit: (event: HostConnectionEvent) => act(() => listener?.(event)),
    emitTrace: (message: string) => act(() => emitTrace(message)),
    input,
    isSubscribed: () => listener !== null,
    onlineCalls,
    rerender: (next: Partial<UseEngineLiveSyncInput>) =>
      view.rerender(<LiveSyncHarness input={{ ...input, ...next }} />),
    unmount: () => view.unmount(),
  };
}

test("a network-path change replaces the connection while sync is online", async () => {
  const logs: string[] = [];
  const host = await renderWithHostConnection({
    log: (message) => logs.push(message),
  });
  host.emit("path-changed");
  await waitFor(() => expect(host.onlineCalls()).toEqual([false, true]));
  host.emitTrace("WebSocket: disconnected reason=closed code=1006 clean=false");
  expect(logs).toEqual([
    "HostConnection: event=path-changed",
    "WebSocket: disconnected reason=closed code=1006 clean=false",
  ]);
  host.unmount();
  host.emitTrace("WebSocket: connect failed reason=open-failed");
  expect(logs).toHaveLength(2);
  expect(host.isSubscribed()).toBe(false);
});

test("suspending pauses sync until the app resumes", async () => {
  const host = await renderWithHostConnection();
  host.emit("suspended");
  await waitFor(() => expect(host.onlineCalls()).toEqual([false]));

  // A path change in the background must not bring sync back.
  host.emit("path-changed");
  await settleEffects();
  expect(host.onlineCalls()).toEqual([false]);

  // Resuming reconnects once: going online already opens a new connection.
  host.emit("resumed");
  await settleEffects();
  expect(host.onlineCalls()).toEqual([false, true]);
});

test("a resume nothing paused for still replaces the connection", async () => {
  const host = await renderWithHostConnection();
  host.emit("resumed");
  await waitFor(() => expect(host.onlineCalls()).toEqual([false, true]));
});

test("suspending lets a remote workflow in flight finish first", async () => {
  const host = await renderWithHostConnection();
  const client = host.input.engineClient;
  if (!client) throw new Error("expected an engine client");
  let finishWorkflow = () => {};
  const workflow = enqueueClientWorkflow(
    client,
    () =>
      new Promise<void>((resolve) => {
        finishWorkflow = resolve;
      }),
  );
  host.emit("suspended");
  await settleEffects();
  expect(host.onlineCalls()).toEqual([]);

  finishWorkflow();
  await workflow;
  await waitFor(() => expect(host.onlineCalls()).toEqual([false]));
});

test("the device going offline does not wait for a remote workflow", async () => {
  const host = await renderWithHostConnection();
  const client = host.input.engineClient;
  if (!client) throw new Error("expected an engine client");
  void enqueueClientWorkflow(client, () => new Promise<void>(() => {}));
  host.rerender({ online: false });
  await waitFor(() => expect(host.onlineCalls()).toEqual([false]));
});

test("sync starts offline if the network goes while the start waits", async () => {
  const host = await renderWithHostConnection({ syncEnabled: false });
  const client = host.input.engineClient;
  if (!client) throw new Error("expected an engine client");
  let finish = () => {};
  void enqueueClientWorkflow(
    client,
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
  );
  host.rerender({ syncEnabled: true });
  await settleEffects();
  expect(host.dispatched).toEqual([]);

  host.rerender({ online: false, syncEnabled: true });
  finish();
  await waitForStarted(host.dispatched);
  expect(host.dispatched[0]).toMatchObject({ online: false });

  host.rerender({ online: true, syncEnabled: true });
  await waitFor(() => expect(host.onlineCalls()).toEqual([true]));
});

test("sync signed into while suspended starts when the app resumes", async () => {
  const host = await renderWithHostConnection({ syncEnabled: false });
  host.emit("suspended");
  host.rerender({ syncEnabled: true });
  await settleEffects();
  expect(host.dispatched).toEqual([]);

  host.emit("resumed");
  await waitForStarted(host.dispatched);
});

test("sync that started offline goes online if the network is back by then", () => {
  const starting = transitionEngineLiveSyncState(
    INITIAL_ENGINE_LIVE_SYNC_STATE,
    { target: makeTarget(), type: "inputs-changed" },
  );
  const started = transitionEngineLiveSyncState(starting.state, {
    generation: 1,
    online: false,
    type: "start-succeeded",
  });
  expect(started.state).toMatchObject({ online: true, status: "active" });
  expect(started.effects.at(-1)).toMatchObject({
    online: true,
    type: "set-online",
  });
});

test("suspending while sync starts takes it offline once started", () => {
  const starting = transitionEngineLiveSyncState(
    INITIAL_ENGINE_LIVE_SYNC_STATE,
    { target: makeTarget(), type: "inputs-changed" },
  );
  const suspended = transitionEngineLiveSyncState(starting.state, {
    target: makeTarget({ suspended: true }),
    type: "inputs-changed",
  });
  const started = transitionEngineLiveSyncState(suspended.state, {
    generation: 1,
    online: true,
    type: "start-succeeded",
  });
  expect(started.state).toMatchObject({ online: false, status: "active" });
  expect(started.effects.at(-1)).toEqual({
    afterWorkflows: true,
    generation: 1,
    online: false,
    type: "set-online",
  });
});

test.each([{ suspended: true }, { online: false }])(
  "a start that fails with %p does not retry until sync can connect",
  (unreachable) => {
    const starting = transitionEngineLiveSyncState(
      INITIAL_ENGINE_LIVE_SYNC_STATE,
      { target: makeTarget(), type: "inputs-changed" },
    );
    const interrupted = transitionEngineLiveSyncState(starting.state, {
      target: makeTarget(unreachable),
      type: "inputs-changed",
    });
    const failed = transitionEngineLiveSyncState(interrupted.state, {
      generation: 1,
      type: "start-failed",
    });
    expect(failed).toEqual({
      effects: [],
      state: { generation: 2, status: "stopped" },
    });

    const resumed = transitionEngineLiveSyncState(failed.state, {
      target: makeTarget(),
      type: "inputs-changed",
    });
    expect(resumed.effects).toMatchObject([{ generation: 3, type: "start" }]);
  },
);
