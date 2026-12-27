import { afterEach, expect, test } from "bun:test";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import {
  getExplorerSidebarItem,
  interact,
} from "../../../../test/helpers/dual-pane/dualPaneCore";
import {
  createChildContainer,
  openExplorer,
} from "../../../../test/helpers/dual-pane/dualPaneExplorerKit";
import {
  createGroupAndAddPeer,
  openContainerInfoSharingTab,
  shareContainerWithGroup,
} from "../../../../test/helpers/dual-pane/dualPaneSharingKit";
import {
  listProxiedApiRequests,
  MOCK_SERVER_RESET_TIMEOUT_MS,
  useTestApiAppHandlers,
} from "../../../../test/helpers/msw/server";
import {
  renderLifecyclePane,
  waitForLifecycleSettled,
} from "../../../../test/helpers/paneLifecycleTestUtils";
import {
  cleanupPaneTestEnvironment,
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS,
} from "../../../../test/helpers/paneTestUtils";
import {
  type Install,
  installConfig,
  TIMEOUT,
  waitForCreatedAccount,
} from "../../../../test/helpers/removedInstallKit";

afterEach(cleanupPaneTestEnvironment, MOCK_SERVER_RESET_TIMEOUT_MS);

const FOLDER = "Field Notes";
const GROUP = "Editors";

function folderOf(install: Install) {
  const { nodes } = install.containerStore().getSnapshot();
  const folder = nodes.find(({ name }) => name === FOLDER);
  if (!folder) throw new Error("Expected the folder.");
  return folder;
}

function userIdOf(install: Install): string {
  const { userId } = install.sdk().session.snapshot;
  if (!userId) throw new Error("Expected an account.");
  return userId;
}

async function openSharing(install: Install, name: string): Promise<void> {
  const item = await waitFor(
    () => getExplorerSidebarItem(install.pane, name),
    TIMEOUT,
  );
  await interact(() => {
    fireEvent.contextMenu(item, { clientX: 200, clientY: 200 });
  });
  const menu = document.querySelector<HTMLElement>(".menu");
  if (!menu) throw new Error("Expected the folder's menu.");
  await interact(() => {
    fireEvent.click(within(menu).getByRole("button", { name: "Get Info" }));
  });
  await openContainerInfoSharingTab(install.pane);
}

function grantsSection(pane: HTMLElement): HTMLElement {
  const section = within(pane)
    .getByRole("heading", { name: "Principal Grants" })
    .closest("section");
  if (!(section instanceof HTMLElement)) {
    throw new Error("Expected Principal Grants section.");
  }
  return section;
}

function grantRowsByKind(
  pane: HTMLElement,
  kind: "group" | "user",
): Array<{ level: string; principal: string; source: string }> {
  const section = within(pane)
    .queryByRole("heading", { name: "Principal Grants" })
    ?.closest("section");
  return Array.from(section?.querySelectorAll("tbody tr") ?? [])
    .map((row) => Array.from(row.querySelectorAll("td")))
    .filter(([, rowKind]) => rowKind?.textContent === kind)
    .map(([principal, , level, source]) => ({
      level: level?.textContent ?? "",
      principal: principal?.textContent ?? "",
      source: source?.textContent ?? "",
    }));
}

async function pickPermissionAndUpdate(
  pane: HTMLElement,
  nextLevel: "admin" | "read" | "write",
) {
  const permission = within(pane).getByRole("combobox", { name: "Permission" });
  await interact(() => {
    fireEvent.click(permission);
  });
  const option = screen.getByRole("option", {
    name: new RegExp(`^${nextLevel}$`, "i"),
  });
  await interact(() => {
    fireEvent.click(option);
  });
  const update = within(pane).getByRole("button", {
    name: "Update Permission",
  });
  await waitFor(() => {
    expect(update.hasAttribute("disabled")).toBe(false);
  }, TIMEOUT);
  await interact(() => {
    fireEvent.click(update);
  });
}

test(
  "an admin can change a person's and a group's direct access level in the Sharing panel",
  async () => {
    useTestApiAppHandlers();
    const alice = renderLifecyclePane(
      installConfig("alice", false, { promptAccountName: false }),
    );
    const carol = renderLifecyclePane(
      installConfig("carol", false, { promptAccountName: false }),
    );
    await waitForCreatedAccount(alice);
    await waitForCreatedAccount(carol);
    await createGroupAndAddPeer(alice.pane, GROUP, userIdOf(carol));

    // Create a folder and share it with Carol at read, and with Editors at read.
    await openExplorer(alice.pane);
    await createChildContainer(alice.pane, FOLDER);
    await waitForLifecycleSettled();
    const { id: containerId } = folderOf(alice);
    await interact(async () => {
      await alice
        .containerStore()
        .shareWithUser(containerId, userIdOf(carol), "read");
    });
    await shareContainerWithGroup(alice.pane, FOLDER, GROUP, "read");
    await waitForLifecycleSettled();

    // Open Sharing on the folder and verify initial direct grants.
    await openSharing(alice, FOLDER);
    await waitFor(() => {
      expect(grantRowsByKind(alice.pane, "user").map((r) => r.level)).toEqual([
        "read",
      ]);
      expect(
        grantRowsByKind(alice.pane, "group")
          .filter((r) => r.principal === GROUP)
          .map((r) => r.level),
      ).toEqual(["read"]);
    }, TIMEOUT);

    const beforeChanges = listProxiedApiRequests().length;
    // 1. Upgrade Carol from read -> write via the row menu "Change Permission".
    const carolPrincipal = grantRowsByKind(alice.pane, "user")[0]?.principal;
    if (!carolPrincipal) throw new Error("Expected Carol's grant row.");
    await interact(() => {
      fireEvent.click(
        within(grantsSection(alice.pane)).getByRole("button", {
          name: `Actions for ${carolPrincipal}`,
        }),
      );
    });
    await interact(() => {
      fireEvent.click(
        screen.getByRole("button", { name: "Change Permission" }),
      );
    });
    await pickPermissionAndUpdate(alice.pane, "write");
    await waitFor(() => {
      expect(grantRowsByKind(alice.pane, "user").map((r) => r.level)).toEqual([
        "write",
      ]);
    }, TIMEOUT);
    await waitForLifecycleSettled();

    // 2. Downgrade Carol from write -> read via the User dropdown.
    await interact(() => {
      fireEvent.click(
        within(alice.pane).getByRole("combobox", { name: "User" }),
      );
    });
    const carolOption = Array.from(
      document.body.querySelectorAll('[role="option"]'),
    ).find((option) => option.getAttribute("data-value") === userIdOf(carol));
    if (!(carolOption instanceof HTMLElement)) {
      throw new Error("Expected Carol option in User picker.");
    }
    await interact(() => {
      fireEvent.click(carolOption);
    });
    await pickPermissionAndUpdate(alice.pane, "read");
    await waitFor(() => {
      expect(grantRowsByKind(alice.pane, "user").map((r) => r.level)).toEqual([
        "read",
      ]);
    }, TIMEOUT);
    await waitForLifecycleSettled();

    // 3. Upgrade Editors from read -> write and downgrade back to read via row menu.
    for (const nextLevel of ["write", "read"] as const) {
      await interact(() => {
        fireEvent.click(
          within(grantsSection(alice.pane)).getByRole("button", {
            name: `Actions for ${GROUP}`,
          }),
        );
      });
      await interact(() => {
        fireEvent.click(
          screen.getByRole("button", { name: "Change Permission" }),
        );
      });
      await pickPermissionAndUpdate(alice.pane, nextLevel);
      await waitFor(() => {
        expect(
          grantRowsByKind(alice.pane, "group")
            .filter((r) => r.principal === GROUP)
            .map((r) => r.level),
        ).toEqual([nextLevel]);
      }, TIMEOUT);
      await waitForLifecycleSettled();
    }

    // 4. On the organization root "/", built-in Admins is not editable and
    // does not appear in the Group picker.
    const changeRequests = listProxiedApiRequests().slice(beforeChanges);
    const shareStatuses = changeRequests
      .filter(
        (request) =>
          request.method === "POST" &&
          new URL(request.url).pathname.endsWith("/share"),
      )
      .map((request) => request.status);
    expect(shareStatuses).toEqual([200, 200]);
    const groupCommitStatuses = changeRequests
      .filter(
        (request) =>
          request.method === "PUT" &&
          new URL(request.url).pathname.endsWith("/policy-commit"),
      )
      .map((request) => request.status);
    expect(groupCommitStatuses).toEqual([200, 200]);

    await openSharing(alice, "/");
    await waitFor(() => {
      expect(
        grantRowsByKind(alice.pane, "group").some(
          (r) => r.principal === "Admins" && r.level === "admin",
        ),
      ).toBe(true);
    }, TIMEOUT);
    await interact(() => {
      fireEvent.click(
        within(grantsSection(alice.pane)).getByRole("button", {
          name: "Actions for Admins",
        }),
      );
    });
    expect(screen.getByRole("button", { name: "Open" })).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: "Change Permission" }),
    ).toBeNull();
    await interact(() => {
      fireEvent.click(
        within(alice.pane).getByRole("combobox", { name: "Group" }),
      );
    });
    const rootGroupLabels = Array.from(
      document.body.querySelectorAll(
        '[role="option"] .mini-app-select-menu-label',
      ),
    ).map((element) => element.textContent);
    expect(rootGroupLabels).not.toContain("Admins");
    expect(rootGroupLabels).toContain(GROUP);
  },
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS * 3,
);
