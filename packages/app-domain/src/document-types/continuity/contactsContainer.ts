import type { ContainerContentsStore, Tearleads } from "@tearleads/client-sdk";
import type { ContainerSystemSlot } from "@tearleads/validators/containerSystemSlot";
import { findUserSystemContainerNode } from "../../stores/explorer/ExplorerSystemContainers";
import {
  CONTACTS_CONTAINER_NAME,
  deriveUserSystemContainers,
  findUserSystemContainer,
  type UserSystemContainer,
} from "../../stores/systemContainers";

import { sleepWithAbort, throwIfAborted } from "../../utils/abortable";
import { captureContinuityScope } from "./continuityScope";

const STORE_READY_TIMEOUT_MS = 5_000;
const CONTAINER_WAIT_ABORT_MESSAGE = "Container contents wait was aborted.";

// Poll a container-contents store to readiness. openTree() hydrates from local
// SQLite asynchronously; ensureSystemContainer must run against a ready tree.
async function waitForStoreReady(
  store: {
    getSnapshot: () => { ready: boolean };
  },
  scope: ReturnType<typeof captureContinuityScope>,
  signal?: AbortSignal | undefined,
): Promise<void> {
  const deadline = Date.now() + STORE_READY_TIMEOUT_MS;
  while (Date.now() <= deadline) {
    throwIfAborted(signal, CONTAINER_WAIT_ABORT_MESSAGE);
    scope.assertCurrent();
    if (store.getSnapshot().ready) {
      return;
    }
    await sleepWithAbort(10, signal, CONTAINER_WAIT_ABORT_MESSAGE);
  }
  throwIfAborted(signal, CONTAINER_WAIT_ABORT_MESSAGE);
  scope.assertCurrent();
  throw new Error("Container contents store did not become ready.");
}

export async function continuityContactsDefinition(sdk: Tearleads) {
  // `userEncryptionSecretKeys` is ordered newest-first; `.at(-1)` is epoch 1.
  const epoch1UserEncryptionSecretKey =
    sdk.runtime.input().crypto.userEncryptionSecretKeys?.at(-1) ?? null;
  const signingPrivateKey =
    sdk.identity.signingKeyPair?.signingPrivateKey ?? null;
  if (!epoch1UserEncryptionSecretKey && !signingPrivateKey) {
    throw new Error(
      "create Contacts requires an enrolled user encryption key or signing key pair.",
    );
  }
  // Signed in, Contacts is uploaded, and an install uploads it only on the
  // slot the epoch-1 key gives. The signing key alone gives the earlier slot,
  // which is for a copy made before the account exists.
  if (!epoch1UserEncryptionSecretKey && sdk.session.isAuthenticated) {
    throw new Error(
      "create Contacts requires the enrolled user encryption key once signed in.",
    );
  }
  const systemContainers = await deriveUserSystemContainers({
    epoch1UserEncryptionSecretKey,
    signingPrivateKey,
    rootContainerId: sdk.session.containerId,
    organizationId: sdk.session.organizationId,
  });
  const contactsSystemContainer = findUserSystemContainer(
    systemContainers,
    "contacts",
  );
  if (!contactsSystemContainer) {
    throw new Error("Contacts system container definition is missing.");
  }
  return contactsSystemContainer;
}

/**
 * The SDK's container tree, hydrated for a headless host. openTree() does not
 * hydrate on its own; the app drives it via updateRuntime when the runtime
 * changes. Push the current runtime once, then refresh from the local root so
 * the store reports ready.
 */
export async function openReadyContainerTree(
  sdk: Tearleads,
  scope: ReturnType<typeof captureContinuityScope>,
  signal?: AbortSignal | undefined,
) {
  throwIfAborted(signal, CONTAINER_WAIT_ABORT_MESSAGE);
  scope.assertCurrent();
  const tree = sdk.containerContents.openTree();
  tree.updateRuntime(scope.runtime);
  await tree.refreshLocalContainers();
  await waitForStoreReady(tree, scope, signal);
  throwIfAborted(signal, CONTAINER_WAIT_ABORT_MESSAGE);
  scope.assertCurrent();
  return tree;
}

/**
 * The slot to ensure Contacts on: the slot of the folder the tree holds, or
 * the current slot when it holds none.
 *
 * A copy the device holds on its own on an earlier slot is moved to the
 * current one first. Ensuring it queues its upload, and an install uploads
 * Contacts only on the current slot: the API keeps one folder per slot, so a
 * folder uploaded on the earlier one sits beside the folder another install
 * uploads. The copy keeps its id and documents. One that cannot move because
 * the device also holds a copy on the current slot leaves that copy to be
 * ensured. Any other copy that cannot move is refused: it is never ensured
 * on the earlier slot.
 */
export async function resolveContinuityContactsSlot(input: {
  readonly allowLegacyPersonalContacts: boolean;
  readonly contactsSystemContainer: UserSystemContainer;
  readonly organizationId: string | null | undefined;
  readonly rootContainerId: string | null | undefined;
  readonly tree: Pick<
    ContainerContentsStore,
    "getSnapshot" | "reslotLocalSystemContainer"
  >;
}): Promise<ContainerSystemSlot> {
  const { contactsSystemContainer, tree } = input;
  const current = contactsSystemContainer.systemSlot;
  const held = findUserSystemContainerNode(
    tree.getSnapshot().nodes,
    contactsSystemContainer,
    input.organizationId,
    input.rootContainerId,
    { allowLegacyPersonalContacts: input.allowLegacyPersonalContacts },
  );
  const heldSlot = held?.systemSlot ?? current;
  if (!held || heldSlot === current || held.syncState.status !== "local-only") {
    return heldSlot;
  }
  const moved = await tree.reslotLocalSystemContainer(held.id, current);
  if (moved) return current;
  // It could not move. Beside another copy on the current slot, that copy
  // is the one to ensure.
  const holdsCurrent = tree
    .getSnapshot()
    .nodes.some(
      (node) => node.systemSlot === current && node.parentId === held.parentId,
    );
  if (holdsCurrent) return current;
  // Its create is already queued, or the tree was busy. Either way ensuring
  // it would upload the earlier slot, so the caller tries again later.
  throw new Error(
    "The Contacts folder on this device is not ready to sync yet. Try again in a moment.",
  );
}

// Use the same identity-scoped Contacts folder as the Contacts mini-app.
export async function ensureContactsContainer(sdk: Tearleads): Promise<string> {
  const scope = captureContinuityScope(sdk);
  const contactsSystemContainer = await continuityContactsDefinition(sdk);
  scope.assertCurrent();
  const tree = await openReadyContainerTree(sdk, scope);
  const auth = scope.runtime.auth;
  const isPersonalOrganization = auth.isAuthenticated
    ? auth.organizationId !== null &&
      auth.organizationId === auth.defaultOrganizationId
    : true;
  const contactsSlot = await resolveContinuityContactsSlot({
    allowLegacyPersonalContacts: isPersonalOrganization,
    contactsSystemContainer,
    organizationId: sdk.session.organizationId,
    rootContainerId: sdk.session.containerId,
    tree,
  });
  scope.assertCurrent();
  const contactsNode = await tree.ensureSystemContainer(
    contactsSlot,
    CONTACTS_CONTAINER_NAME,
    { icon: contactsSystemContainer.icon },
  );
  scope.assertCurrent();
  if (!contactsNode) {
    throw new Error("Failed to create the Contacts system container.");
  }
  return contactsNode.id;
}
