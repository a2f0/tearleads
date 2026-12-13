import type { UserSystemContainer } from "@tearleads/app-domain/stores/systemContainers";
import type {
  ContainerContentsStore,
  ContainerNode,
  EngineClient,
  Tearleads,
} from "@tearleads/client-sdk";
import { bytesToBase64 } from "@tearleads/encoding";
import {
  type EnsureSelfContactInput,
  getSelfContactLocalId,
} from "../../stores/contacts/contactStore";
import {
  createContactsRuntimeForContainer,
  getOrCreateContactsStoreForRuntime,
} from "../../stores/contacts/useContactsStoreForContainer";
import type { RuntimeSnapshot } from "../sdk/TearleadsProvider";
import { ensureSystemBootstrapContainer } from "./systemContainerBootstrap";

// The non-React core of system bootstrap: the provisioning run and its
// target-key derivation (the status machine is systemBootstrapMachine). Kept
// apart from the React provider so the hook/effect wiring in
// SystemBootstrapProvider stays legible and each file stays within budget;
// nothing here touches React.

export interface SystemBootstrapResult {
  readonly completed: boolean;
  readonly error?: unknown;
  readonly skipped?: boolean;
}

/**
 * How a provisioning run ended. "account-unknown" is a signed-in run that
 * made no Contacts because the account could not say whether it has one: its
 * listing failed, or a listed folder has no name yet. Nothing in the tree
 * changes when a listing fails, so the caller asks again after a pause;
 * "incomplete" waits for the device instead (a store not ready, or a self
 * contact still to be written).
 */
export type SystemBootstrapRunOutcome =
  | "complete"
  | "incomplete"
  | "account-unknown";

export interface SystemBootstrapRunInput {
  readonly appData: RuntimeSnapshot;
  readonly bootstrapContacts: boolean;
  readonly containerContentsStore: ContainerContentsStore;
  readonly engineClient?: EngineClient | null | undefined;
  readonly systemContainers: ReadonlyArray<UserSystemContainer>;
  readonly targetKey: string;
  readonly tearleads: Tearleads;
}

function getSelfContactInput(input: {
  readonly appData: RuntimeSnapshot;
  readonly includeRemoteIdentity: boolean;
}): EnsureSelfContactInput | null {
  const { appData, includeRemoteIdentity } = input;
  const signingFingerprint = appData.crypto.signingFingerprint;
  const localId = signingFingerprint
    ? getSelfContactLocalId(signingFingerprint)
    : null;
  const userId = includeRemoteIdentity ? appData.auth.userId : null;

  if (!localId && !userId) {
    return null;
  }

  return {
    deferRemoteSync: !includeRemoteIdentity,
    encapsulationPublicKey:
      includeRemoteIdentity && appData.crypto.encapsulationKeyPair
        ? bytesToBase64(appData.crypto.encapsulationKeyPair.publicKey)
        : null,
    localId,
    userId,
  };
}

function canBootstrapRemoteSelfContactIdentity(
  appData: RuntimeSnapshot,
  contactsContainer: ContainerNode,
): boolean {
  return (
    appData.auth.isAuthenticated &&
    typeof appData.auth.userId === "string" &&
    contactsContainer.syncState.status === "synced"
  );
}

async function ensureSelfContact(input: {
  readonly appData: RuntimeSnapshot;
  readonly contactsContainer: ContainerNode;
  readonly engineClient?: EngineClient | null | undefined;
  readonly tearleads: Tearleads;
}): Promise<boolean> {
  const selfContact = getSelfContactInput({
    appData: input.appData,
    includeRemoteIdentity: canBootstrapRemoteSelfContactIdentity(
      input.appData,
      input.contactsContainer,
    ),
  });
  if (!selfContact) {
    return false;
  }

  const rawDocumentsRuntime = input.tearleads.documents.workflowRuntime(
    input.contactsContainer.id,
  );
  const documentsRuntime =
    input.engineClient &&
    rawDocumentsRuntime.infra.dbStatus !== input.appData.infra.dbStatus
      ? {
          ...rawDocumentsRuntime,
          infra: {
            ...rawDocumentsRuntime.infra,
            dbStatus: input.appData.infra.dbStatus,
            execSql: input.appData.infra.execSql,
          },
        }
      : rawDocumentsRuntime;
  const contactsRuntime = createContactsRuntimeForContainer(
    input.tearleads,
    documentsRuntime,
    undefined,
    undefined,
    undefined,
    input.engineClient ?? null,
  );
  const contactsStore = getOrCreateContactsStoreForRuntime(
    input.tearleads,
    contactsRuntime,
    input.engineClient ?? null,
  );
  contactsStore.updateRuntime(contactsRuntime);
  return (await contactsStore.ensureSelfContact(selfContact)) !== null;
}

/**
 * Whether the session a run started in is still the SDK's. The run's input
 * is replaced on every runtime publication, so a listing awaited mid-run
 * outlives its input all the time; only a sign-out or a change of account,
 * organization or root makes what it then learns belong to another session.
 * The root matters because the run's listing is read against its children.
 * A host with no session object is a test double, and counts as unchanged.
 */
function sameSession(input: SystemBootstrapRunInput): boolean {
  const session = input.tearleads.session;
  const { auth } = input.appData;
  return (
    session === undefined ||
    (session.userId === (auth.userId ?? null) &&
      session.organizationId === (auth.organizationId ?? null) &&
      session.containerId === (input.appData.state.containerId ?? null))
  );
}

/**
 * Makes sure the device holds each system folder it creates device-first,
 * and reports the Contacts folder among them. `accountUnknown` says a
 * signed-in device made none because the account could not answer.
 */
async function ensureDeviceFirstContainers(
  input: SystemBootstrapRunInput,
): Promise<{
  readonly accountUnknown: boolean;
  readonly contactsContainer: ContainerNode | null;
}> {
  let contactsContainer: ContainerNode | null = null;
  let accountUnknown = false;

  for (const systemContainer of input.systemContainers) {
    if (systemContainer.kind === "contacts" && !input.bootstrapContacts) {
      continue;
    }
    if (systemContainer.provisionedAtOrganizationCreation) {
      // Born with the organization (provisioned server-side in the org creation
      // transaction), so it must NOT be created device-first: a second local
      // copy would carry the same per-user system slot as the server copy and
      // collide. It is hydrated post-auth by the dedicated root-lane pull in
      // SystemBootstrapProvider instead.
      continue;
    }
    const ensuredContainer = await ensureSystemBootstrapContainer({
      currentOrganizationId: input.appData.auth.organizationId,
      currentRootContainerId: input.appData.state.containerId,
      isAuthenticated: input.appData.auth.isAuthenticated,
      isCurrent: () => sameSession(input),
      logError: input.tearleads.logError,
      store: input.containerContentsStore,
      systemContainer,
    });
    if (ensuredContainer === "unknown") {
      accountUnknown = true;
    } else if (systemContainer.kind === "contacts") {
      contactsContainer = ensuredContainer;
    }
  }
  return { accountUnknown, contactsContainer };
}

export async function runSystemBootstrap(
  input: SystemBootstrapRunInput,
): Promise<SystemBootstrapRunOutcome> {
  const { accountUnknown, contactsContainer } =
    await ensureDeviceFirstContainers(input);
  if (!contactsContainer) {
    if (accountUnknown) return "account-unknown";
    return input.bootstrapContacts ? "incomplete" : "complete";
  }

  const hasSelfContact = await ensureSelfContact({
    appData: input.appData,
    contactsContainer,
    engineClient: input.engineClient,
    tearleads: input.tearleads,
  });
  if (accountUnknown) return "account-unknown";
  return hasSelfContact ? "complete" : "incomplete";
}

export function createSystemBootstrapTargetKey(input: {
  readonly appData: RuntimeSnapshot;
  readonly bootstrapContacts: boolean;
  readonly contactsContainer: ContainerNode | null;
  readonly systemContainers: ReadonlyArray<UserSystemContainer>;
}): string {
  return [
    input.appData.infra.dbId ?? "db",
    input.appData.crypto.signingFingerprint ?? "key",
    input.appData.state.containerId ?? "root",
    input.appData.auth.organizationId ?? "local-org",
    input.appData.auth.userId ?? "local-user",
    // Key on the contacts container identity plus only the distinction that
    // changes what bootstrap does: ensureSelfContact upgrades the self contact
    // with its remote identity once Contacts is fully synced. Treat local-only
    // and pending the same so a freshly promoted Contacts container does not
    // re-run bootstrap while its create intent is still converging.
    input.bootstrapContacts && input.contactsContainer
      ? `${input.contactsContainer.id}:${
          canBootstrapRemoteSelfContactIdentity(
            input.appData,
            input.contactsContainer,
          )
            ? "remote"
            : "local"
        }`
      : input.bootstrapContacts
        ? "missing-contacts"
        : "contacts-disabled",
    input.systemContainers
      .map(
        (systemContainer) =>
          `${systemContainer.systemSlot}:${systemContainer.icon ?? ""}`,
      )
      .join(","),
  ].join(":");
}
