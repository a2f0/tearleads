import { afterEach, expect, test } from "bun:test";
import { revokeEngineOrganizationGrant } from "@tearleads/client-sdk/engine-workflows";
import { fireEvent, waitFor, within } from "@testing-library/react";
import {
  getExplorerSidebarItem,
  interact,
} from "../../../../test/helpers/dual-pane/dualPaneCore";
import {
  createChildContainer,
  openExplorer,
} from "../../../../test/helpers/dual-pane/dualPaneExplorerKit";
import { importPeerIntoRoster } from "../../../../test/helpers/dual-pane/dualPaneRosterKit";
import { openContainerInfoSharingTab } from "../../../../test/helpers/dual-pane/dualPaneSharingKit";
import {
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
  API_ORIGIN,
  type Install,
  installConfig,
  openPairedInstalls,
  TIMEOUT,
  waitForCreatedAccount,
} from "../../../../test/helpers/removedInstallKit";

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

async function openSharing(install: Install): Promise<void> {
  const item = await waitFor(
    () => getExplorerSidebarItem(install.pane, FOLDER),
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
