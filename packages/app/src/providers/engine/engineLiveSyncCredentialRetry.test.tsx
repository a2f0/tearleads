import { afterEach, expect, test } from "bun:test";
import type { EngineClientCommand } from "@tearleads/client-sdk";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import {
  LiveSyncHarness,
  makeLiveSyncFixture,
} from "../../../test/helpers/engineLiveSyncFixtures";

afterEach(cleanup);

const UNREADABLE = "[INTERNAL] [repo_error] disk I/O error";
const REMOVED = "[FAILED_PRECONDITION] [device_removed] the device was removed";

/** Live sync on an engine that answers some commands with an error. */
function renderWithRefusals(
  refuse: (command: EngineClientCommand) => string | null,
  deviceStatus?: "enrolled" | "removed",
) {
  const fixture = makeLiveSyncFixture({
    ...(deviceStatus ? { deviceStatus } : {}),
    startRetryBaseDelayMs: 5,
  });
  const { engineClient } = fixture.baseInput;
  if (!engineClient) throw new Error("the fixture has no engine");
  const refused: EngineClientCommand[] = [];
  let removedReports = 0;
  const input = {
    ...fixture.baseInput,
    engineClient: {
      ...engineClient,
      dispatch: async (command: EngineClientCommand) => {
        const reason = refuse(command);
        if (reason === null) return engineClient.dispatch(command);
        refused.push(command);
        throw new Error(reason);
      },
    },
    onDeviceRemoved: () => {
      removedReports += 1;
    },
  };
  return {
    input,
    refused,
    removedReports: () => removedReports,
    sentCommands: fixture.dispatched,
    view: render(<LiveSyncHarness input={input} />),
  };
}

const settle = () =>
  act(() => new Promise<void>((resolve) => setTimeout(resolve, 60)));

test("credentials that the engine could not take are sent again", async () => {
  let failures = 2;
  const { refused, removedReports, sentCommands } = renderWithRefusals(
    ({ method }) =>
      method === "syncInstallCredentials" && failures-- > 0 ? UNREADABLE : null,
  );
  await waitFor(() =>
    expect(sentCommands.at(-1)?.method).toBe("syncInstallCredentials"),
  );
  expect(refused).toHaveLength(2);
  await settle();
  expect(sentCommands.map(({ method }) => method)).toEqual([
    "syncStart",
    "openIdentity",
    "syncInstallCredentials",
  ]);
  expect(removedReports()).toBe(0);
});

test("a removed device is reported once, and its keys are not sent again", async () => {
  const { input, refused, removedReports, view } = renderWithRefusals(
    ({ method }) => (method === "syncInstallCredentials" ? REMOVED : null),
  );
  await waitFor(() => expect(removedReports()).toBe(1));
  view.rerender(<LiveSyncHarness input={{ ...input, authToken: "token-b" }} />);
  await settle();
  expect(refused).toHaveLength(1);
  expect(removedReports()).toBe(1);

  // Other credentials, as after pairing the device again, are worth a try.
  view.rerender(
    <LiveSyncHarness input={{ ...input, organizationId: "org-2" }} />,
  );
  await waitFor(() => expect(refused).toHaveLength(2));
});

test("the page's own key is never offered while the device cannot be read", async () => {
  let isReadable = false;
  const { refused, sentCommands } = renderWithRefusals(
    ({ method }) =>
      method === "getDeviceEnrollment" && !isReadable ? UNREADABLE : null,
    "enrolled",
  );
  await waitFor(() => expect(refused.length).toBeGreaterThan(0));
  await settle();
  expect(sentCommands).toEqual([]);

  isReadable = true;
  await waitFor(() =>
    expect(sentCommands.at(-1)).toMatchObject({
      credentials: { author: { useEnrolledDeviceSigner: true } },
      method: "syncInstallCredentials",
    }),
  );
});
