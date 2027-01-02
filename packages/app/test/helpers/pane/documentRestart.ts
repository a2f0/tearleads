import { expect } from "bun:test";
import { fireEvent, waitFor, within } from "@testing-library/react";
import { hasPendingPageDocumentWrites } from "../../../src/providers/db/pageDocumentWrites";
import { createPersistedPaneStorage } from "../persistedPaneStorage";
import { renderLifecyclePane } from "./paneLifecycleTestUtils";
import {
  createTestHostConfig,
  generateIdentityAndWaitForDb,
  getPaneStatusText,
  openExplorer,
  openExplorerNewStructuredDocumentRoute,
  PANE_ASYNC_TEST_TIMEOUT_MS,
  renderPane,
  waitForPersistedPaneLocalIdentity,
} from "./paneTestUtils";

type ExplorerPanel = ReturnType<typeof within>;

/** The text input of that name, once the document can be edited. */
export async function findEnabledTextbox(panel: ExplorerPanel, name: string) {
  return await waitFor(() => {
    const control = panel.getByRole("textbox", {
      name,
    }) as HTMLInputElement;
    expect(control.disabled).toBe(false);
    return control;
  });
}

/** Types into the text input of that name, and waits until it shows that. */
export async function fillTextbox(
  panel: ExplorerPanel,
  name: string,
  value: string,
) {
  const input = await findEnabledTextbox(panel, name);
  fireEvent.change(input, { target: { value } });
  await waitFor(() => expect(input.value).toBe(value));
}

/** The text of the read-only field or row under that label, the label included. */
export function getReadRowText(panel: ExplorerPanel, label: string) {
  return panel
    .getByText(label)
    .closest(".structured-document-read-field, .mini-app-row")?.textContent;
}

/**
 * Starts a new document in Explorer, on a device whose storage outlives its
 * pane. `reopen` restarts the app and opens the document under its title.
 */
export async function createDocumentInExplorer(
  createLabel: string,
  localIdentityNamespace: string,
) {
  const storage = createPersistedPaneStorage();
  const hostConfig = createTestHostConfig({
    localIdentityNamespace,
  }).withOverrides(storage.hostOverrides());
  const { view } = renderLifecyclePane(hostConfig);
  await generateIdentityAndWaitForDb(view);
  const explorer = await openExplorer(view);
  const panel = within(explorer);
  await openExplorerNewStructuredDocumentRoute(explorer);
  fireEvent.click(panel.getByRole("button", { name: createLabel }));

  async function reopen(title: string): Promise<ExplorerPanel> {
    await waitFor(() => expect(hasPendingPageDocumentWrites()).toBe(false));
    await waitForPersistedPaneLocalIdentity(localIdentityNamespace);
    view.unmount();
    await waitFor(() => expect(storage.closedEngineClients.size).toBe(1), {
      timeout: PANE_ASYNC_TEST_TIMEOUT_MS,
    });

    const reopened = renderPane({ hostConfig });
    await waitFor(
      () =>
        expect(getPaneStatusText(reopened)).toMatch(/sqlite worker:\s*ready/u),
      { timeout: PANE_ASYNC_TEST_TIMEOUT_MS },
    );
    const restarted = within(await openExplorer(reopened));
    fireEvent.click(await restarted.findByRole("button", { name: title }));
    return restarted;
  }

  return { panel, reopen, view };
}
