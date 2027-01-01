import { afterEach, expect, test } from "bun:test";
import type { DocumentSummary } from "@tearleads/client-sdk";
import {
  act,
  cleanup,
  fireEvent,
  type RenderResult,
  within,
} from "@testing-library/react";
import {
  type DocumentInfoPanelTestInput,
  documentSummary,
  renderDocumentInfoPanel,
} from "../../../../../test/helpers/explorer/documentInfoPanelFixtures";
import {
  EXPLORER_LABELS,
  getExplorerActivateLinkedContainerError,
  getExplorerDetachLinkedContainerError,
} from "../../labels";

afterEach(cleanup);

type LinkMutation = (
  documentId: string,
  containerId: string,
) => Promise<DocumentSummary | null>;

interface LinkedContainerAction {
  readonly errorLabel: string;
  readonly input: (mutate: LinkMutation) => Partial<DocumentInfoPanelTestInput>;
  readonly logMessage: string;
  readonly name: string;
  /** From the row's open menu, the button that starts the action. */
  readonly reachStartButton: (view: RenderResult) => HTMLElement;
}

const actions: ReadonlyArray<LinkedContainerAction> = [
  {
    errorLabel: getExplorerActivateLinkedContainerError("Archive"),
    input: (activateLinkedContainer) => ({ activateLinkedContainer }),
    logMessage: "Failed to activate the linked explorer container",
    name: "making a linked container active",
    reachStartButton: (view) =>
      view.getByRole("button", {
        name: EXPLORER_LABELS.linkedContainerMakeActiveAction,
      }),
  },
  {
    errorLabel: getExplorerDetachLinkedContainerError("Archive"),
    input: (unlinkDocument) => ({ unlinkDocument }),
    logMessage: "Failed to detach the linked explorer container",
    name: "detaching a linked container",
    reachStartButton: (view) => {
      fireEvent.click(
        view.getByRole("button", {
          name: EXPLORER_LABELS.linkedContainerDetachMenuAction,
        }),
      );
      return within(view.getByRole("dialog")).getByRole("button", {
        name: "Detach",
      });
    },
  },
];

async function renderAction(
  action: LinkedContainerAction,
  mutate: LinkMutation,
) {
  const calls: Array<readonly [string, string]> = [];
  const logged: Array<readonly [string | Error, unknown]> = [];
  const view = renderDocumentInfoPanel({
    fallbackDocumentSummary: documentSummary,
    logError: (message, cause) => logged.push([message, cause]),
    showLinkedDocumentActivationControls: true,
    ...action.input((documentId, containerId) => {
      calls.push([documentId, containerId]);
      return mutate(documentId, containerId);
    }),
  });
  fireEvent.click(view.getByRole("tab", { name: "Links" }));
  const openMenu = async () =>
    fireEvent.click(
      await view.findByRole("button", { name: "Actions for Archive" }),
    );
  /** Starts the action from the row's menu and lets it settle. */
  const run = async () => {
    await openMenu();
    const startButton = action.reachStartButton(view);
    await act(async () => fireEvent.click(startButton));
  };
  return { calls, logged, openMenu, run, view };
}

for (const action of actions) {
  test(`${action.name} that is refused shows its error without a log entry`, async () => {
    const results = [null, documentSummary];
    const { calls, logged, run, view } = await renderAction(
      action,
      async () => results.shift() ?? null,
    );

    await run();
    expect(calls).toEqual([["local-document-1", "archive-container"]]);
    expect(view.getByText(action.errorLabel)).toBeTruthy();
    expect(logged).toEqual([]);

    // The next attempt clears it.
    await run();
    expect(calls).toHaveLength(2);
    expect(view.queryByText(action.errorLabel)).toBeNull();
  });

  test(`${action.name} that throws shows its error and logs the cause`, async () => {
    const failure = new Error("link change failed");
    const { logged, run, view } = await renderAction(action, async () => {
      throw failure;
    });

    await run();
    expect(view.getByText(action.errorLabel)).toBeTruthy();
    expect(logged).toEqual([[action.logMessage, failure]]);
  });

  test(`${action.name} after the database closed shows its error without a log entry`, async () => {
    const { logged, run, view } = await renderAction(action, async () => {
      throw new Error("DB has been closed.");
    });

    await run();
    expect(view.getByText(action.errorLabel)).toBeTruthy();
    expect(logged).toEqual([]);
  });

  test(`${action.name} keeps the row's link actions disabled until it settles`, async () => {
    const pending = Promise.withResolvers<DocumentSummary | null>();
    const { calls, openMenu, run, view } = await renderAction(
      action,
      () => pending.promise,
    );
    const isDetachDisabled = () =>
      view
        .getByRole("button", {
          name: EXPLORER_LABELS.linkedContainerDetachMenuAction,
        })
        .hasAttribute("disabled");

    await run();
    await openMenu();
    expect(isDetachDisabled()).toBe(true);

    await act(async () => pending.resolve(documentSummary));
    expect(isDetachDisabled()).toBe(false);
    expect(calls).toHaveLength(1);
  });
}
