import { afterEach, expect, test } from "bun:test";
import { waitFor, within } from "@testing-library/react";
import {
  DUAL_PANE_ATTACHMENT_TEST_TIMEOUT_MS,
  DUAL_PANE_TEST_TIMEOUT_MS,
  getPaneRoot,
  renderSinglePane,
  selectContainerAndWaitForItemTable,
  waitForSinglePaneProvisioning,
} from "../../../../test/helpers/dual-pane/dualPaneCore";
import {
  createChildContainer,
  createNoteInContainer,
  moveContainer,
  openExplorer,
} from "../../../../test/helpers/dual-pane/dualPaneExplorerKit";
import { resetDualPaneTestEnvironment } from "../../../../test/helpers/dual-pane/dualPaneScenarioKit";
import {
  capturePostShareSyncBaseline,
  isDocumentWriterProjectionStaleContentBundleFailure,
  waitForNoPostShareSyncFailures,
} from "../../../../test/helpers/dual-pane/dualPaneSyncKit";
import {
  listProxiedApiRequests,
  MOCK_SERVER_RESET_TIMEOUT_MS,
  useTestApiAppHandlers,
} from "../../../../test/helpers/msw/server";
import { summarizeProxiedApiRequests } from "../../../../test/helpers/pane/dualPaneRequestSummary";

const MOVED_NOTE_TITLE = "Moved folder note";

afterEach(resetDualPaneTestEnvironment, MOCK_SERVER_RESET_TIMEOUT_MS);

async function setupMoveFoldersPane(): Promise<HTMLElement> {
  useTestApiAppHandlers();
  const leftPane = getPaneRoot(renderSinglePane(), "left");
  await waitForSinglePaneProvisioning(leftPane);
  await openExplorer(leftPane);
  await createChildContainer(leftPane, "Target");
  await createChildContainer(leftPane, "Moved");
  return leftPane;
}

test(
  "dual pane explorer can move a child container under another sibling",
  async () => {
    const leftPane = await setupMoveFoldersPane();

    await selectContainerAndWaitForItemTable(leftPane, "Target");
    await moveContainer(leftPane, "Moved", "Target");
    const targetTable = await selectContainerAndWaitForItemTable(
      leftPane,
      "Target",
    );

    await waitFor(() => {
      expect(
        within(targetTable).getByRole("button", { name: "Moved" }),
      ).toBeTruthy();
    });
  },
  DUAL_PANE_TEST_TIMEOUT_MS,
);

test(
  "moving a logged-in container with a note keeps document writer projection current",
  async () => {
    const leftPane = await setupMoveFoldersPane();
    await createNoteInContainer(leftPane, "Moved", MOVED_NOTE_TITLE);

    const syncBaseline = capturePostShareSyncBaseline();
    await moveContainer(leftPane, "Moved", "Target");
    await waitForNoPostShareSyncFailures([leftPane], syncBaseline);

    const staleWriterProjectionRequests = listProxiedApiRequests()
      .slice(syncBaseline.requestStartIndex)
      .filter(isDocumentWriterProjectionStaleContentBundleFailure);

    expect(
      staleWriterProjectionRequests,
      `Container move should not leave document content-key bundles stale.\nrequests=\n${summarizeProxiedApiRequests(listProxiedApiRequests().slice(syncBaseline.requestStartIndex))}`,
    ).toEqual([]);
  },
  DUAL_PANE_ATTACHMENT_TEST_TIMEOUT_MS,
);
