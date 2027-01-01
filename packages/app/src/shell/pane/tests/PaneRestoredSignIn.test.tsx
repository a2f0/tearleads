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
  type Install,
  signedIn,
  TIMEOUT,
} from "../../../../test/helpers/identity/removedInstallKit";
import {
  MOCK_SERVER_RESET_TIMEOUT_MS,
  useTestApiAppHandlers,
} from "../../../../test/helpers/msw/server";
import {
  renderLifecyclePane,
  unmountLifecyclePane,
  waitForLifecycleQuiet,
} from "../../../../test/helpers/pane/paneLifecycleTestUtils";
import { cleanupPaneTestEnvironment } from "../../../../test/helpers/pane/paneTestUtils";
import { renderPersistedLifecyclePane } from "../../../../test/helpers/pane/persistedLifecyclePane";
import { createWasmPersistedPaneStorage } from "../../../../test/helpers/wasmPersistedPaneStorage";
import type { AppHostConfig } from "../../../host/AppHostConfig";
import { exportLocalBackupViaEngineClient } from "../../../providers/db/engineBackupStreaming";

afterEach(cleanupPaneTestEnvironment, MOCK_SERVER_RESET_TIMEOUT_MS);

type Storage = ReturnType<typeof createWasmPersistedPaneStorage>;

const NOTE = "My restored note";
const ON_A_NEW_FOLDER = /Until you sign in, Explorer opens on a new, empty/;

/** An account with a folder and a note in it, and a backup of its device. */
async function backUpAnAccount(options?: { readonly dropRootProof?: boolean }) {
  const { hostConfig, install, storage } =
    await renderPersistedLifecyclePane("backup");
  const rootId = install.sdk().session.documentContainerId;
  await openExplorer(install.pane);
  await createChildContainer(install.pane, "Plans");
  await createNoteInContainer(install.pane, "Plans", NOTE);
  await waitForLifecycleQuiet();
  if (options?.dropRootProof) {
    storage.execEngineSql('DELETE FROM "personal_root_proofs"');
  }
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

/** The test API, over a network the test can cut. */
function useCuttableNetwork() {
  let isCut = false;
  useTestApiAppHandlers({
    holdRequest: () =>
      isCut ? Promise.reject(new Error("no network")) : undefined,
  });
  return {
    cut: () => {
      isCut = true;
    },
    restore: () => {
      isCut = false;
    },
  };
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

/**
 * Signs a device that holds the root key (with no local device keys yet) in
 * through Identity Manager, confirming "Add This Device" when prompted.
 */
async function signInAddingDevice(install: Install): Promise<void> {
  const manager = await openIdentityManagerForPane(install.pane);
  const first = await within(manager).findByRole(
    "button",
    { name: /^(Login|Add This Device)$/ },
    TIMEOUT,
  );
  const firstLabel = first.textContent?.trim();
  await interact(() => {
    fireEvent.click(first);
  });
  if (firstLabel === "Login") {
    const confirmAdd = await within(manager).findByRole(
      "button",
      { name: "Add This Device" },
      TIMEOUT,
    );
    await interact(() => {
      fireEvent.click(confirmAdd);
    });
  }
  await waitFor(() => expect(signedIn(install)).toBe(true), TIMEOUT);
}

/**
 * Signs a restored device in, and expects its one Contacts folder under the
 * account's root, with no security incident. Returns the folder.
 */
async function signInOntoAccountFolders(
  restored: Install,
  storage: Storage,
  rootId: string,
) {
  await signInAddingDevice(restored);
  await expectOneOfEach(restored);
  await waitForLifecycleQuiet();
  const [contacts] = foldersIn(storage, "Contacts");
  invariant(contacts, "Expected one Contacts folder.");
  expect(contacts.parentId).toBe(rootId);
  expect(restored.sdk().session.documentContainerId).toBe(rootId);
  expect(contactsInUse(storage)).toEqual([contacts]);
  expect(
    storage.execEngineSql('SELECT "code" FROM "security_incidents"'),
  ).toEqual([]);
  await unmountLifecyclePane(restored);
  return contacts;
}

// An honest backup carries the user's ML-DSA-87-signed root creation statement,
// so a new device with the user's recovery phrase verifies its personal root
// offline and opens Explorer directly on the restored folders before first sign-in.
test("a new device opens directly on restored folders before sign-in using the signed root proof", async () => {
  const network = useCuttableNetwork();
  const { bytes, hostConfig, rootId } = await backUpAnAccount();

  network.cut();
  const { config, install, storage } = await newDevice(hostConfig);
  await restoreOnThePage(install, bytes);
  expect(within(install.pane).queryByText(ON_A_NEW_FOLDER)).toBeNull();
  await unmountLifecyclePane(install);

  const restored = await start(config);
  await openExplorer(restored.pane);
  await expectOneOfEach(restored);
  expect(foldersIn(storage, "Contacts")).toHaveLength(1);
  const [known] = foldersIn(storage, "Contacts");
  invariant(known, "Expected the restored Contacts folder.");
  expect(known.parentId).toBe(rootId);

  network.restore();
  expect(await signInOntoAccountFolders(restored, storage, rootId)).toEqual(
    known,
  );

  // What the server has, on a device that knows nothing else: it refuses to
  // add itself silently until the user clicks "Add This Device".
  const second = await newDevice(hostConfig);
  await waitForLifecycleQuiet();
  expect(signedIn(second.install)).toBe(false);
  await signInAddingDevice(second.install);
  await openExplorer(second.install.pane);
  await expectOneOfEach(second.install);
  await waitForLifecycleQuiet();
  expect(foldersIn(second.storage, "Contacts")).toEqual([known]);
}, 180_000);

// An older backup without `personal_root_proofs` still warns and opens on a
// fresh local folder offline, then folds everything into the verified root once
// the user signs in.
test("an older backup without a root proof opens on a new folder and folds on sign-in", async () => {
  const network = useCuttableNetwork();
  const { bytes, hostConfig, rootId } = await backUpAnAccount({
    dropRootProof: true,
  });

  network.cut();
  const { config, install, storage } = await newDevice(hostConfig);
  await restoreOnThePage(install, bytes);
  expect(within(install.pane).getByText(ON_A_NEW_FOLDER)).toBeTruthy();
  await unmountLifecyclePane(install);

  const restored = await start(config);
  await openExplorer(restored.pane);
  await waitFor(() => {
    expect(foldersIn(storage, "Contacts")).toHaveLength(2);
  }, TIMEOUT);

  network.restore();
  await signInOntoAccountFolders(restored, storage, rootId);
}, 180_000);
