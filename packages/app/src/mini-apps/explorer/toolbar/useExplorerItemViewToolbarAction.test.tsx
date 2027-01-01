import { afterEach, expect, test } from "bun:test";
import { cleanup, fireEvent, waitFor } from "@testing-library/react";
import {
  expectNoButtons,
  findButton,
  renderExplorerRoutedChrome as renderChrome,
  selectDocumentIn,
} from "../../../../test/helpers/explorer/explorerRoutedChromeTestUtils";
import { EXPLORER_ORPHANED_DOCUMENTS_ID } from "../../../stores/explorer/orphanedDocuments";
import { EXPLORER_LABELS } from "../labels";

const STORAGE_KEY = "tearleads.explorer:item-view";

afterEach(() => {
  cleanup();
  localStorage.removeItem(STORAGE_KEY);
});

test("the view switch cycles small rows, large rows, and grid, naming the next view", async () => {
  const view = renderChrome();

  // Each click moves to the view the button named, and stores it.
  const cycle = [
    [EXPLORER_LABELS.itemViewSwitchToLargeRows, "large-rows"],
    [EXPLORER_LABELS.itemViewSwitchToGrid, "grid"],
    [EXPLORER_LABELS.itemViewSwitchToRows, "rows"],
  ] as const;

  for (const [label, storedView] of cycle) {
    fireEvent.click(await findButton(view, label));
    await waitFor(() =>
      expect(localStorage.getItem(STORAGE_KEY)).toBe(storedView),
    );
  }

  // Back at the dense rows, the switch offers large rows again.
  await findButton(view, EXPLORER_LABELS.itemViewSwitchToLargeRows);
});

test("the view switch starts from the stored view", async () => {
  localStorage.setItem(STORAGE_KEY, "grid");
  const view = renderChrome();

  expect(
    await findButton(view, EXPLORER_LABELS.itemViewSwitchToRows),
  ).toBeTruthy();
});

test("the Recovery collection can switch views though it has no container toolbar", async () => {
  const view = renderChrome({
    isActiveContactsContainer: false,
    selection: { activeContainerId: EXPLORER_ORPHANED_DOCUMENTS_ID },
  });

  await findButton(view, EXPLORER_LABELS.itemViewSwitchToLargeRows);
  expectNoButtons(view, EXPLORER_LABELS.createChildFolderAction);
});

test("an open document hides the view switch", async () => {
  const view = renderChrome({
    isActiveContactsContainer: false,
    selection: selectDocumentIn("folder-1"),
  });

  await findButton(view, EXPLORER_LABELS.documentHistoryAction);
  expectNoButtons(view, EXPLORER_LABELS.itemViewSwitchToLargeRows);
});
