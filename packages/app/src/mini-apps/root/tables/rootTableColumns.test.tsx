import "../../../../test/helpers/msw/server";
import { afterEach, expect, test } from "bun:test";
import { fireEvent, waitFor, within } from "@testing-library/react";
import { cleanupIdentityManagerTestEnvironment } from "../../../../test/helpers/identity/identityManagerTestRuntime";
import { MOCK_SERVER_RESET_TIMEOUT_MS } from "../../../../test/helpers/msw/server";
import { renderRootWithSession } from "../../../../test/helpers/root/renderRootConsole";

afterEach(async () => {
  globalThis.localStorage.clear();
  await cleanupIdentityManagerTestEnvironment();
}, MOCK_SERVER_RESET_TIMEOUT_MS);

function headingLabels(table: HTMLElement): string[] {
  return within(table)
    .getAllByRole("columnheader")
    .map(
      (heading) =>
        heading.querySelector(".mini-app-table-header-label")?.textContent ??
        heading.textContent ??
        "",
    );
}

test("the identities list hides Registered until its gear turns it on", async () => {
  const { restore, view } = await renderRootWithSession(true);
  try {
    fireEvent.click(view.getByRole("button", { name: "Identities" }));
    const table = await waitFor(() =>
      view.getByRole("table", { name: "Identities" }),
    );
    expect(table.closest(".mini-app-table-frame--compact")).not.toBeNull();
    expect(headingLabels(table)).toEqual([
      "Signing Key",
      "User ID",
      "Last Active",
      "Root",
    ]);

    fireEvent.click(within(table).getByRole("button", { name: "Columns" }));
    fireEvent.click(view.getByRole("checkbox", { name: "Registered Off" }));

    await waitFor(() => {
      expect(headingLabels(table)).toEqual([
        "Signing Key",
        "User ID",
        "Registered",
        "Last Active",
        "Root",
      ]);
    });
    expect(
      JSON.parse(
        globalThis.localStorage.getItem(
          "tearleads.root.identities:hidden-columns",
        ) ?? "",
      ),
    ).toEqual([]);
  } finally {
    restore();
  }
});
