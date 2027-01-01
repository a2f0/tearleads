import { afterEach, expect, test } from "bun:test";
import { cleanup, fireEvent } from "@testing-library/react";
import {
  expectNoButtons,
  findButton,
  renderExplorerRoutedChrome,
} from "../../../test/helpers/explorer/explorerRoutedChromeTestUtils";
import { EXPLORER_LABELS } from "./labels";

afterEach(cleanup);

for (const { blobId, name, storageKey } of [
  {
    blobId: null,
    name: "blob browser Back returns to its navigation origin with no history",
    storageKey: "front-storage-key",
  },
  {
    blobId: "front-blob",
    name: "direct blob link with no history gets a Back fallback",
    storageKey: null,
  },
]) {
  test(name, async () => {
    const navigatedBack: number[] = [];
    const view = renderExplorerRoutedChrome({
      routeState: {
        navigateBackFromBlobBrowser: () => navigatedBack.push(1),
        route: { blobId, storageKey, view: "blob-browser" },
      },
    });

    fireEvent.click(
      await findButton(view, EXPLORER_LABELS.blobBrowserBackAction),
    );
    expect(navigatedBack).toEqual([1]);
  });
}

test("blob browser leaves Back to host history when there is history", () => {
  const view = renderExplorerRoutedChrome(
    {
      routeState: {
        route: { blobId: "front-blob", storageKey: null, view: "blob-browser" },
      },
    },
    { historyCanGoBack: true },
  );

  expectNoButtons(view, EXPLORER_LABELS.blobBrowserBackAction);
});
