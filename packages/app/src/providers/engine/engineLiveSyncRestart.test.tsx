import { afterEach, expect, test } from "bun:test";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import {
  LiveSyncHarness,
  makeLiveSyncFixture,
} from "../../../test/helpers/engineLiveSyncFixtures";

afterEach(cleanup);

function renderWithReplaceableEngine(
  options?: Parameters<typeof makeLiveSyncFixture>[0],
) {
  const fixture = makeLiveSyncFixture(options);
  const listeners = new Set<() => void>();
  const { engineClient } = fixture.baseInput;
  if (!engineClient) throw new Error("the fixture has no engine");
  const input = {
    ...fixture.baseInput,
    engineClient: {
      ...engineClient,
      onEngineRestart: (listener: () => void) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    },
  };
  return {
    input,
    listeners,
    replaceEngine: () =>
      act(() => {
        for (const listener of [...listeners]) listener();
      }),
    sent: (): string[] => fixture.dispatched.map(({ method }) => method),
    sentCommands: fixture.dispatched,
    view: render(<LiveSyncHarness input={input} />),
  };
}

const STARTED = ["syncStart", "syncInstallCredentials"];

test("a new engine is asked to sync, with the session and the credentials", async () => {
  const { input, replaceEngine, sent, sentCommands, view } =
    renderWithReplaceableEngine();
  await waitFor(() => expect(sent()).toEqual(STARTED));
  view.rerender(<LiveSyncHarness input={{ ...input, authToken: "token-b" }} />);
  await waitFor(() => expect(sent()).toHaveLength(3));

  replaceEngine();
  await waitFor(() =>
    expect(sent()).toEqual([...STARTED, "syncSetSession", ...STARTED]),
  );
  expect(sentCommands[3]).toMatchObject({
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

test("a closed page no longer listens", async () => {
  const { listeners, sent, view } = renderWithReplaceableEngine();
  await waitFor(() => expect(sent()).toEqual(STARTED));
  expect(listeners.size).toBe(1);
  view.unmount();
  expect(listeners.size).toBe(0);
});
