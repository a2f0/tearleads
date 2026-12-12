import { afterEach, expect, test } from "bun:test";
import { act, cleanup, within } from "@testing-library/react";
import { waitForAppTestRuntimeToSettle } from "../../../../test/helpers/appRuntimeIdle";
import {
  DUAL_PANE_ATTACHMENT_TEST_TIMEOUT_MS,
  generatePaneKeyPairFromMenu,
  getPaneRoot,
  getPaneUserId,
  renderDualPane,
  selectContainerAndWaitForItemTable,
  waitForSinglePaneProvisioning,
} from "../../../../test/helpers/dual-pane/dualPaneCore";
import {
  clickExplorerRefresh,
  createNoteWithAttachment,
  editSelectedNoteText,
  openExplorer,
  selectExplorerNoteByName,
  waitForSelectedNoteText,
} from "../../../../test/helpers/dual-pane/dualPaneExplorerKit";
import {
  documentSyncBatchSizes,
  editNoteAndWaitForUpload,
  getAttachedNoteDocumentId,
} from "../../../../test/helpers/dual-pane/dualPaneNoteSyncKit";
import {
  downloadPaneRecoveryKey,
  restorePaneRecoveryKey,
} from "../../../../test/helpers/dual-pane/dualPaneRecoveryKit";
import {
  capturePostShareSyncBaseline,
  waitForNoPostShareSyncFailures,
} from "../../../../test/helpers/dual-pane/dualPaneSyncKit";
import { dropNextMswServerEventWhere } from "../../../../test/helpers/msw/eventDropRules";
import {
  MOCK_SERVER_RESET_TIMEOUT_MS,
  resetMockServer,
  useTestApiAppHandlers,
} from "../../../../test/helpers/msw/server";
import { waitForCondition } from "../../../../test/helpers/waitForCondition";

afterEach(async () => {
  cleanup();
  globalThis.localStorage.clear();
  await resetMockServer();
}, MOCK_SERVER_RESET_TIMEOUT_MS);

for (const delayed of [false, true]) {
  test(
    `a recovered identity edits an attached note with ${delayed ? "delayed" : "live"} sync`,
    async () => {
      // Keep authentication and recovered hydration observably separate.
      useTestApiAppHandlers({ responseDelayMs: 100 });
      const view = renderDualPane({ autoProvisionRight: false });
      const primary = getPaneRoot(view, "left");
      const secondary = getPaneRoot(view, "right");
      const title = "Recovered editing";
      const initialText = `${title}\nOriginal device text`;
      const attachmentName = "recovered-note.png";

      await waitForSinglePaneProvisioning(primary);
      await openExplorer(primary);
      await createNoteWithAttachment(primary, {
        attachmentContents: "attachment contents",
        attachmentName,
        containerName: "/",
        title,
      });
      await selectExplorerNoteByName(primary, title);
      // The recovered client must start from an acknowledged source update.
      await editNoteAndWaitForUpload(
        primary,
        getAttachedNoteDocumentId(),
        initialText,
      );
      const recoveryKey = await downloadPaneRecoveryKey(primary);
      await generatePaneKeyPairFromMenu(secondary);
      await restorePaneRecoveryKey(secondary, recoveryKey);
      await waitForCondition(
        () => getPaneUserId(secondary) === getPaneUserId(primary),
        "Recovered device did not restore the same user.",
        20_000,
      );
      // Authentication precedes recovered container and document hydration.
      let recovered = false;
      await act(async () => {
        recovered = await waitForAppTestRuntimeToSettle({ timeoutMs: 30_000 });
      });
      expect(recovered).toBe(true);
      await openExplorer(secondary);
      await selectContainerAndWaitForItemTable(secondary, "/");
      await selectExplorerNoteByName(secondary, title);
      await waitForSelectedNoteText(
        secondary,
        initialText,
        "Recovered device did not load the original note.",
      );
      await within(secondary).findByText(attachmentName);
      const baseline = capturePostShareSyncBaseline();

      // Before each send the recovered device merges the keystrokes still
      // queued, so the server holds between one and 24 updates. Each accepted
      // update publishes one hint, which is dropped here.
      const documentId = getAttachedNoteDocumentId();
      let dropUpdates = delayed;
      const dropped = delayed
        ? Array.from({ length: 24 }, () =>
            dropNextMswServerEventWhere(
              (event) =>
                dropUpdates &&
                Reflect.get(event, "type") === "document_update_created" &&
                Reflect.get(event, "documentId") === documentId,
            ),
          )
        : [];

      let text = `${title}\n`;
      for (const character of "abcdefghijklmnopqrstuvwx") {
        text += character;
        await editSelectedNoteText(secondary, text);
      }
      let uploaded = 0;
      if (delayed) {
        await waitForNoPostShareSyncFailures([primary, secondary], baseline);
        dropUpdates = false;
        uploaded = dropped.reduce((count, read) => count + read(), 0);
        expect(uploaded).toBeGreaterThan(0);
        await waitForSelectedNoteText(
          primary,
          initialText,
          "Original device received an edit before revalidation.",
        );
        await clickExplorerRefresh(primary);
      }
      await waitForSelectedNoteText(
        primary,
        text,
        "Original device did not receive the recovered device's edits.",
      );
      if (delayed) {
        // The delayed pull delivers every update the server accepted at once.
        expect(documentSyncBatchSizes(baseline.requestStartIndex)).toContain(
          uploaded,
        );
      }
      expect(within(primary).getByText(attachmentName)).toBeTruthy();
      await waitForNoPostShareSyncFailures([primary, secondary], baseline);
      await editSelectedNoteText(primary, `${text}\nOriginal device edit`);
      await waitForSelectedNoteText(
        secondary,
        `${text}\nOriginal device edit`,
        "Recovered device did not receive the original device's next edit.",
      );
      await waitForNoPostShareSyncFailures([primary, secondary], baseline);
    },
    DUAL_PANE_ATTACHMENT_TEST_TIMEOUT_MS,
  );
}
