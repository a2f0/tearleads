import { afterEach, expect, spyOn, test } from "bun:test";
import type { EngineClient } from "@tearleads/client-sdk";
import { fireEvent, waitFor, within } from "@testing-library/react";
import invariant from "invariant";
import { useEffect } from "react";
import {
  expectOnlyLocalReads,
  storePeerFolder,
} from "../../../../test/helpers/explorer/openExplorerReads";
import { MOCK_SERVER_RESET_TIMEOUT_MS } from "../../../../test/helpers/msw/server";
import {
  cleanupPaneTestEnvironment,
  createExplorerChildContainer,
  generateIdentityAndWaitForDb,
  getExplorerContainerItem,
  listExplorerNoteItems,
  openExplorer,
  PANE_ASYNC_TEST_TIMEOUT_MS,
  renderPane,
} from "../../../../test/helpers/pane/paneTestUtils";
import { useIdentityEngineClient } from "../../../providers/engine/useIdentityEngineClient";
import { useSystemBootstrap } from "../../../providers/system-bootstrap/SystemBootstrapProvider";

afterEach(cleanupPaneTestEnvironment, MOCK_SERVER_RESET_TIMEOUT_MS);

function EngineProbe({
  capture,
}: {
  readonly capture: (client: EngineClient | null, started: boolean) => void;
}) {
  const client = useIdentityEngineClient();
  const started = useSystemBootstrap().status === "ready";
  useEffect(() => capture(client, started), [capture, client, started]);
  return null;
}

// Finding a change whose hint was lost is the engine's work, held by
// `tearleads-sim`'s `app_scenario_tests.rs`, which also checks that the
// explorer slice moves. This is the app's half: Explorer stays open and nobody
// touches it, and it shows what the engine now holds instead of what it held.
// It reads that from the engine alone: the request budgets of those scenarios
// do not see what a view asks the engine to send.
test(
  "an open Explorer shows changes the engine makes beneath it",
  async () => {
    let engine: EngineClient | null = null;
    let appStarted = false;
    const view = renderPane({
      children: (
        <EngineProbe
          capture={(client, started) => {
            engine = client;
            appStarted = started;
          }}
        />
      ),
    });
    await generateIdentityAndWaitForDb(view);
    // Startup writes the user's own contact, with commands of its own. An
    // Explorer that opens before it begins does not wait for it.
    await waitFor(() => expect(appStarted).toBe(true), {
      timeout: PANE_ASYNC_TEST_TIMEOUT_MS,
    });
    const explorer = await openExplorer(view);
    await createExplorerChildContainer(view, explorer, "Canary A");
    const client = engine as EngineClient | null;
    invariant(client, "Expected the identity's engine client.");
    const { state } = await client.refreshSlice("explorer");
    const folder = state?.containers.find(
      ({ displayName }) => displayName === "Canary A",
    );
    invariant(folder?.parentId, "Expected the new folder under the root.");
    const containerId = folder.id;
    using dispatch = spyOn(client, "dispatch");

    // This pane never reached a server and so has no organization: the folder
    // brings one.
    await storePeerFolder(client, {
      displayName: "Created by a peer",
      organizationId: crypto.randomUUID(),
      parentId: folder.parentId,
    });
    await waitFor(() =>
      expect(
        getExplorerContainerItem(explorer, "Created by a peer"),
      ).toBeTruthy(),
    );

    fireEvent.click(getExplorerContainerItem(explorer, "Canary A"));
    await within(explorer).findByRole("table", { name: "Items in Canary A" });
    const titles = () =>
      listExplorerNoteItems(explorer).map((item) => item.textContent?.trim());
    const saveNote = (text: string) =>
      client.dispatch({
        method: "saveDocument",
        params: {
          containerId,
          documentKind: "note",
          localId: "note-from-a-peer",
          text,
        },
      });
    await saveNote("Note in Canary A");
    await waitFor(() => expect(titles()).toEqual(["Note in Canary A"]));
    await saveNote("Edited while away");
    await waitFor(() => expect(titles()).toEqual(["Edited while away"]));

    await client.dispatch({
      method: "renameContainer",
      params: { containerId, name: "Renamed while away" },
    });
    await waitFor(() =>
      expect(
        getExplorerContainerItem(explorer, "Renamed while away"),
      ).toBeTruthy(),
    );
    expect(() => getExplorerContainerItem(explorer, "Canary A")).toThrow();
    expect(titles()).toEqual(["Edited while away"]);
    await expectOnlyLocalReads(dispatch, [
      "upsertContainer",
      "saveDocument",
      "saveDocument",
      "renameContainer",
    ]);
  },
  PANE_ASYNC_TEST_TIMEOUT_MS,
);
