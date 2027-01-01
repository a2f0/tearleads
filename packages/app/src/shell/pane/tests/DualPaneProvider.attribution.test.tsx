import { afterEach, expect, test } from "bun:test";
import { cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import invariant from "invariant";
import {
  DUAL_PANE_TEST_TIMEOUT_MS,
  getPaneRoot,
  getPaneUserId,
  interact,
  renderDualPane,
  selectContainerAndWaitForItemTable,
  waitForDualPaneProvisioning,
} from "../../../../test/helpers/dual-pane/dualPaneCore";
import {
  clickExplorerRefresh,
  createChildContainer,
  createNoteInContainer,
  editSelectedNoteText,
  openExplorer,
  selectExplorerNoteByName,
  selectPeerSharedContainer,
  waitForSelectedNoteText,
} from "../../../../test/helpers/dual-pane/dualPaneExplorerKit";
import { importPeerIntoRoster } from "../../../../test/helpers/dual-pane/dualPaneRosterKit";
import { shareContainerWithPeer } from "../../../../test/helpers/dual-pane/dualPaneSharingKit";
import {
  listProxiedApiRequests,
  MOCK_SERVER_RESET_TIMEOUT_MS,
  resetMockServer,
  useTestApiAppHandlers,
} from "../../../../test/helpers/msw/server";
import { waitForPaneRuntimeToSettle } from "../../../../test/helpers/pane/paneTestUtils";

const appOrigin = "http://localhost:3000";
const originalPageUrl = window.location.href;
const corsOriginsEnvKey = "API_CORS_ORIGINS";
const originalCorsOrigins = process.env[corsOriginsEnvKey];
// Two peers verify local-first attribution across three edit rounds. Allow
// slower CI CPUs to finish the same assertions.
const ATTRIBUTION_WORKFLOW_TIMEOUT_MS = 120_000;

afterEach(async () => {
  if (originalCorsOrigins === undefined) delete process.env[corsOriginsEnvKey];
  else process.env[corsOriginsEnvKey] = originalCorsOrigins;
  cleanup();
  window.location.href = originalPageUrl;
  globalThis.localStorage.clear();
  await resetMockServer();
}, MOCK_SERVER_RESET_TIMEOUT_MS);

async function openNoteInfo(pane: HTMLElement, title: string) {
  const table = await selectContainerAndWaitForItemTable(pane, "Attribution");
  await within(table).findByRole("button", { name: title });
  await interact(() => {
    fireEvent.contextMenu(within(table).getByRole("button", { name: title }), {
      clientX: 200,
      clientY: 200,
    });
  });
  const menu = document.querySelector<HTMLElement>(".menu");
  invariant(menu, "Expected note context menu.");
  await interact(() => {
    fireEvent.click(within(menu).getByRole("button", { name: "Get Info" }));
  });
  await within(pane).findByText("Document Info");
  await interact(() => {
    fireEvent.click(within(pane).getByRole("tab", { name: "Attribution" }));
  });
}

async function expectNoteAttribution(
  pane: HTMLElement,
  title: string,
  writerUserIds: string[],
) {
  await clickExplorerRefresh(pane);
  const requestStartIndex = listProxiedApiRequests().length;
  await openNoteInfo(pane, title);
  await waitFor(
    () => {
      const heading = within(pane).getByRole("heading", {
        name: "Contributors",
      });
      const section = heading.parentElement;
      invariant(section, "Expected contributors section.");
      expect(section.querySelectorAll("dt").length).toBe(writerUserIds.length);
      for (const writerUserId of writerUserIds) {
        expect(
          section.querySelector(`[title*="${writerUserId}"]`),
        ).not.toBeNull();
      }
    },
    { timeout: DUAL_PANE_TEST_TIMEOUT_MS },
  );
  expect(
    within(pane).queryByText(/Edit attribution could not be loaded/u),
  ).toBeNull();
  const attributionRequests = listProxiedApiRequests()
    .slice(requestStartIndex)
    .filter((request) => request.url.includes("/attribution"));
  expect(attributionRequests).toEqual([]);
}

async function editNoteAndVerifyAttribution(input: {
  readonly editorPane: HTMLElement;
  readonly failureMessage: string;
  readonly nextText: string;
  readonly receiverPane: HTMLElement;
  readonly title: string;
  readonly writerUserIds: string[];
}) {
  await selectExplorerNoteByName(input.editorPane, input.title);
  await editSelectedNoteText(input.editorPane, input.nextText);
  await selectContainerAndWaitForItemTable(input.receiverPane, "Attribution");
  await selectExplorerNoteByName(input.receiverPane, input.title);
  await waitForSelectedNoteText(
    input.receiverPane,
    input.nextText,
    input.failureMessage,
  );
  await waitForPaneRuntimeToSettle();
  await expectNoteAttribution(
    input.receiverPane,
    input.title,
    input.writerUserIds,
  );
  await expectNoteAttribution(
    input.editorPane,
    input.title,
    input.writerUserIds,
  );
}

test(
  "shared note attribution loads locally for both peers across edits with zero HTTP attribution calls",
  async () => {
    await resetMockServer();
    window.location.href = appOrigin;
    process.env[corsOriginsEnvKey] = appOrigin;
    useTestApiAppHandlers();
    const view = renderDualPane();
    const leftPane = getPaneRoot(view, "left");
    const rightPane = getPaneRoot(view, "right");
    await waitForDualPaneProvisioning(leftPane, rightPane);
    const writerUserIds = [getPaneUserId(leftPane), getPaneUserId(rightPane)];
    await importPeerIntoRoster(leftPane, getPaneUserId(rightPane));
    await openExplorer(leftPane);
    await openExplorer(rightPane);
    await createChildContainer(leftPane, "Attribution");
    const title = "Shared attribution note";
    await createNoteInContainer(leftPane, "Attribution", title);
    await waitForPaneRuntimeToSettle();
    await expectNoteAttribution(leftPane, title, [getPaneUserId(leftPane)]);

    await shareContainerWithPeer(leftPane, "Attribution");
    await selectPeerSharedContainer(rightPane, "Attribution");
    const editedText = `${title}\nEdited by peer two`;
    await editNoteAndVerifyAttribution({
      editorPane: rightPane,
      failureMessage: "Peer one did not receive peer two's edit.",
      nextText: editedText,
      receiverPane: leftPane,
      title,
      writerUserIds,
    });

    await selectContainerAndWaitForItemTable(leftPane, "Attribution");
    const ownerEditedText = `${editedText}\nEdited again by peer one`;
    await editNoteAndVerifyAttribution({
      editorPane: leftPane,
      failureMessage: "Peer two did not receive peer one's edit.",
      nextText: ownerEditedText,
      receiverPane: rightPane,
      title,
      writerUserIds,
    });
    expect(
      listProxiedApiRequests().filter((request) =>
        request.url.includes("/attribution"),
      ),
    ).toEqual([]);
  },
  ATTRIBUTION_WORKFLOW_TIMEOUT_MS,
);
