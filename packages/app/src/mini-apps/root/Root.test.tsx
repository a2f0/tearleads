import { ROOT_TEST_ORGANIZATION } from "../../../test/helpers/root/rootConsoleFixtures";
import "../../../test/helpers/msw/server";
import { afterEach, expect, spyOn, test } from "bun:test";
import { fireEvent, waitFor, within } from "@testing-library/react";
import { cleanupIdentityManagerTestEnvironment } from "../../../test/helpers/identity/identityManagerTestRuntime";
import { MOCK_SERVER_RESET_TIMEOUT_MS } from "../../../test/helpers/msw/server";
import {
  clickRootToolbarButton,
  openRootReport,
  renderRootWithSession,
  rootToolbar,
} from "../../../test/helpers/root/renderRootConsole";
import { ROOT_TEST_IDENTITIES } from "../../../test/helpers/root/rootConsoleFixtures";

afterEach(async () => {
  await cleanupIdentityManagerTestEnvironment();
}, MOCK_SERVER_RESET_TIMEOUT_MS);

test("the root console refuses non-root sessions", async () => {
  const { restore, view } = await renderRootWithSession(false);
  try {
    await waitFor(() => {
      expect(
        view.getByText(/This identity is not a platform operator/),
      ).toBeTruthy();
    });
    expect(view.queryByRole("table", { name: "Identities" })).toBeNull();
    expect(view.container.querySelectorAll("main")).toHaveLength(0);
    expect(view.queryByRole("main")).toBeNull();
  } finally {
    restore();
  }
});

test("the root console lists identities and opens their detail", async () => {
  const { restore, view } = await renderRootWithSession(true);
  try {
    expect(view.container.querySelectorAll("main")).toHaveLength(0);
    expect(view.queryByRole("main")).toBeNull();
    fireEvent.click(view.getByRole("button", { name: "Identities" }));
    const table = await waitFor(() =>
      view.getByRole("table", { name: "Identities" }),
    );
    const [rootIdentity, memberIdentity] = ROOT_TEST_IDENTITIES;
    if (!rootIdentity || !memberIdentity) {
      throw new Error("Expected root test identities.");
    }
    const body = table.querySelector("tbody");
    if (!body) {
      throw new Error("Expected an identities table body.");
    }
    await waitFor(() => {
      expect(within(body).getAllByRole("row")).toHaveLength(2);
    });
    const rows = within(body).getAllByRole("row");
    expect(rows[0]?.textContent).toContain("Yes");
    expect(rows[1]?.textContent).toContain("No");

    fireEvent.click(
      within(table).getByTitle(memberIdentity.signingKeyFingerprint),
    );
    await waitFor(() => {
      expect(view.getByRole("group", { name: "Identity" })).toBeTruthy();
    });
    expect(
      view.getByRole("button", { name: "Copy signing key fingerprint" }),
    ).toBeTruthy();
    const chain = within(view.getByRole("group", { name: "Device chain" }));
    expect(chain.getByText("5 states")).toBeTruthy();
    expect(chain.getByText("2 active, 1 removed")).toBeTruthy();
    await waitFor(() => {
      expect(view.getByRole("table", { name: "Live sessions" })).toBeTruthy();
      expect(view.getByRole("table", { name: "Organizations" })).toBeTruthy();
    });
    expect(
      view.getByText(
        `${ROOT_TEST_ORGANIZATION.organization.organizationId} (default)`,
      ),
    ).toBeTruthy();
    expect(view.getByText("trialing")).toBeTruthy();
    expect(view.getByText("Not paused")).toBeTruthy();
    expect(view.getAllByText("203.0.113.7").length).toBeGreaterThanOrEqual(2);

    // Back, Refresh, and Audit activity are toolbar chrome, not view buttons.
    // The toolbar registration lags the view by a render, so Refresh can still
    // read "Refreshing..." when the detail is already on screen.
    await waitFor(() => {
      for (const name of ["Back", "Refresh", "Audit activity"]) {
        expect(view.getAllByRole("button", { name })).toEqual([
          rootToolbar(view).getByRole("button", { name }),
        ]);
      }
    });
    await clickRootToolbarButton(view, "Back");
    await waitFor(() => {
      expect(view.getByRole("table", { name: "Identities" })).toBeTruthy();
    });
  } finally {
    restore();
  }
});

test("identity search takes a user ID or fingerprint prefix and a root-only toggle", async () => {
  const { restore, view } = await renderRootWithSession(true);
  try {
    fireEvent.click(view.getByRole("button", { name: "Identities" }));
    const table = await waitFor(() =>
      view.getByRole("table", { name: "Identities" }),
    );
    const body = table.querySelector("tbody");
    if (!body) throw new Error("Expected an identities table body.");
    const rowCount = () => within(body).getAllByRole("row").length;
    await waitFor(() => expect(rowCount()).toBe(2));
    const [rootIdentity, memberIdentity] = ROOT_TEST_IDENTITIES;
    if (!rootIdentity || !memberIdentity) {
      throw new Error("Expected root test identities.");
    }
    const search = (value: string) => {
      fireEvent.change(
        view.getByRole("textbox", { name: "Search identities" }),
        {
          target: { value },
        },
      );
      fireEvent.click(view.getByRole("button", { name: "Search" }));
    };

    // A loading listing also renders one placeholder row, so each search
    // waits for the expected identities rather than for a row count.
    const expectOnly = async (expected: ReadonlyArray<string>) => {
      await waitFor(() => {
        for (const identity of ROOT_TEST_IDENTITIES) {
          const row = within(body).queryByTitle(identity.signingKeyFingerprint);
          expect(row === null).toBe(
            !expected.includes(identity.signingKeyFingerprint),
          );
        }
      });
    };

    // Too short to be a prefix: the listing stays put and a hint explains why.
    search("bbbb");
    expect(view.getByText(/at least 8 hex characters/)).toBeTruthy();
    expect(rowCount()).toBe(2);

    search(
      ` ${memberIdentity.signingKeyFingerprint.slice(0, 8).toUpperCase()} `,
    );
    await expectOnly([memberIdentity.signingKeyFingerprint]);
    expect(view.queryByText(/at least 8 hex characters/)).toBeNull();

    search(rootIdentity.userId);
    await expectOnly([rootIdentity.signingKeyFingerprint]);

    search("");
    await expectOnly([
      rootIdentity.signingKeyFingerprint,
      memberIdentity.signingKeyFingerprint,
    ]);
    fireEvent.click(view.getByRole("checkbox", { name: "Root only" }));
    await expectOnly([rootIdentity.signingKeyFingerprint]);
  } finally {
    restore();
  }
});

test("operators browse organizations, inspect invoices, and traverse both directions", async () => {
  const { restore, view } = await renderRootWithSession(true);
  try {
    fireEvent.click(view.getByRole("button", { name: "Organizations" }));
    const list = await view.findByRole("table", { name: "Organizations" });
    const organization = await within(list).findByText(
      ROOT_TEST_ORGANIZATION.organization.organizationId,
    );
    fireEvent.click(organization);
    const overview = await view.findByRole("group", { name: "Organization" });
    expect(
      within(overview).getByText(ROOT_TEST_ORGANIZATION.overview.adminGroupId),
    ).toBeTruthy();
    expect(within(overview).getByText("3 of 5 licensed")).toBeTruthy();
    expect(within(overview).getByText("Not started")).toBeTruthy();
    fireEvent.click(view.getByRole("tab", { name: "Billing" }));
    const billing = await view.findByRole("group", {
      name: "Organization billing",
    });
    expect(within(billing).getByText("cus_test")).toBeTruthy();
    expect(within(billing).getByText("Purge started")).toBeTruthy();
    expect(view.getByRole("group", { name: "Stripe billing" })).toBeTruthy();
    fireEvent.click(view.getByRole("tab", { name: "History" }));
    const history = view.getByText(/INVOICE_PAID/);
    fireEvent.click(history);
    expect(
      view.getByRole("group", { name: "Billing event event-test" }),
    ).toBeTruthy();
    expect(view.getByText(/60[.,]00/)).toBeTruthy();
    fireEvent.click(view.getByRole("tab", { name: "Identities" }));
    const roster = await view.findByRole("table", {
      name: "Organization identities",
    });
    const fingerprint = ROOT_TEST_IDENTITIES[1]?.signingKeyFingerprint;
    if (!fingerprint) throw new Error("Expected member fingerprint");
    expect(await within(roster).findByText(/^Paused /)).toBeTruthy();
    expect(within(roster).getByText("Yes")).toBeTruthy();
    fireEvent.click(
      await within(roster).findByRole("button", {
        name: `Open identity ${fingerprint}`,
      }),
    );
    await view.findByRole("group", { name: "Identity" });
    await clickRootToolbarButton(view, "Back");
    expect(
      view
        .getByRole("tab", { name: "Identities" })
        .getAttribute("aria-selected"),
    ).toBe("true");
    const refreshedRoster = await view.findByRole("table", {
      name: "Organization identities",
    });
    fireEvent.click(await within(refreshedRoster).findByTitle(fingerprint));
    await view.findByRole("group", { name: "Identity" });
    fireEvent.click(
      await view.findByText(
        `${ROOT_TEST_ORGANIZATION.organization.organizationId} (default)`,
      ),
    );
    await view.findByRole("group", { name: "Organization" });
  } finally {
    restore();
  }
});

test("organization search handles empty results and restores the directory", async () => {
  const { restore, view } = await renderRootWithSession(true);
  try {
    fireEvent.click(view.getByRole("button", { name: "Organizations" }));
    await view.findByText(ROOT_TEST_ORGANIZATION.organization.organizationId);
    const input = view.getByRole("textbox", { name: "Search organizations" });
    fireEvent.change(input, { target: { value: "missing" } });
    const form = input.closest("form");
    if (!form) throw new Error("Expected search form");
    fireEvent.submit(form);
    await view.findByText("No organizations found.");
    fireEvent.change(input, {
      target: { value: ROOT_TEST_ORGANIZATION.organization.organizationId },
    });
    fireEvent.submit(form);
    await view.findByText(ROOT_TEST_ORGANIZATION.organization.organizationId);
  } finally {
    restore();
  }
});

test("reports show usage by org, paginate, search, and open the shared usage tab", async () => {
  const { restore, view } = await renderRootWithSession(true);
  try {
    await openRootReport(view, "Data usage");
    const table = await view.findByRole("table", {
      name: "Data usage by organization",
    });
    await within(table).findByText("2.5 KB");
    expect(within(table).getByTitle("2,560 bytes")).toBeTruthy();
    fireEvent.click(await view.findByRole("button", { name: "Load more" }));
    await within(table).findByText("55555555-5555-4555-8555-555555555555");
    expect(within(table).getAllByText("0 B")).toHaveLength(3);
    expect(view.queryByRole("button", { name: "Load more" })).toBeNull();
    const search = view.getByRole("textbox", { name: "Search organizations" });
    fireEvent.change(search, { target: { value: "missing" } });
    const form = search.closest("form");
    if (!form) throw new Error("Expected search form");
    fireEvent.submit(form);
    await within(table).findByText("No organizations found.");
    fireEvent.change(search, {
      target: { value: ROOT_TEST_ORGANIZATION.organization.organizationId },
    });
    fireEvent.submit(form);
    fireEvent.click(
      await within(table).findByText(
        ROOT_TEST_ORGANIZATION.organization.organizationId,
      ),
    );
    const tab = view.getByRole("tab", { name: "Data Usage" });
    expect(tab.getAttribute("aria-selected")).toBe("true");
    const panel = view.getByRole("tabpanel", { name: "Data Usage" });
    await within(panel).findByText("2 documents, 4 updates");
    expect(within(panel).getByText("Folder details")).toBeTruthy();
    expect(within(panel).getByText("Notes and records")).toBeTruthy();
    expect(within(panel).getByText("2.5 KB")).toBeTruthy();
    fireEvent.keyDown(tab, { key: "Home" });
    expect(
      view.getByRole("tab", { name: "Overview" }).getAttribute("aria-selected"),
    ).toBe("true");
    await view.findByRole("group", { name: "Organization" });
    await clickRootToolbarButton(view, "Back");
    await view.findByRole("table", { name: "Data usage by organization" });
  } finally {
    restore();
  }
});

test("usage failures show an error and refresh can recover", async () => {
  const { restore, view, tearleads } = await renderRootWithSession(true);
  const usage = spyOn(tearleads.root, "loadOrganizationDataUsage");
  usage.mockResolvedValueOnce({
    ok: false,
    status: 500,
    message: "Usage temporarily unavailable",
  });
  try {
    fireEvent.click(view.getByRole("button", { name: "Organizations" }));
    fireEvent.click(
      await view.findByText(ROOT_TEST_ORGANIZATION.organization.organizationId),
    );
    fireEvent.click(view.getByRole("tab", { name: "Data Usage" }));
    await view.findByText("Usage temporarily unavailable");
    expect(view.queryByText("0 B")).toBeNull();
    await clickRootToolbarButton(view, "Refresh");
    await view.findByText("2.5 KB");
  } finally {
    usage.mockRestore();
    restore();
  }
});

for (const origin of ["Reports", "Organizations"] as const) {
  test(`organization identity drill-down returns to ${origin}`, async () => {
    const { restore, view } = await renderRootWithSession(true);
    const directory =
      origin === "Reports" ? "Data usage by organization" : "Organizations";
    try {
      if (origin === "Reports") await openRootReport(view, "Data usage");
      else fireEvent.click(view.getByRole("button", { name: origin }));
      const table = await view.findByRole("table", { name: directory });
      fireEvent.click(
        await within(table).findByText(
          ROOT_TEST_ORGANIZATION.organization.organizationId,
        ),
      );
      fireEvent.click(view.getByRole("tab", { name: "Identities" }));
      const roster = await view.findByRole("table", {
        name: "Organization identities",
      });
      const fingerprint = ROOT_TEST_IDENTITIES[1]?.signingKeyFingerprint;
      if (!fingerprint) throw new Error("Expected member fingerprint");
      fireEvent.click(
        await within(roster).findByRole("button", {
          name: `Open identity ${fingerprint}`,
        }),
      );
      await view.findByRole("group", { name: "Identity" });
      await clickRootToolbarButton(view, "Back");
      expect(
        view
          .getByRole("tab", { name: "Identities" })
          .getAttribute("aria-selected"),
      ).toBe("true");
      await view.findByRole("table", { name: "Organization identities" });
      await clickRootToolbarButton(view, "Back");
      await view.findByRole("table", { name: directory });
    } finally {
      restore();
    }
  });
}

test("the audit trail pages events, filters to a subject, and links to targets", async () => {
  const { restore, view } = await renderRootWithSession(true);
  const [operator, member] = ROOT_TEST_IDENTITIES;
  if (!operator || !member) throw new Error("Expected root test identities.");
  try {
    fireEvent.click(view.getByRole("button", { name: "Audit" }));
    const table = await view.findByRole("table", { name: "Audit events" });
    await within(table).findByText("Viewed identity");
    expect(within(table).getByText("API CLI")).toBeTruthy();
    expect(within(table).getByText("Granted root")).toBeTruthy();
    expect(within(table).queryByText("Listed identities")).toBeNull();
    fireEvent.click(view.getByRole("button", { name: "Load more" }));
    await within(table).findByText("Listed identities");
    expect(
      within(table).getByText(`fingerprint=${member.signingKeyFingerprint}`),
    ).toBeTruthy();

    const filter = view.getByRole("textbox", {
      name: "Filter by identity or organization ID",
    });
    fireEvent.change(filter, { target: { value: "2222" } });
    expect(
      view.getByText("Enter a full user or organization ID."),
    ).toBeTruthy();
    fireEvent.change(filter, { target: { value: member.userId } });
    await waitFor(() => {
      expect(within(table).queryByText("Granted root")).toBeNull();
    });
    expect(within(table).getByText("Viewed identity")).toBeTruthy();

    const filterValue = () =>
      (
        view.getByRole("textbox", {
          name: "Filter by identity or organization ID",
        }) as HTMLInputElement
      ).value;
    fireEvent.click(within(table).getByTitle(member.userId));
    await view.findByRole("group", { name: "Identity" });
    await clickRootToolbarButton(view, "Back");
    const returned = await view.findByRole("table", { name: "Audit events" });
    expect(filterValue()).toBe(member.userId);

    // Audit -> identity -> organization: Back still ends at the trail.
    fireEvent.click(within(returned).getByTitle(member.userId));
    const orgs = await view.findByRole("table", { name: "Organizations" });
    fireEvent.click(
      await within(orgs).findByTitle(member.defaultOrganizationId),
    );
    await view.findByRole("group", { name: "Organization" });
    await clickRootToolbarButton(view, "Back");
    const again = await view.findByRole("table", { name: "Audit events" });
    expect(filterValue()).toBe(member.userId);

    fireEvent.click(within(again).getByTitle(member.userId));
    await view.findByRole("group", { name: "Identity" });
    await clickRootToolbarButton(view, "Audit activity");
    const filtered = await view.findByRole("table", { name: "Audit events" });
    await within(filtered).findByText("Viewed identity");
    expect(filterValue()).toBe(member.userId);
  } finally {
    restore();
  }
});
