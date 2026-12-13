import { afterEach, expect, test } from "bun:test";
import { DEFAULT_PERSONAL_ORGANIZATION_PROFILE_NAME } from "@tearleads/client-sdk";
import { act, cleanup, fireEvent, within } from "@testing-library/react";
import invariant from "invariant";
import { waitForAppTestRuntimeToSettle } from "../../../../test/helpers/appRuntimeIdle";
import {
  DUAL_PANE_ATTACHMENT_TEST_TIMEOUT_MS,
  generatePaneKeyPairFromMenu,
  getExplorerSidebarItemsByName,
  getPaneRoot,
  getPaneUserId,
  interact,
  renderDualPane,
  selectContainerAndWaitForItemTable,
  waitForSinglePaneProvisioning,
} from "../../../../test/helpers/dual-pane/dualPaneCore";
import { openExplorer } from "../../../../test/helpers/dual-pane/dualPaneExplorerKit";
import {
  downloadPaneRecoveryKey,
  readPaneExplorerDocumentIdentity,
  restorePaneRecoveryKey,
} from "../../../../test/helpers/dual-pane/dualPaneRecoveryKit";
import { openOrgManager } from "../../../../test/helpers/dual-pane/dualPaneSharingKit";
import { createAdditionalOrganization } from "../../../../test/helpers/dual-pane/organizationCreation";
import {
  MOCK_SERVER_RESET_TIMEOUT_MS,
  resetMockServer,
  useTestApiAppHandlers,
} from "../../../../test/helpers/msw/server";
import { organizationSwitcherOptions } from "../../../../test/helpers/organizationSwitcherOptions";
import { waitForCondition } from "../../../../test/helpers/waitForCondition";
import { waitForPersonalBootstrap } from "../../../../test/helpers/waitForPersonalBootstrap";

const REALTIME_ORGANIZATION_NAME = "Realtime Organization";
const SAME_IDENTITY_SETTLE_TIMEOUT_MS = 15_000;
const SELF_CONTACT_TIMEOUT_MS = 30_000;

function getPaneStatusValue(pane: HTMLElement, label: string): string {
  const rowHeader = within(pane).getByRole("rowheader", { name: label });
  const row = rowHeader.closest("tr");
  invariant(row, `Expected ${label} status row.`);
  const value = row.querySelector("td");
  invariant(value, `Expected ${label} status value.`);
  return value.textContent?.trim() ?? "";
}

function ensureOrganizationOptionsOpen(pane: HTMLElement): boolean {
  const organizationSelect = within(pane).getByRole("combobox", {
    name: "Organizations",
  });
  if (organizationSelect.getAttribute("aria-expanded") === "true") {
    return true;
  }

  fireEvent.click(organizationSelect);
  return false;
}

async function expectAppRuntimeSettled() {
  let settled = false;
  await act(async () => {
    settled = await waitForAppTestRuntimeToSettle({
      timeoutMs: SAME_IDENTITY_SETTLE_TIMEOUT_MS,
    });
  });
  expect(settled).toBe(true);
}

async function expectSingleYouContact(input: {
  /** The local ids the one self row may carry. Any, when omitted. */
  expectedLocalIds?: ReadonlyArray<string | null> | undefined;
  pane: HTMLElement;
  userId: string;
}) {
  // Re-focus the existing Explorer after another mini-app comes to the front.
  // The pane context menu deliberately creates a new window, so use it only
  // for the first launch to keep pane-wide queries unambiguous.
  const explorerWindow = within(input.pane)
    .queryAllByText("Explorer")
    .map((element) => element.closest<HTMLElement>(".window"))
    .find((windowRoot) => windowRoot !== null);
  if (explorerWindow) {
    await interact(() => {
      fireEvent.pointerDown(explorerWindow);
    });
  } else {
    await openExplorer(input.pane);
  }
  await waitForCondition(
    () => getExplorerSidebarItemsByName(input.pane, "Contacts").length > 0,
    "Explorer did not materialize the personal Contacts container.",
    SELF_CONTACT_TIMEOUT_MS,
  );
  await selectContainerAndWaitForItemTable(input.pane, "Contacts");
  let userIdContactShown = false;
  await waitForCondition(
    () => {
      const table = within(input.pane).queryByRole("table", {
        name: "Items in Contacts",
      });
      // A recovered device replaces its local Contacts with the identity's
      // existing one, and the selection follows it (#2393). The tree can
      // reload through an empty state first, so the table may vanish briefly:
      // read it only in the snapshot that satisfies this condition.
      if (!table) return false;
      userIdContactShown =
        within(table).queryByRole("button", { name: input.userId }) !== null;
      const selfButtons = within(table).queryAllByRole("button", {
        name: "You",
      });
      return (
        selfButtons.length === 1 &&
        (input.expectedLocalIds === undefined ||
          input.expectedLocalIds.includes(
            selfButtons[0]?.getAttribute("data-document-local-id") ?? null,
          ))
      );
    },
    "Explorer did not preserve the current identity's You contact.",
    SELF_CONTACT_TIMEOUT_MS,
  );
  expect(userIdContactShown).toBe(false);
}

afterEach(async () => {
  cleanup();
  globalThis.localStorage.clear();
  await resetMockServer();
}, MOCK_SERVER_RESET_TIMEOUT_MS);

test.each([0, 40])(
  "a recovered peer shares a newly created local organization name and preserves the You label (%dms responses)",
  async (responseDelayMs) => {
    useTestApiAppHandlers({ responseDelayMs });
    const view = renderDualPane({ autoProvisionRight: false });
    const primaryPane = getPaneRoot(view, "left");
    const secondaryPane = getPaneRoot(view, "right");

    await waitForSinglePaneProvisioning(primaryPane);
    await waitForPersonalBootstrap();
    const primaryUserId = getPaneUserId(primaryPane);
    await expectAppRuntimeSettled();
    await expectSingleYouContact({ pane: primaryPane, userId: primaryUserId });
    const primarySelfIdentity = await readPaneExplorerDocumentIdentity(
      primaryPane,
      "You",
      { containerName: "Contacts" },
    );
    const primarySelfDocumentId = primarySelfIdentity.documentId;
    invariant(
      primarySelfDocumentId,
      "Primary self contact did not acquire a remote identity.",
    );

    const recoveryKey = await downloadPaneRecoveryKey(primaryPane);
    await generatePaneKeyPairFromMenu(secondaryPane);
    await restorePaneRecoveryKey(secondaryPane, recoveryKey);
    await waitForCondition(
      () => getPaneUserId(secondaryPane) === primaryUserId,
      "Secondary pane did not restore the primary identity.",
      20_000,
    );
    await waitForCondition(
      () => getPaneStatusValue(secondaryPane, "Web Socket") === "connected",
      "Secondary pane websocket did not reconnect after identity recovery.",
      20_000,
    );
    await expectAppRuntimeSettled();
    // One row for the one self-contact document. Both panes derive the same
    // deterministic local id from the shared signing fingerprint, and the
    // recovered pane adopts the primary's remote document onto a pending row
    // with it. A restored device derives the Contacts folder's slot only once
    // its keys arrive, so discovery can read the document first: the one row
    // is then the document's own. Never a second row.
    await expectSingleYouContact({
      expectedLocalIds: [primarySelfIdentity.localId, primarySelfDocumentId],
      pane: secondaryPane,
      userId: primaryUserId,
    });
    const secondarySelfIdentity = await readPaneExplorerDocumentIdentity(
      secondaryPane,
      "You",
      { containerName: "Contacts", expectedDocumentId: primarySelfDocumentId },
    );
    expect(secondarySelfIdentity.documentId).toBe(primarySelfDocumentId);

    await openOrgManager(primaryPane);
    await openOrgManager(secondaryPane);
    await waitForCondition(
      () =>
        [primaryPane, secondaryPane].every(
          (pane) =>
            within(pane)
              .queryByRole("combobox", { name: "Organizations" })
              ?.textContent?.includes(
                DEFAULT_PERSONAL_ORGANIZATION_PROFILE_NAME,
              ) === true,
        ),
      "Both sessions did not resolve the personal organization name.",
      20_000,
    );

    let primaryOrganizationCountBefore = 0;
    let primaryUntitledCountBefore = 0;
    await waitForCondition(
      () => {
        if (!ensureOrganizationOptionsOpen(primaryPane)) {
          return false;
        }
        primaryOrganizationCountBefore =
          organizationSwitcherOptions(primaryPane).length;
        primaryUntitledCountBefore = organizationSwitcherOptions(primaryPane, {
          name: "Untitled organization",
        }).length;
        return primaryOrganizationCountBefore > 0;
      },
      "Primary session did not load its initial organizations.",
      20_000,
    );
    await interact(() => {
      fireEvent.click(
        within(primaryPane).getByRole("combobox", {
          name: "Organizations",
        }),
      );
    });

    await createAdditionalOrganization(
      secondaryPane,
      REALTIME_ORGANIZATION_NAME,
    );
    await waitForCondition(
      () =>
        within(secondaryPane)
          .queryByRole("combobox", { name: "Organizations" })
          ?.textContent?.includes(REALTIME_ORGANIZATION_NAME) === true,
      "New organization did not become active in the recovered session.",
      20_000,
    );

    let primaryOrganizationCountAfter = 0;
    let primaryUntitledCountAfter = 0;
    await waitForCondition(
      () => {
        if (!ensureOrganizationOptionsOpen(primaryPane)) {
          return false;
        }
        const options = organizationSwitcherOptions(primaryPane);
        primaryOrganizationCountAfter = options.length;
        primaryUntitledCountAfter = organizationSwitcherOptions(primaryPane, {
          name: "Untitled organization",
        }).length;
        return (
          options.length > primaryOrganizationCountBefore &&
          within(primaryPane).queryByRole("option", {
            name: REALTIME_ORGANIZATION_NAME,
          }) !== null
        );
      },
      "Primary session did not materialize the new organization profile name.",
      20_000,
    );
    expect(primaryOrganizationCountAfter).toBeGreaterThan(
      primaryOrganizationCountBefore,
    );
    expect(primaryUntitledCountAfter).toBe(primaryUntitledCountBefore);
    await interact(() => {
      fireEvent.click(
        within(primaryPane).getByRole("combobox", {
          name: "Organizations",
        }),
      );
    });

    await expectAppRuntimeSettled();
    await expectSingleYouContact({ pane: primaryPane, userId: primaryUserId });
    await expectSingleYouContact({
      expectedLocalIds: [primarySelfIdentity.localId, primarySelfDocumentId],
      pane: secondaryPane,
      userId: primaryUserId,
    });
  },
  DUAL_PANE_ATTACHMENT_TEST_TIMEOUT_MS,
);
