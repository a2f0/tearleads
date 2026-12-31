import "../../../test/helpers/msw/server";
import { afterEach, expect, test } from "bun:test";
import { fireEvent, waitFor, within } from "@testing-library/react";
import { cleanupIdentityManagerTestEnvironment } from "../../../test/helpers/identity/identityManagerTestRuntime";
import { MOCK_SERVER_RESET_TIMEOUT_MS } from "../../../test/helpers/msw/server";
import {
  clickRootToolbarButton,
  renderRootWithSession,
  rootToolbar,
} from "../../../test/helpers/root/renderRootConsole";
import { ROOT_TEST_IDENTITIES } from "../../../test/helpers/root/rootConsoleFixtures";

afterEach(async () => {
  await cleanupIdentityManagerTestEnvironment();
}, MOCK_SERVER_RESET_TIMEOUT_MS);

test("operators suspend and lift a member account but not a root one", async () => {
  const { restore, view } = await renderRootWithSession(true);
  try {
    const [rootIdentity, memberIdentity] = ROOT_TEST_IDENTITIES;
    if (!rootIdentity || !memberIdentity) {
      throw new Error("Expected root test identities.");
    }
    fireEvent.click(view.getByRole("button", { name: "Identities" }));
    const openIdentity = async (fingerprint: string) => {
      const table = await waitFor(() =>
        view.getByRole("table", { name: "Identities" }),
      );
      fireEvent.click(
        await waitFor(() => within(table).getByTitle(fingerprint)),
      );
      await waitFor(() => {
        expect(view.getByRole("group", { name: "Identity" })).toBeTruthy();
      });
    };

    await openIdentity(rootIdentity.signingKeyFingerprint);
    expect(
      rootToolbar(view).queryByRole("button", { name: "Suspend account" }),
    ).toBeNull();
    await clickRootToolbarButton(view, "Back");

    await openIdentity(memberIdentity.signingKeyFingerprint);
    fireEvent.click(
      await waitFor(() =>
        rootToolbar(view).getByRole("button", { name: "Suspend account" }),
      ),
    );
    const dialog = view.getByRole("dialog", { name: "Suspend account?" });
    expect(dialog.textContent).toContain(
      "signs the account out of every device",
    );
    fireEvent.click(within(dialog).getByRole("button", { name: "Suspend" }));

    await waitFor(() => {
      expect(
        rootToolbar(view).getByRole("button", { name: "Lift suspension" }),
      ).toBeTruthy();
    });
    expect(view.queryByRole("dialog")).toBeNull();
    const summary = view.getByRole("group", { name: "Identity" });
    expect(
      within(summary).getByText("Suspended").parentElement?.textContent,
    ).not.toContain("No");

    fireEvent.click(
      rootToolbar(view).getByRole("button", { name: "Lift suspension" }),
    );
    await waitFor(() => {
      expect(
        rootToolbar(view).getByRole("button", { name: "Suspend account" }),
      ).toBeTruthy();
    });
  } finally {
    restore();
  }
});
