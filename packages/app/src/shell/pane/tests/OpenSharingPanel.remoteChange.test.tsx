import { afterEach, expect, test } from "bun:test";
import { revokeEngineOrganizationGrant } from "@tearleads/client-sdk/engine-workflows";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import {
  getExplorerSidebarItem,
  interact,
} from "../../../../test/helpers/dual-pane/dualPaneCore";
import {
  createChildContainer,
  openExplorer,
} from "../../../../test/helpers/dual-pane/dualPaneExplorerKit";
import { importPeerIntoRoster } from "../../../../test/helpers/dual-pane/dualPaneRosterKit";
import {
  createGroupAndAddPeer,
  openContainerInfoSharingTab,
  shareContainerWithGroup,
} from "../../../../test/helpers/dual-pane/dualPaneSharingKit";
import {
  API_ORIGIN,
  type Install,
  installConfig,
  openPairedInstalls,
  TIMEOUT,
  waitForCreatedAccount,
} from "../../../../test/helpers/identity/removedInstallKit";
import {
  listProxiedApiRequests,
  MOCK_SERVER_RESET_TIMEOUT_MS,
  useTestApiAppHandlers,
} from "../../../../test/helpers/msw/server";
import {
  renderLifecyclePane,
  waitForLifecycleSettled,
} from "../../../../test/helpers/pane/paneLifecycleTestUtils";
import {
  cleanupPaneTestEnvironment,
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS,
} from "../../../../test/helpers/pane/paneTestUtils";

afterEach(cleanupPaneTestEnvironment, MOCK_SERVER_RESET_TIMEOUT_MS);

const FOLDER = "Field Notes";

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

async function openSharing(install: Install, name = FOLDER): Promise<void> {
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
): Array<{ level: string; principal: string }> {
  const section = within(pane)
    .queryByRole("heading", { name: "Principal Grants" })
    ?.closest("section");
  return Array.from(section?.querySelectorAll("tbody tr") ?? [])
    .map((row) => Array.from(row.querySelectorAll("td")))
    .filter(([, rowKind]) => rowKind?.textContent === kind)
    .map(([principal, , level]) => ({
      level: level?.textContent ?? "",
      principal: principal?.textContent ?? "",
    }));
}

async function pickPermissionAndUpdate(
  pane: HTMLElement,
  nextLevel: "admin" | "read" | "write",
) {
  await interact(() => {
    fireEvent.click(within(pane).getByRole("combobox", { name: "Permission" }));
  });
  await interact(() => {
    fireEvent.click(
      screen.getByRole("option", { name: new RegExp(`^${nextLevel}$`, "i") }),
    );
  });
  const update = within(pane).getByRole("button", {
    name: "Update Permission",
  });
  await waitFor(() => expect(update.hasAttribute("disabled")).toBe(false));
  await interact(() => {
    fireEvent.click(update);
  });
}

/** The level of each person the open panel shows, without the Admins group. */
function shownLevels(install: Install): string[] {
  const section = within(install.pane)
    .queryByRole("heading", { name: "Principal Grants" })
    ?.closest("section");
  return Array.from(section?.querySelectorAll("tbody tr") ?? [])
    .map((row) => Array.from(row.querySelectorAll("td")))
    .filter(([, kind]) => kind?.textContent === "user")
    .map(([, , level]) => level?.textContent ?? "")
    .sort();
}

test(
  "open sharing panels follow what another device changes",
  async () => {
    useTestApiAppHandlers();
    const [alice, second] = await openPairedInstalls("alice", "second");
    const [carol, dave] = [
      renderLifecyclePane(
        installConfig("carol", false, { promptAccountName: false }),
      ),
      renderLifecyclePane(
        installConfig("dave", false, { promptAccountName: false }),
      ),
    ];
    for (const person of [carol, dave]) {
      await waitForCreatedAccount(person);
      await importPeerIntoRoster(alice.pane, userIdOf(person));
    }
    await openExplorer(alice.pane);
    await createChildContainer(alice.pane, FOLDER);
    await waitForLifecycleSettled();
    const { id: containerId } = folderOf(alice);
    const shareWith = (person: Install, level: "read" | "write") =>
      interact(async () => {
        const store = second.containerStore();
        await store.shareWithUser(containerId, userIdOf(person), level);
      });
    await shareWith(carol, "read");
    await shareWith(dave, "read");
    await waitForLifecycleSettled();
    await openSharing(alice);
    // The folder is not in the organization that Carol has active.
    await openExplorer(carol.pane);
    await openSharing(carol);
    const expectLevels = (...levels: string[]) =>
      waitFor(() => {
        expect(shownLevels(alice)).toEqual(levels);
        expect(shownLevels(carol)).toEqual(levels);
      }, TIMEOUT);
    await expectLevels("read", "read");
    await waitForLifecycleSettled();

    await shareWith(dave, "write");
    await expectLevels("read", "write");

    await interact(async () => {
      const client = second.engineClient();
      if (!client) throw new Error("Expected the second device's engine.");
      await revokeEngineOrganizationGrant({
        apiBaseUrl: API_ORIGIN,
        client,
        grant: { containerId, subjectId: userIdOf(dave), subjectType: "user" },
        tearleads: second.sdk(),
      });
    });
    await expectLevels("read");
  },
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS * 3,
);

const GROUP = "Editors";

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

    await openSharing(alice, FOLDER);
    const groupLevels = () =>
      grantRowsByKind(alice.pane, "group")
        .filter((row) => row.principal === GROUP)
        .map((row) => row.level);
    await waitFor(() => {
      expect(shownLevels(alice)).toEqual(["read"]);
      expect(groupLevels()).toEqual(["read"]);
    }, TIMEOUT);

    const beforeChanges = listProxiedApiRequests().length;
    // 1. Upgrade Carol read -> write via the row menu "Change Permission".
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
    await waitFor(() => expect(shownLevels(alice)).toEqual(["write"]), TIMEOUT);
    await waitForLifecycleSettled();

    // 2. Downgrade Carol write -> read via the User picker.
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
    await interact(() => fireEvent.click(carolOption));
    await pickPermissionAndUpdate(alice.pane, "read");
    await waitFor(() => expect(shownLevels(alice)).toEqual(["read"]), TIMEOUT);
    await waitForLifecycleSettled();

    // 3. Upgrade and downgrade Editors via the row menu "Change Permission".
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
      await waitFor(() => expect(groupLevels()).toEqual([nextLevel]), TIMEOUT);
      await waitForLifecycleSettled();
    }

    const changeRequests = listProxiedApiRequests().slice(beforeChanges);
    expect(
      changeRequests
        .filter(
          (request) =>
            request.method === "POST" &&
            new URL(request.url).pathname.endsWith("/share"),
        )
        .map((request) => request.status),
    ).toEqual([200, 200]);
    expect(
      changeRequests
        .filter(
          (request) =>
            request.method === "PUT" &&
            new URL(request.url).pathname.endsWith("/policy-commit"),
        )
        .map((request) => request.status),
    ).toEqual([200, 200]);

    // 4. On the organization root "/", built-in Admins is not editable.
    await openSharing(alice, "/");
    await waitFor(() => {
      expect(
        grantRowsByKind(alice.pane, "group").some(
          (row) => row.principal === "Admins" && row.level === "admin",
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
