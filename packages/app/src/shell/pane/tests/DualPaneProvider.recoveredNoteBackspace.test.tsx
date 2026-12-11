import { afterEach, expect, test } from "bun:test";
import { act, cleanup, within } from "@testing-library/react";
import { waitForAppTestRuntimeToSettle } from "../../../../test/helpers/appRuntimeIdle";
import {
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
  type NoteEntryPoint,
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

// Reproduce the reported batch while staying within one sync response page.
const BACKSPACE_COUNT = 51;
// Recovery discovery and later propagation compete with the other test lanes;
// propagation also queues behind BACKSPACE_COUNT sequential round trips. The
// shared 10s discovery and 15s sync waits, calibrated for a single sync, can
// expire well inside this test's 60s budget on a loaded runner. These waits are
// assertions, so a short bound reports a timeout before the test reaches the
// edit and convergence checks.
const RECOVERED_SYNC_TIMEOUT_MS = 30_000;
// Fifty-one acknowledged uploads plus recovery took nearly the original 60s
// cap on the hosted graph; keep the same per-step and convergence assertions.
const RECOVERED_BACKSPACE_TEST_TIMEOUT_MS = 120_000;

async function waitForRecoveredRuntime() {
  let settled = false;
  await act(async () => {
    settled = await waitForAppTestRuntimeToSettle({
      timeoutMs: RECOVERED_SYNC_TIMEOUT_MS,
    });
  });
  expect(settled).toBe(true);
}
const apps: readonly NoteEntryPoint[] = ["Notes", "Explorer"];
for (const creator of apps) {
  for (const editor of apps) {
    for (const delayed of [false, true]) {
      test(
        `${creator} note survives recovered ${editor} backspaces with ${delayed ? "delayed" : "live"} sync`,
        async () => {
          useTestApiAppHandlers();
          const view = renderDualPane({ autoProvisionRight: false });
          const primary = getPaneRoot(view, "left");
          const secondary = getPaneRoot(view, "right");
          const title = "Backspace recovery";
          const attachmentName = "backspace-note.png";
          const initialText = `${title}\n${"a".repeat(55)}`;

          await waitForSinglePaneProvisioning(primary);
          const originalWindow = await createAttachedMiniAppNote(
            primary,
            creator,
            title,
            attachmentName,
          );
          // Recovery must start from an acknowledged source edit.
          await editNoteAndWaitForUpload(
            originalWindow,
            getAttachedNoteDocumentId(),
            initialText,
          );
          const recoveryKey = await downloadPaneRecoveryKey(primary);

          // Keep Notes mounted across identity recovery.
          // Its automatic draft must not collide with the recovered note.
          await generatePaneKeyPairFromMenu(secondary);
          const recoveredNotes = await openMiniApp(secondary, "Notes");
          await restorePaneRecoveryKey(secondary, recoveryKey);
          await waitForCondition(
            () => getPaneUserId(secondary) === getPaneUserId(primary),
            "Recovery did not restore the same user.",
          );
          // Authentication precedes recovered directory and document hydration.
          await waitForRecoveredRuntime();
          let recoveredWindow = recoveredNotes;
          if (editor === "Notes") {
            await selectMiniAppNote(recoveredNotes, title);
          } else {
            await openExplorer(secondary);
            await selectContainerAndWaitForItemTable(secondary, "/");
            recoveredWindow = getExplorerWindowRoot(secondary);
            await selectExplorerNoteByName(
              recoveredWindow,
              title,
              RECOVERED_SYNC_TIMEOUT_MS,
            );
          }
          await waitForSelectedNoteText(
            recoveredWindow,
            initialText,
            "Recovery did not load the note.",
          );
          await within(recoveredWindow).findByText(attachmentName);
          const baseline = capturePostShareSyncBaseline();
          await waitForNoPostShareSyncFailures([primary, secondary], baseline);

          const documentId = getAttachedNoteDocumentId();
          let dropUpdates = delayed;
          const dropped = delayed
            ? Array.from({ length: BACKSPACE_COUNT }, () =>
                dropNextMswServerEventWhere(
                  (event) =>
                    dropUpdates &&
                    Reflect.get(event, "type") === "document_update_created" &&
                    Reflect.get(event, "documentId") === documentId,
                ),
              )
            : [];
          let text = initialText;
          for (let count = 0; count < BACKSPACE_COUNT; count += 1) {
            text = text.slice(0, -1);
            // Let each keystroke reach the server so this exercises 51
            // separate updates, even when the receiver misses every hint.
            await editNoteAndWaitForUpload(recoveredWindow, documentId, text);
          }
          await waitForNoPostShareSyncFailures([primary, secondary], baseline);
          if (delayed) {
            dropUpdates = false;
            // No HTTP failures are injected: each accepted update publishes
            // one hint, counted before the router fans it out to the peers.
            expect(dropped.reduce((count, read) => count + read(), 0)).toBe(
              BACKSPACE_COUNT,
            );
            await waitForSelectedNoteText(
              originalWindow,
              initialText,
              "Edits arrived before the delayed pull.",
              RECOVERED_SYNC_TIMEOUT_MS,
            );
            if (creator === "Notes") await openExplorer(primary);
            await clickExplorerRefresh(primary);
          }
          // Check the sync diagnostics before the text so a rejection reports
          // its quarantine cause instead of only a stale editor timeout.
          await waitForNoPostShareSyncFailures([primary, secondary], baseline);
          await waitForSelectedNoteText(
            originalWindow,
            text,
            "Original device did not receive backspaces.",
            RECOVERED_SYNC_TIMEOUT_MS,
          );
          if (delayed)
            expect(
              documentSyncBatchSizes(baseline.requestStartIndex),
            ).toContain(BACKSPACE_COUNT);
          expect(within(originalWindow).getByText(attachmentName)).toBeTruthy();
          await editSelectedNoteText(
            originalWindow,
            `${text}\nOriginal device edit`,
          );
          await waitForSelectedNoteText(
            recoveredWindow,
            `${text}\nOriginal device edit`,
            "Recovered device did not receive the next edit.",
            RECOVERED_SYNC_TIMEOUT_MS,
          );
          await waitForNoPostShareSyncFailures([primary, secondary], baseline);
        },
        RECOVERED_BACKSPACE_TEST_TIMEOUT_MS,
      );
    }
  }
}
