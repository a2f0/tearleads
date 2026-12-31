import { afterEach, expect, test } from "bun:test";
import { act } from "@testing-library/react";
import invariant from "invariant";
import {
  DUAL_PANE_ATTACHMENT_TEST_TIMEOUT_MS,
  generatePaneKeyPairFromMenu,
  waitForSinglePaneProvisioning,
} from "../../../../test/helpers/dual-pane/dualPaneCore";
import { openExplorer } from "../../../../test/helpers/dual-pane/dualPaneExplorerKit";
import {
  downloadPaneRecoveryKey,
  restorePaneRecoveryKey,
} from "../../../../test/helpers/dual-pane/dualPaneRecoveryKit";
import { waitForPersonalBootstrap } from "../../../../test/helpers/identity/waitForPersonalBootstrap";
import { listProxiedApiRequests } from "../../../../test/helpers/msw/proxiedApi";
import {
  MOCK_SERVER_RESET_TIMEOUT_MS,
  useTestApiAppHandlers,
} from "../../../../test/helpers/msw/server";
import { requestPath } from "../../../../test/helpers/pane/dualPaneRequestSummary";
import {
  CREATE_WITH_METADATA_PATH,
  contactsNodes,
  isContactsNode,
  listVaultContainers,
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
  waitForPaneRuntimeToSettle,
  waitForPersistedPaneLocalIdentity,
} from "../../../../test/helpers/pane/paneTestUtils";
import { createPersistedPaneStorage } from "../../../../test/helpers/persistedPaneStorage";
import { waitForCondition } from "../../../../test/helpers/waitForCondition";

// A failure before the reload must not leave held listings into cleanup.
let releaseHeldListings = () => {};
afterEach(async () => {
  releaseHeldListings();
  await cleanupPaneTestEnvironment();
}, MOCK_SERVER_RESET_TIMEOUT_MS);

const PARENT_LANES_PATH = "/containers/parent-lanes/query";
const CONTACTS_FOLD_TIMEOUT_MS = 20_000;

function listsChildrenOf(body: string, parentId: string): boolean {
  const parsed: { lanes?: Array<{ parentId?: unknown }> } = JSON.parse(body);
  return parsed.lanes?.some((lane) => lane.parentId === parentId) ?? false;
}

test(
  "a device reloaded after its restore folded the root uses the account's Contacts without posting one",
  async () => {
    // While set, every listing of the account root's children waits, as a
    // reload right after the restore boot's root fold leaves that listing.
    let heldParentId: string | null = null;
    const heldListings = Promise.withResolvers<void>();
    releaseHeldListings = () => {
      heldParentId = null;
      heldListings.resolve();
    };
    useTestApiAppHandlers({
      holdRequest: (request) => {
        const parentId = heldParentId;
        if (
          parentId === null ||
          new URL(request.url).pathname !== PARENT_LANES_PATH
        ) {
          return undefined;
        }
        return request
          .clone()
          .text()
          .then((body) =>
            listsChildrenOf(body, parentId) ? heldListings.promise : undefined,
          );
      },
    });

    const account = renderLifecyclePane(
      createTestHostConfig({
        autoProvisionIdentity: true,
        localIdentityNamespace: `restore-account-${crypto.randomUUID()}`,
      }),
    );
    await waitForSinglePaneProvisioning(account.pane);
    await waitForPersonalBootstrap();
    await openExplorer(account.pane);
    await waitForCondition(
      async () => (await contactsNodes(account.engineClient())).length === 1,
      "The account did not create its Contacts.",
      CONTACTS_FOLD_TIMEOUT_MS,
    );
    const [accountContacts] = await contactsNodes(account.engineClient());
    const rootId = accountContacts?.parentId;
    if (!accountContacts || !rootId) {
      throw new Error("The account's Contacts has no parent.");
    }
    await waitForLifecycleQuiet();
    const recoveryKey = await downloadPaneRecoveryKey(account.pane);
    await unmountLifecyclePane(account);

    const storage = createPersistedPaneStorage();
    const namespace = `restore-device-${crypto.randomUUID()}`;
    const hostConfig = createTestHostConfig({
      autoProvisionIdentity: false,
      localIdentityNamespace: namespace,
    }).withOverrides(storage.hostOverrides());
    const restoring = renderLifecyclePane(hostConfig);
    await generatePaneKeyPairFromMenu(restoring.pane);
    await waitForCondition(
      async () => (await contactsNodes(restoring.engineClient())).length === 1,
      "The device did not make its own Contacts before the restore.",
      CONTACTS_FOLD_TIMEOUT_MS,
    );
    const start = listProxiedApiRequests().length;
    heldParentId = rootId;
    await restorePaneRecoveryKey(restoring.pane, recoveryKey);
    // The fold commits before the held listing, which the tree view waits on.
    await waitForCondition(
      async () => {
        const engine = restoring.engineClient();
        return (
          engine !== null &&
          (await listVaultContainers(engine)).some(
            (node) => node.parentId === null && node.id === rootId,
          )
        );
      },
      "The restore boot did not fold its own root into the account root.",
      CONTACTS_FOLD_TIMEOUT_MS,
    );
    await waitForPersistedPaneLocalIdentity(namespace);
    // Signed in, the device makes no Contacts of its own before that listing
    // can show the account's.
    const restoredEngine = restoring.engineClient();
    invariant(restoredEngine, "Expected the restore boot's engine client");
    expect(
      (await listVaultContainers(restoredEngine)).filter(isContactsNode),
    ).toEqual([]);

    // Reload before the held listing reaches the restore boot.
    restoring.view.unmount();
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
    releaseHeldListings();
    await waitForPaneRuntimeToSettle();

    const reloaded = renderLifecyclePane(hostConfig);
    await waitForLifecycleConnection(reloaded.sdk(), 1, reloaded.engineClient);
    await openExplorer(reloaded.pane);
    await waitForCondition(
      async () => {
        const contacts = await contactsNodes(reloaded.engineClient());
        return contacts.length === 1 && contacts[0]?.id === accountContacts.id;
      },
      "The reloaded device did not end on the account's Contacts.",
      CONTACTS_FOLD_TIMEOUT_MS,
    );
    await waitForLifecycleQuiet();

    const creates = listProxiedApiRequests()
      .slice(start)
      .filter(
        (request) =>
          request.method === "POST" &&
          requestPath(request.url) === CREATE_WITH_METADATA_PATH,
      )
      .map((request) => `${request.status} ${request.responseBody}`);
    expect(creates).toEqual([]);
    await unmountLifecyclePane(reloaded);
  },
  DUAL_PANE_ATTACHMENT_TEST_TIMEOUT_MS,
);
