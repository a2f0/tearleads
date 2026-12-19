import { afterEach, expect, test } from "bun:test";
import { fireEvent, waitFor, within } from "@testing-library/react";
import {
  DUAL_PANE_ATTACHMENT_TEST_TIMEOUT_MS,
  getPaneRoot,
  interact,
  renderSinglePane,
  waitForSinglePaneProvisioning,
} from "../../../../test/helpers/dual-pane/dualPaneCore";
import { openOrgManager } from "../../../../test/helpers/dual-pane/dualPaneSharingKit";
import {
  MOCK_SERVER_RESET_TIMEOUT_MS,
  useTestApiAppHandlers,
} from "../../../../test/helpers/msw/server";
import { cleanupPaneTestEnvironment } from "../../../../test/helpers/paneTestUtils";

const UNAVAILABLE = /Policy history hasn't synced yet/u;

afterEach(cleanupPaneTestEnvironment, MOCK_SERVER_RESET_TIMEOUT_MS);

async function openSection(pane: HTMLElement, name: string) {
  const [section] = within(pane).getAllByRole("button", { name });
  if (!section) throw new Error(`Expected the Org Manager ${name} section.`);
  await interact(() => {
    fireEvent.click(section);
  });
}

test(
  "a new account can read how its organization and groups were founded",
  async () => {
    useTestApiAppHandlers();
    const pane = getPaneRoot(renderSinglePane(), "left");
    await waitForSinglePaneProvisioning(pane);
    await openOrgManager(pane);

    await openSection(pane, "Organization");
    await waitFor(
      () => {
        for (const group of ["Admins", "Members"]) {
          expect(
            within(pane).getByText(`Group created: ${group}`),
          ).toBeTruthy();
        }
      },
      { timeout: 20_000 },
    );
    expect(within(pane).getByText("Version 1")).toBeTruthy();
    expect(within(pane).queryByText(UNAVAILABLE)).toBeNull();

    await openSection(pane, "Groups");
    const members = await within(pane).findByRole("button", {
      name: /Members/u,
    });
    await interact(() => {
      fireEvent.click(members);
    });
    await waitFor(
      () => {
        expect(within(pane).getByText("Version 1")).toBeTruthy();
      },
      { timeout: 20_000 },
    );
    expect(within(pane).queryByText(UNAVAILABLE)).toBeNull();
  },
  DUAL_PANE_ATTACHMENT_TEST_TIMEOUT_MS,
);
