import { afterEach, expect, test } from "bun:test";
import type { EngineClient } from "@tearleads/client-sdk";
import { act, fireEvent, within } from "@testing-library/react";
import {
  DUAL_PANE_ATTACHMENT_TEST_TIMEOUT_MS,
  generatePaneKeyPairFromMenu,
  interact,
  openIdentityManagerForPane,
  waitForSinglePaneProvisioning,
} from "../../../../test/helpers/dual-pane/dualPaneCore";
import { openExplorer } from "../../../../test/helpers/dual-pane/dualPaneExplorerKit";
import {
  createPaneCustomContact,
  downloadPaneRecoveryKey,
  restorePaneRecoveryKey,
} from "../../../../test/helpers/dual-pane/dualPaneRecoveryKit";
import { listProxiedApiRequests } from "../../../../test/helpers/msw/proxiedApi";
import {
  MOCK_SERVER_RESET_TIMEOUT_MS,
  useTestApiAppHandlers,
} from "../../../../test/helpers/msw/server";
import { requestPath } from "../../../../test/helpers/pane/dualPaneRequestSummary";
import {
  CREATE_WITH_METADATA_PATH,
  contactsNodes,
} from "../../../../test/helpers/pane/paneContactsFolders";
import {
  renderLifecyclePane,
  unmountLifecyclePane,
  waitForLifecycleConnection,
  waitForLifecycleQuiet,
} from "../../../../test/helpers/pane/paneLifecycleTestUtils";
import {
  cleanupPaneTestEnvironment,
  createTestHostConfig,
  waitForPersistedPaneLocalIdentity,
} from "../../../../test/helpers/pane/paneTestUtils";
import { createPersistedPaneStorage } from "../../../../test/helpers/persistedPaneStorage";
import { waitForCondition } from "../../../../test/helpers/waitForCondition";

// A failure before the upload is let through must not leave it held into
// cleanup.
let releaseHeldUpload = () => {};
afterEach(async () => {
  releaseHeldUpload();
  await cleanupPaneTestEnvironment();
}, MOCK_SERVER_RESET_TIMEOUT_MS);

const CONTACTS_TIMEOUT_MS = 30_000;

async function registerPaneFromIdentityManager(pane: HTMLElement) {
  const identityManager = await openIdentityManagerForPane(pane);
  await interact(() => {
    fireEvent.click(
      within(identityManager).getByRole("button", { name: "Register" }),
    );
  });
  await waitForSinglePaneProvisioning(pane);
}

async function contactsDocumentCount(
  client: EngineClient | null,
  containerId: string,
): Promise<number> {
  if (!client) return 0;
  const res = await client.dispatch({
    method: "listAllDocuments",
    options: { containerId },
  });
  return res.kind === "allDocuments" ? res.result.documents.length : 0;
}

/** Every folder create since request `start`, as the API answered it. */
function folderCreatesSince(start: number) {
  return listProxiedApiRequests()
    .slice(start)
    .filter(
      (request) =>
        request.method === "POST" &&
        requestPath(request.url) === CREATE_WITH_METADATA_PATH,
    )
    .map((request) => ({
      refusedAsDuplicate:
        request.responseBody.includes('"systemSlotTaken":true') ||
        request.responseBody.includes("container_manifest_already_exists"),
      status: request.status,
      systemSlot: (
        JSON.parse(request.requestBody ?? "{}") as { systemSlot?: string }
      ).systemSlot,
    }));
}

test(
  "two installs that both found the account without Contacts end in one folder",
  async () => {
    // The first launch's upload is slow to reach the API, and the device
    // goes away with it in flight.
    let holdUploads = true;
    let heldUploads = 0;
    const held = Promise.withResolvers<void>();
    releaseHeldUpload = () => {
      holdUploads = false;
      held.resolve();
    };
    useTestApiAppHandlers({
      holdRequest: (request) => {
        if (
          !holdUploads ||
          request.method !== "POST" ||
          new URL(request.url).pathname !== CREATE_WITH_METADATA_PATH
        ) {
          return undefined;
        }
        heldUploads += 1;
        return held.promise;
      },
    });
    const start = listProxiedApiRequests().length;

    // A first launch makes Contacts before the account exists, on the slot
    // its root key gives, and the user adds a contact to it.
    const firstLaunchStorage = createPersistedPaneStorage();
    const firstLaunchNamespace = `first-launch-${crypto.randomUUID()}`;
    const firstLaunchConfig = createTestHostConfig({
      autoProvisionIdentity: false,
      localIdentityNamespace: firstLaunchNamespace,
    }).withOverrides(firstLaunchStorage.hostOverrides());
    const firstLaunch = renderLifecyclePane(firstLaunchConfig);
    await generatePaneKeyPairFromMenu(firstLaunch.pane);
    await waitForCondition(
      async () =>
        (await contactsNodes(firstLaunch.engineClient())).length === 1,
      "The first launch did not make its Contacts.",
      CONTACTS_TIMEOUT_MS,
    );
    const [offlineContacts] = await contactsNodes(firstLaunch.engineClient());
    if (!offlineContacts) throw new Error("The first launch has no Contacts.");
    await createPaneCustomContact(firstLaunch.pane, {
      firstName: "Ada",
      lastName: "Lovelace",
      nickname: "Ada",
    });
    expect(
      await contactsDocumentCount(
        firstLaunch.engineClient(),
        offlineContacts.id,
      ),
    ).toBe(2);

    // It registers, finds the new account without Contacts, and uploads its
    // copy: the same folder, moved to the slot every install uploads.
    await registerPaneFromIdentityManager(firstLaunch.pane);
    await waitForCondition(
      () => heldUploads > 0,
      "The first launch did not upload its Contacts.",
      CONTACTS_TIMEOUT_MS,
    );
    const uploadingList = await contactsNodes(firstLaunch.engineClient());
    const [uploading] = uploadingList;
    expect(uploadingList).toHaveLength(1);
    expect(uploading?.id).toBe(offlineContacts.id);
    expect(uploading?.systemSlot).not.toBe(offlineContacts.systemSlot);
    expect(
      await contactsDocumentCount(
        firstLaunch.engineClient(),
        offlineContacts.id,
      ),
    ).toBe(2);
    const recoveryKey = await downloadPaneRecoveryKey(firstLaunch.pane);
    await waitForPersistedPaneLocalIdentity(firstLaunchNamespace);
    firstLaunch.view.unmount();
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
    holdUploads = false;
    expect(folderCreatesSince(start)).toEqual([]);

    // A second install of the same account, restored from its recovery key.
    // It too finds the account without Contacts, and its upload gets through.
    const restored = renderLifecyclePane(
      createTestHostConfig({
        autoProvisionIdentity: false,
        localIdentityNamespace: `restored-${crypto.randomUUID()}`,
      }),
    );
    await generatePaneKeyPairFromMenu(restored.pane);
    await restorePaneRecoveryKey(restored.pane, recoveryKey);
    await waitForCondition(
      async () => {
        const contacts = await contactsNodes(restored.engineClient());
        return contacts.length === 1 && contacts[0]?.syncState === "synced";
      },
      "The restored install did not upload the account's Contacts.",
      CONTACTS_TIMEOUT_MS,
    );
    const [accountContacts] = await contactsNodes(restored.engineClient());
    if (!accountContacts) throw new Error("The account has no Contacts.");
    // Only now does the first launch's upload arrive.
    releaseHeldUpload();
    await waitForLifecycleQuiet();
    await unmountLifecyclePane(restored);

    // The first launch comes back and sends its upload again. Both installs
    // uploaded the one current slot, so the API took the first and refuses
    // the rest, and the copy joins the account's folder with what it holds.
    const reloaded = renderLifecyclePane(firstLaunchConfig);
    await waitForLifecycleConnection(reloaded.sdk(), 1, reloaded.engineClient);
    await openExplorer(reloaded.pane);
    await waitForCondition(
      async () => {
        const contacts = await contactsNodes(reloaded.engineClient());
        return contacts.length === 1 && contacts[0]?.id === accountContacts.id;
      },
      "The first launch did not end on the account's Contacts.",
      CONTACTS_TIMEOUT_MS,
    );
    await waitForLifecycleQuiet();

    // One folder reached the API, on a slot that is not the one the first
    // launch made its copy on. Every other upload named that same slot and
    // was refused: for the slot, or for the folder's id when both installs
    // derived the same one.
    const creates = folderCreatesSince(start);
    expect(creates.filter((create) => create.status === 200)).toHaveLength(1);
    expect(creates.length).toBeGreaterThan(1);
    expect(
      creates.filter(
        (create) =>
          create.status !== 200 &&
          (create.status !== 409 || !create.refusedAsDuplicate),
      ),
    ).toEqual([]);
    expect([...new Set(creates.map((create) => create.systemSlot))]).toEqual([
      accountContacts.systemSlot ?? undefined,
    ]);
    expect(accountContacts.systemSlot).not.toBe(offlineContacts.systemSlot);
    // The self contact is the account's one, and the first launch's own
    // contact came with the fold.
    expect(
      await contactsDocumentCount(reloaded.engineClient(), accountContacts.id),
    ).toBe(2);
    await unmountLifecyclePane(reloaded);
  },
  DUAL_PANE_ATTACHMENT_TEST_TIMEOUT_MS,
);
