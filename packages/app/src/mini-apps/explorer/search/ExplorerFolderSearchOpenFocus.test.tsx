import { afterEach, expect, test } from "bun:test";
import { cleanup, render } from "@testing-library/react";
import {
  containerDetailElement,
  createDeferredDocumentQueries,
  renderContainerDetail,
} from "../../../../test/helpers/explorer/containerDetailFixtures";
import {
  OPENING_EXPLORER_AUTO_FOCUS_STATE,
  transitionExplorerAutoFocus,
} from "../detail/explorerAutoFocusMachine";
import { EXPLORER_LABELS } from "../labels";

afterEach(() => {
  cleanup();
});

function renderFolder(shouldAutoFocusSearch: boolean | undefined) {
  const consumed: Array<true> = [];
  const { documentQueries } = createDeferredDocumentQueries();
  const view = render(
    containerDetailElement({
      ...renderContainerDetail({ documentQueries }),
      onAutoFocusListConsumed: () => {
        consumed.push(true);
      },
      shouldAutoFocusSearch,
    }),
  );
  const input = view.getByRole("searchbox", {
    name: EXPLORER_LABELS.folderSearchInputLabel,
  });
  return { consumed, input };
}

test("the folder Explorer opens on focuses its search box once", () => {
  const { consumed, input } = renderFolder(true);

  expect(document.activeElement).toBe(input);
  expect(consumed.length).toBeGreaterThan(0);
});

test("a folder reached after opening leaves focus where it is", () => {
  const { consumed, input } = renderFolder(undefined);

  expect(document.activeElement).not.toBe(input);
  expect(consumed).toEqual([]);
});

test("opening on a folder never takes focus from a dialog", () => {
  const dialog = document.createElement("div");
  dialog.setAttribute("role", "dialog");
  const button = document.createElement("button");
  dialog.append(button);
  document.body.append(dialog);
  try {
    button.focus();
    const { consumed, input } = renderFolder(true);

    expect(document.activeElement).toBe(button);
    expect(document.activeElement).not.toBe(input);
    // The request is still spent, so the box never grabs focus later.
    expect(consumed.length).toBeGreaterThan(0);
  } finally {
    dialog.remove();
  }
});

test("an opening Explorer keeps its search focus while the first folder loads", () => {
  // Nothing selected yet: the tree is still loading.
  const loading = transitionExplorerAutoFocus(
    OPENING_EXPLORER_AUTO_FOCUS_STATE,
    { inContainerView: true, selectedId: null, type: "sync-route" },
  );
  expect(loading).toBe(OPENING_EXPLORER_AUTO_FOCUS_STATE);

  const folder = transitionExplorerAutoFocus(loading, {
    inContainerView: true,
    selectedId: "home",
    type: "sync-route",
  });
  expect(folder).toBe(OPENING_EXPLORER_AUTO_FOCUS_STATE);

  // The folder's search box took focus.
  expect(transitionExplorerAutoFocus(folder, { type: "consume" })).toEqual({
    status: "idle",
  });
});

test("an Explorer that opens on anything but a folder never focuses a later folder's search", () => {
  const document = transitionExplorerAutoFocus(
    OPENING_EXPLORER_AUTO_FOCUS_STATE,
    { inContainerView: false, selectedId: "home", type: "sync-route" },
  );
  expect(document).toEqual({ status: "idle" });

  expect(
    transitionExplorerAutoFocus(document, {
      inContainerView: true,
      selectedId: "home",
      type: "sync-route",
    }),
  ).toEqual({ status: "idle" });
});

test("a keyboard drill-in before the opening folder consumed focus targets the list instead", () => {
  expect(
    transitionExplorerAutoFocus(OPENING_EXPLORER_AUTO_FOCUS_STATE, {
      originId: "home",
      targetId: "archive",
      type: "request",
    }),
  ).toEqual({
    originId: "home",
    status: "awaiting-target",
    targetId: "archive",
  });
});
