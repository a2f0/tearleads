import { afterEach, expect, test } from "bun:test";
import { fireEvent, waitFor, within } from "@testing-library/react";
import invariant from "invariant";
import {
  getExplorerSidebarItemsByName,
  interact,
  openIdentityManagerForPane,
} from "../../../../test/helpers/dual-pane/dualPaneCore";
import {
  createChildContainer,
  createNoteInContainer,
  openExplorer,
} from "../../../../test/helpers/dual-pane/dualPaneExplorerKit";
import {
  MOCK_SERVER_RESET_TIMEOUT_MS,
  useTestApiAppHandlers,
} from "../../../../test/helpers/msw/server";
import {
  renderLifecyclePane,
  unmountLifecyclePane,
  waitForLifecycleQuiet,
} from "../../../../test/helpers/paneLifecycleTestUtils";
import { cleanupPaneTestEnvironment } from "../../../../test/helpers/paneTestUtils";
import { renderPersistedLifecyclePane } from "../../../../test/helpers/persistedLifecyclePane";
import {
  type Install,
  signedIn,
  TIMEOUT,
} from "../../../../test/helpers/removedInstallKit";
import { createWasmPersistedPaneStorage } from "../../../../test/helpers/wasmPersistedPaneStorage";
import type { AppHostConfig } from "../../../host/AppHostConfig";
import { exportLocalBackupViaEngineClient } from "../../../providers/db/engineBackupStreaming";

afterEach(cleanupPaneTestEnvironment, MOCK_SERVER_RESET_TIMEOUT_MS);

type Storage = ReturnType<typeof createWasmPersistedPaneStorage>;

const NOTE = "My restored note";
const ON_A_NEW_FOLDER = /Until you sign in, Explorer opens on a new, empty/;

/** An account with a folder and a note in it, and a backup of its device. */
async function backUpAnAccount() {
  const { hostConfig, install } = await renderPersistedLifecyclePane("backup");
  const rootId = install.sdk().session.documentContainerId;
  await openExplorer(install.pane);
  await createChildContainer(install.pane, "Plans");
  await createNoteInContainer(install.pane, "Plans", NOTE);
  await waitForLifecycleQuiet();
  const engine = install.engineClient();
  invariant(engine && rootId, "Expected an account.");
  const { bytes } = await exportLocalBackupViaEngineClient(engine, {
    databaseId: null,
    signingFingerprint: install.sdk().identity.signingFingerprint ?? "",
  });
  await unmountLifecyclePane(install);
  return { bytes, hostConfig, rootId };
}

async function start(config: AppHostConfig): Promise<Install> {
  const install = renderLifecyclePane(config);
  await waitFor(() => expect(install.engineClient()).toBeTruthy(), TIMEOUT);
  return install;
}

/** The same identity on a device that has never signed in. */
async function newDevice(hostConfig: AppHostConfig) {
  for (const key of Object.keys(window.localStorage)) {
    if (key.startsWith("tearleads.local-session:")) {
      window.localStorage.removeItem(key);
    }
  }
  const storage = createWasmPersistedPaneStorage();
  const config = hostConfig.withOverrides(storage.hostOverrides());
  return { config, install: await start(config), storage };
}

async function restoreOnThePage(
  { pane }: Install,
  bytes: Uint8Array<ArrayBuffer>,
): Promise<void> {
  const page = within(pane);
  await interact(() => {
    fireEvent.click(page.getByRole("button", { name: "Menu" }));
  });
  const menu = document.body.querySelector<HTMLElement>(".menu");
  invariant(menu, "Expected the menu.");
  await interact(() => {
    fireEvent.click(
      within(menu).getByRole("button", { name: "Backup / Restore" }),
    );
  });
  fireEvent.click(await page.findByRole("tab", { name: "Restore" }));
  await interact(() => {
    fireEvent.change(page.getByLabelText("Backup Restore File"), {
      target: { files: [new File([bytes], "account.tbu")] },
    });
  });
  const restore = { name: "Restore Unencrypted Backup" };
  fireEvent.click(await page.findByRole("button", restore));
  await page.findByText(/Backup restored:/, undefined, TIMEOUT);
}

function foldersIn(storage: Storage, name: string) {
  return storage
    .execEngineSql(
      'SELECT "id", "parent_id" AS "parentId" FROM "containers" WHERE "display_name" = ?',
      [name],
    )
    .map(({ id, parentId }) => ({ id, parentId }));
}

/** The Contacts folders that hold a contact. */
function contactsInUse(storage: Storage): unknown[] {
  const inUse = storage
    .execEngineSql('SELECT "container_id" AS "id" FROM "contact_projection"')
    .map(({ id }) => id);
  return foldersIn(storage, "Contacts").filter(({ id }) => inUse.includes(id));
}

async function expectOneOfEach(install: Install): Promise<void> {
  await waitFor(() => {
    for (const name of ["/", "Contacts", "Plans", "Trash"]) {
      const shown = getExplorerSidebarItemsByName(install.pane, name);
      expect([name, shown.length]).toEqual([name, 1]);
    }
  }, TIMEOUT);
}

// The restore takes no root folder from the file, which could name somebody else's.
// The device makes a new one, until the sign-in tells it which one is the user's.
test("a device that restored a backup has one root and one Contacts after its first sign-in", async () => {
  let isOffline = false;
  useTestApiAppHandlers({
    holdRequest: () =>
      isOffline ? Promise.reject(new Error("no network")) : undefined,
  });
  const { bytes, hostConfig, rootId } = await backUpAnAccount();

  isOffline = true;
  const { config, install, storage } = await newDevice(hostConfig);
  await restoreOnThePage(install, bytes);
  expect(within(install.pane).queryByText(ON_A_NEW_FOLDER)).toBeTruthy();
  await unmountLifecyclePane(install);

  const restored = await start(config);
  await openExplorer(restored.pane);
  await waitFor(() => {
    expect(getExplorerSidebarItemsByName(restored.pane, "/")).toHaveLength(2);
    expect(getExplorerSidebarItemsByName(restored.pane, "Plans")).toHaveLength(
      1,
    );
    expect(foldersIn(storage, "Contacts")).toHaveLength(2);
  }, TIMEOUT);
  const parents = foldersIn(storage, "Contacts").map((it) => it.parentId);
  expect(new Set(parents).size).toBe(2);
  expect(parents).toContain(rootId);
  const [known] = foldersIn(storage, "Contacts").filter(
    ({ parentId }) => parentId === rootId,
  );
  invariant(known, "Expected the restored Contacts folder.");

  isOffline = false;
  const manager = await openIdentityManagerForPane(restored.pane);
  const signIn = await within(manager).findByRole(
    "button",
    { name: /^(Login|Add This Device)$/ },
    TIMEOUT,
  );
  await interact(() => {
    fireEvent.click(signIn);
  });
  await waitFor(() => expect(signedIn(restored)).toBe(true), TIMEOUT);
  await expectOneOfEach(restored);
  await waitForLifecycleQuiet();
  expect(restored.sdk().session.documentContainerId).toBe(rootId);
  expect(contactsInUse(storage)).toEqual([known]);
  expect(
    storage.execEngineSql('SELECT "code" FROM "security_incidents"'),
  ).toEqual([]);
  await unmountLifecyclePane(restored);

  // What the server has, on a device that knows nothing else.
  const second = await newDevice(hostConfig);
  await waitFor(() => expect(signedIn(second.install)).toBe(true), TIMEOUT);
  await openExplorer(second.install.pane);
  await expectOneOfEach(second.install);
  await waitForLifecycleQuiet();
  expect(foldersIn(second.storage, "Contacts")).toEqual([known]);
}, 180_000);
