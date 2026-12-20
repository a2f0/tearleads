import { afterEach, expect, test } from "bun:test";
import { act, cleanup, within } from "@testing-library/react";
import { waitForAppTestRuntimeToSettle } from "../../../../test/helpers/appRuntimeIdle";
import {
  DUAL_PANE_ATTACHMENT_TEST_TIMEOUT_MS,
  generatePaneKeyPairFromMenu,
  getExplorerWindowRoot,
  getPaneRoot,
  getPaneUserId,
  renderDualPane,
  selectContainerAndWaitForItemTable,
  waitForSinglePaneProvisioning,
} from "../../../../test/helpers/dual-pane/dualPaneCore";
import {
  clickExplorerRefresh,
  editSelectedNoteText,
  openExplorer,
  selectExplorerNoteByName,
  waitForSelectedNoteText,
} from "../../../../test/helpers/dual-pane/dualPaneExplorerKit";
import { openMiniApp } from "../../../../test/helpers/dual-pane/dualPaneMiniAppKit";
import {
  createAttachedMiniAppNote,
  documentSyncBatchSizes,
  editNoteAndWaitForUpload,
  getAttachedNoteDocumentId,
  selectMiniAppNote,
} from "../../../../test/helpers/dual-pane/dualPaneNoteSyncKit";
import {
  downloadPaneRecoveryKey,
  restorePaneRecoveryKey,
} from "../../../../test/helpers/dual-pane/dualPaneRecoveryKit";
import {
  capturePostShareSyncBaseline,
  waitForNoPostShareSyncFailures,
} from "../../../../test/helpers/dual-pane/dualPaneSyncKit";
import { dropMswServerEventsWhere } from "../../../../test/helpers/msw/eventDropRules";
import {
  listProxiedApiRequests,
  MOCK_SERVER_RESET_TIMEOUT_MS,
  resetMockServer,
  useTestApiAppHandlers,
} from "../../../../test/helpers/msw/server";
import { waitForCondition } from "../../../../test/helpers/waitForCondition";
import { measureWorkflowRequests } from "../../../../test/helpers/workflowRequestBudget";

afterEach(async () => {
  cleanup();
  globalThis.localStorage.clear();
  await resetMockServer();
}, MOCK_SERVER_RESET_TIMEOUT_MS);

const TITLE = "Recovered editing";
const ATTACHMENT = "recovered-note.png";
const BACKSPACES = 3;

// How the engine syncs what a recovered device writes, with hints and without,
// is in the simulator's `app_recovery_tests.rs`, with the 51 backspaces that
// once broke it. This is the app's half, once: a device that recovered its
// identity while Notes was open writes in Notes, and the first one answers in
// Explorer. Both apps draw the same editor, so the other pairs add nothing.
test(
  "a recovered device and the first one edit the same note in Notes and Explorer",
  async () => {
    useTestApiAppHandlers();
    const view = renderDualPane({ autoProvisionRight: false });
    const primary = getPaneRoot(view, "left");
    const secondary = getPaneRoot(view, "right");
    const initialText = `${TITLE}\n${"a".repeat(8)}`;

    await waitForSinglePaneProvisioning(primary);
    const primaryNotes = await createAttachedMiniAppNote(
      primary,
      TITLE,
      ATTACHMENT,
    );
    const documentId = getAttachedNoteDocumentId();
    // Recovery must start from an acknowledged source edit.
    await editNoteAndWaitForUpload(primaryNotes, documentId, initialText);
    const recoveryKey = await downloadPaneRecoveryKey(primary);

    // Keep Notes mounted across identity recovery.
    // Its automatic draft must not collide with the recovered note.
    await generatePaneKeyPairFromMenu(secondary);
    const secondaryNotes = await openMiniApp(secondary, "Notes");
    await restorePaneRecoveryKey(secondary, recoveryKey);
    await waitForCondition(
      () => getPaneUserId(secondary) === getPaneUserId(primary),
      "Recovery did not restore the same user.",
      20_000,
    );
    // Authentication precedes recovered directory and document hydration.
    let recovered = false;
    await act(async () => {
      recovered = await waitForAppTestRuntimeToSettle({ timeoutMs: 30_000 });
    });
    expect(recovered).toBe(true);
    await selectMiniAppNote(secondaryNotes, TITLE);
    await waitForSelectedNoteText(
      secondaryNotes,
      initialText,
      "Recovery did not load the note.",
    );
    await within(secondaryNotes).findByText(ATTACHMENT);
    const baseline = capturePostShareSyncBaseline();

    // Each accepted update publishes one hint, which is dropped here.
    using lostHints = dropMswServerEventsWhere(
      (event) =>
        Reflect.get(event, "type") === "document_update_created" &&
        Reflect.get(event, "documentId") === documentId,
    );
    let text = initialText;
    for (let count = 0; count < BACKSPACES; count += 1) {
      text = text.slice(0, -1);
      await editNoteAndWaitForUpload(secondaryNotes, documentId, text);
    }
    await waitForNoPostShareSyncFailures([primary, secondary], baseline);
    lostHints.stop();
    expect(lostHints.dropped()).toBe(BACKSPACES);
    // Opening Explorer lists the folders, but brings no edit.
    await openExplorer(primary);
    await waitForNoPostShareSyncFailures([primary, secondary], baseline);
    await waitForSelectedNoteText(
      primaryNotes,
      initialText,
      "Edits arrived before the refresh.",
    );

    const refreshStart = listProxiedApiRequests().length;
    const requests = await measureWorkflowRequests({
      label: "explorer refresh after edits whose hints were lost",
      budget: {
        total: 6,
        bodyBytes: { request: 5_700, response: 110_500 },
        byRequest: {
          // To check who signed the first edit of the recovered device.
          "GET /auth/device-states/:userId": 1,
          "POST /containers/parent-lanes/query": 1,
          "POST /containers/documents/query": 2,
          "POST /documents/writer-projections/query": 1,
          "POST /documents/pulls/query": 1,
        },
      },
      mutations: [],
      operation: async () => {
        await clickExplorerRefresh(primary);
        await waitForSelectedNoteText(
          primaryNotes,
          text,
          "The first device did not receive the backspaces.",
        );
      },
    });
    expect(requests.every((request) => request.status === 200)).toBe(true);
    // One answer brings every update.
    const batches = documentSyncBatchSizes(refreshStart);
    expect(batches.filter((size) => size > 0)).toEqual([BACKSPACES]);
    expect(within(primaryNotes).getByText(ATTACHMENT)).toBeTruthy();

    // The reply is typed without waiting for its uploads, in Explorer.
    await selectContainerAndWaitForItemTable(primary, "/");
    const explorer = getExplorerWindowRoot(primary);
    await selectExplorerNoteByName(explorer, TITLE);
    await waitForSelectedNoteText(
      explorer,
      text,
      "Explorer did not show the backspaces.",
    );
    text += "\n";
    for (const character of "reply") {
      text += character;
      await editSelectedNoteText(explorer, text);
    }
    for (const window of [secondaryNotes, primaryNotes]) {
      await waitForSelectedNoteText(window, text, "The reply did not arrive.");
    }
    await waitForNoPostShareSyncFailures([primary, secondary], baseline);
  },
  DUAL_PANE_ATTACHMENT_TEST_TIMEOUT_MS,
);
