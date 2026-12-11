import type { Tearleads } from "@tearleads/client-sdk";
import { resolveActiveUserSystemContainerSlot } from "../../stores/explorer/ExplorerSystemContainers";
import {
  CONTACTS_CONTAINER_NAME,
  deriveUserSystemContainers,
  findUserSystemContainer,
} from "../../stores/systemContainers";

import { captureContinuityScope } from "./continuityScope";

const STORE_READY_TIMEOUT_MS = 5_000;

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw new DOMException(
      "Container contents wait was aborted.",
      "AbortError",
    );
  }
}

async function sleepOrAbort(
  ms: number,
  signal: AbortSignal | undefined,
): Promise<void> {
  throwIfAborted(signal);
  if (!signal) {
    await new Promise((resolve) => setTimeout(resolve, ms));
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(
        new DOMException("Container contents wait was aborted.", "AbortError"),
      );
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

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
    throwIfAborted(signal);
    scope.assertCurrent();
    if (store.getSnapshot().ready) {
      return;
    }
    await sleepOrAbort(10, signal);
  }
  throwIfAborted(signal);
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
  throwIfAborted(signal);
  scope.assertCurrent();
  const tree = sdk.containerContents.openTree();
  tree.updateRuntime(scope.runtime);
  await tree.refreshLocalContainers();
  await waitForStoreReady(tree, scope, signal);
  throwIfAborted(signal);
  scope.assertCurrent();
  return tree;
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
  const contactsSlot =
    resolveActiveUserSystemContainerSlot(
      tree.getSnapshot().nodes,
      contactsSystemContainer,
      sdk.session.organizationId,
      sdk.session.containerId,
      { allowLegacyPersonalContacts: isPersonalOrganization },
    ) ?? contactsSystemContainer.systemSlot;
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
