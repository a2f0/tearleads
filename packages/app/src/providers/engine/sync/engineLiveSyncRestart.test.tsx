import { afterEach, expect, test } from "bun:test";
import type { EngineClientCommand } from "@tearleads/client-sdk";
import { EngineLostError } from "@tearleads/client-sdk/engine-workflows";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import {
  LiveSyncHarness,
  makeLiveSyncFixture,
} from "../../../../test/helpers/engine/engineLiveSyncFixtures";

afterEach(cleanup);

function renderWithReplaceableEngine(
  options?: Parameters<typeof makeLiveSyncFixture>[0],
) {
  const fixture = makeLiveSyncFixture(options);
  const listeners = new Set<() => void>();
  const recordListeners = new Set<() => void>();
  const { engineClient } = fixture.baseInput;
  if (!engineClient) throw new Error("the fixture has no engine");
  const device = { lostReads: 0, status: options?.deviceStatus };
  const dispatch = async (command: EngineClientCommand) => {
    if (command.method !== "getDeviceEnrollment") {
      return engineClient.dispatch(command);
    }
    if (device.lostReads > 0) {
      device.lostReads -= 1;
      throw new EngineLostError("The engine stopped.");
    }
    const read = await engineClient.dispatch(command);
    return read.kind === "deviceEnrollment" && read.enrollment && device.status
      ? { ...read, enrollment: { ...read.enrollment, status: device.status } }
      : read;
  };
  const input = {
    ...fixture.baseInput,
    engineClient: {
      ...engineClient,
      dispatch,
      getSnapshot: ((slice) => ({
        ...engineClient.getSnapshot(slice),
        status: "ready",
      })) as typeof engineClient.getSnapshot,
      subscribe: (_: string, listener: () => void) => {
        recordListeners.add(listener);
        return () => {
          recordListeners.delete(listener);
        };
      },
      onEngineRestart: (listener: () => void) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    },
  };
  return {
    device,
    input,
    listeners,
    replaceEngine: () =>
      act(() => {
        for (const listener of [...listeners]) listener();
      }),
    reportRecord: () =>
      act(() => {
        for (const listener of [...recordListeners]) listener();
      }),
    sent: (): string[] => fixture.dispatched.map(({ method }) => method),
    sentCommands: fixture.dispatched,
    signingFingerprint: fixture.signingFingerprint,
    view: render(<LiveSyncHarness input={input} />),
  };
}

const STARTED = ["syncStart", "openIdentity", "syncInstallCredentials"];

test("a new engine is asked to sync, with the session and the credentials", async () => {
  const { input, replaceEngine, sent, sentCommands, view } =
    renderWithReplaceableEngine();
  await waitFor(() => expect(sent()).toEqual(STARTED));
  view.rerender(<LiveSyncHarness input={{ ...input, authToken: "token-b" }} />);
  await waitFor(() => expect(sent()).toHaveLength(STARTED.length + 1));

  replaceEngine();
  await waitFor(() =>
    expect(sent()).toEqual([...STARTED, "syncSetSession", ...STARTED]),
  );
  expect(sentCommands[STARTED.length + 1]).toMatchObject({
    session: { token: "token-b", userId: "user-1" },
  });
});

test("a new engine learns that the device is offline", async () => {
  const { input, replaceEngine, sent, view } = renderWithReplaceableEngine();
  await waitFor(() => expect(sent()).toEqual(STARTED));
  view.rerender(<LiveSyncHarness input={{ ...input, online: false }} />);
  await waitFor(() => expect(sent().at(-1)).toBe("syncSetOnline"));

  const before = sent().length;
  replaceEngine();
  // A start would go online. It waits until the device is back.
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(sent().slice(before)).not.toContain("syncStart");
  view.rerender(<LiveSyncHarness input={input} />);
  await waitFor(() => expect(sent().slice(before)).toEqual(STARTED));
});

test("a signed-out tab starts nothing in a new engine", async () => {
  const { input, replaceEngine, sent, view } = renderWithReplaceableEngine();
  await waitFor(() => expect(sent()).toEqual(STARTED));
  view.rerender(
    <LiveSyncHarness
      input={{ ...input, authToken: null, isAuthenticated: false }}
    />,
  );
  await waitFor(() => expect(sent().at(-1)).toBe("syncLogout"));
  const before = sent().length;
  replaceEngine();
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(sent()).toHaveLength(before);
});

test("a removed device gets no keys when its state cannot be read at once", async () => {
  const { device, input, replaceEngine, sent, view } =
    renderWithReplaceableEngine({ deviceStatus: "removed" });
  // The page still holds the root key. It must not sign with it.
  expect(input.crypto?.signingKeyPair).toBeTruthy();
  await waitFor(() => expect(sent()).toEqual(["syncStart"]));
  for (const lostReads of [1, 2]) {
    device.lostReads = lostReads;
    replaceEngine();
    await waitFor(() => expect(device.lostReads).toBe(0));
    await waitFor(() => expect(sent().at(-1)).toBe("syncStart"));
  }
  // A new token is sent only once the start, and what follows it, is done.
  view.rerender(<LiveSyncHarness input={{ ...input, authToken: "token-b" }} />);
  await waitFor(() => expect(sent().at(-1)).toBe("syncSetSession"));
  expect(sent()).not.toContain("syncInstallCredentials");
});

test("a device that was removed while the engine was replaced never gets the page's key", async () => {
  const {
    device,
    input,
    replaceEngine,
    sent,
    sentCommands,
    signingFingerprint,
    view,
  } = renderWithReplaceableEngine({ deviceStatus: "enrolled" });
  await waitFor(() => expect(sent()).toEqual(STARTED));
  device.status = "removed";
  device.lostReads = 1;
  replaceEngine();
  // Without its device the page syncs under another name, and signs nothing.
  await waitFor(() =>
    expect(sentCommands.at(-1)).toMatchObject({
      config: { deviceId: `signing-key:${signingFingerprint}` },
      method: "syncStart",
    }),
  );
  view.rerender(<LiveSyncHarness input={{ ...input, authToken: "token-b" }} />);
  await waitFor(() => expect(sent().at(-1)).toBe("syncSetSession"));
  const installed = sentCommands.flatMap((command) =>
    command.method === "syncInstallCredentials" ? [command.credentials] : [],
  );
  // The engine refuses its stored key to a device that it knows as removed.
  expect(installed.length).toBeGreaterThan(0);
  for (const { author } of installed) {
    expect(author).toMatchObject({ useEnrolledDeviceSigner: true });
  }
});

test("live sync starts by itself once the enrollment after a removal is finished", async () => {
  const { device, input, reportRecord, sent, sentCommands, view } =
    renderWithReplaceableEngine({ deviceStatus: "pending" });
  // The engine would refuse the root key of the page, each time it is offered.
  expect(input.crypto?.signingKeyPair).toBeTruthy();
  await waitFor(() => expect(sent()).toEqual(["syncStart"]));
  view.rerender(<LiveSyncHarness input={{ ...input, authToken: "token-b" }} />);
  await waitFor(() => expect(sent().at(-1)).toBe("syncSetSession"));
  expect(sent()).not.toContain("syncInstallCredentials");

  device.status = "enrolled";
  reportRecord();
  await waitFor(() =>
    expect(sentCommands.at(-1)).toMatchObject({
      credentials: { author: { useEnrolledDeviceSigner: true } },
      method: "syncInstallCredentials",
    }),
  );
});

test("a closed page no longer listens", async () => {
  const { listeners, replaceEngine, sent, view } =
    renderWithReplaceableEngine();
  await waitFor(() => expect(sent()).toEqual(STARTED));
  const beforeUnmountListeners = listeners.size;
  expect(beforeUnmountListeners).toBeGreaterThan(1);
  view.unmount();
  // Both hook subscriptions detach; only the client-scoped openIdentity
  // restart tracker remains, so restarting the engine triggers no live sync.
  expect(listeners.size).toBeLessThan(beforeUnmountListeners);
  const beforeRestartSent = sent().length;
  replaceEngine();
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(sent()).toHaveLength(beforeRestartSent);
});
