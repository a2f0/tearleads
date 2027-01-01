import { afterEach, expect, test } from "bun:test";
import { DEFAULT_PERSONAL_ORGANIZATION_PROFILE_NAME } from "@tearleads/client-sdk";
import { fireEvent, waitFor, within } from "@testing-library/react";
import {
  DUAL_PANE_ATTACHMENT_TEST_TIMEOUT_MS,
  getPaneRoot,
  getPaneUserId,
  interact,
  renderDualPane,
  waitForSinglePaneProvisioning,
} from "../../../../test/helpers/dual-pane/dualPaneCore";
import {
  openOrgManagerAndExpectOrganizationName,
  recoverSecondaryPaneFromPrimary,
} from "../../../../test/helpers/dual-pane/dualPaneScenarioKit";
import { openOrgManager } from "../../../../test/helpers/dual-pane/dualPaneSharingKit";
import {
  MOCK_SERVER_RESET_TIMEOUT_MS,
  useTestApiAppHandlers,
} from "../../../../test/helpers/msw/server";
import { cleanupPaneTestEnvironment } from "../../../../test/helpers/pane/paneTestUtils";
import { waitForCondition } from "../../../../test/helpers/waitForCondition";

const RENAMED_ORGANIZATION_NAME = "Renamed Organization";

async function openOrganizationSection(pane: HTMLElement) {
  await interact(() => {
    const section = within(pane).getAllByRole("button", {
      name: "Organization",
    })[0];
    if (!section) {
      throw new Error("Expected the org-manager Organization section.");
    }
    fireEvent.click(section);
  });
  await waitForCondition(
    () => {
      const input = within(pane).queryByLabelText("Organization name");
      return input instanceof HTMLInputElement && !input.disabled;
    },
    "Organization section did not load the organization profile editor.",
    20_000,
  );
}

async function renameOrganization(pane: HTMLElement, name: string) {
  const input = within(pane).getByLabelText("Organization name");
  await interact(() => {
    fireEvent.change(input, { target: { value: name } });
    fireEvent.blur(input);
  });
  await waitForCondition(
    () =>
      within(pane)
        .queryByRole("combobox", { name: "Organizations" })
        ?.textContent?.includes(name) === true,
    "Renamed organization did not surface in the original session's switcher.",
    20_000,
  );
}

afterEach(cleanupPaneTestEnvironment, MOCK_SERVER_RESET_TIMEOUT_MS);

test(
  "a recovered session resolves the organization name after the profile was opened on the original device",
  async () => {
    useTestApiAppHandlers();
    const view = renderDualPane({ autoProvisionRight: false });
    const primaryPane = getPaneRoot(view, "left");
    const secondaryPane = getPaneRoot(view, "right");

    await waitForSinglePaneProvisioning(primaryPane);
    const primaryUserId = getPaneUserId(primaryPane);

    // The original device visits the organization profile editor before the
    // recovery, which is what a user who has ever looked at (or renamed) their
    // organization has already done.
    await openOrgManager(primaryPane);
    await openOrganizationSection(primaryPane);
    await waitFor(() => {
      expect(
        within(primaryPane)
          .getByRole("combobox", { name: "Organizations" })
          .textContent?.includes(DEFAULT_PERSONAL_ORGANIZATION_PROFILE_NAME),
      ).toBe(true);
    });
    await renameOrganization(primaryPane, RENAMED_ORGANIZATION_NAME);

    await recoverSecondaryPaneFromPrimary({
      errorMessage: "Secondary pane did not restore the primary identity.",
      primaryPane,
      primaryUserId,
      secondaryPane,
    });

    await openOrgManagerAndExpectOrganizationName({
      errorMessage:
        "Recovered session did not resolve the organization name in the switcher.",
      organizationName: RENAMED_ORGANIZATION_NAME,
      pane: secondaryPane,
    });
  },
  DUAL_PANE_ATTACHMENT_TEST_TIMEOUT_MS,
);
