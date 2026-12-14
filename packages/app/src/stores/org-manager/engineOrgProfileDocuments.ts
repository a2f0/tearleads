import type { RosterProfileNames } from "@tearleads/app-domain/stores/org-manager/profileDocuments";
import {
  buildOrganizationProfileDocumentPatch,
  buildRosterProfileDocumentPatch,
  type ContainerNode,
  DEFAULT_PERSONAL_ORGANIZATION_PROFILE_NAME,
  deriveStableDocumentId,
  type EngineClient,
  getOrganizationProfileDocumentLocalId,
  getRosterProfileDocumentLocalId,
  ORGANIZATION_PROFILE_DOCUMENT_KIND,
  type OrganizationDirectoryUser,
  type Organizations,
  type StoredDocumentKind,
  type Tearleads,
  UnverifiedUserIdentityError,
} from "@tearleads/client-sdk";
import { ensureAuthenticatedEngineSyncSession } from "../../providers/engine/engineAuthSessionHelpers";
import {
  listEngineAllDocuments,
  loadEngineDocumentSummary,
} from "../../providers/engine/engineDocumentQueries";
import { resolveEngineVerifiedIdentity } from "../../providers/engine/engineIdentityLinks";
import {
  type EngineWorkflowInfraOverlay,
  withEngineWorkflowInfraOverlay,
} from "../../providers/engine/overlayEngineWorkflowInfra";
import {
  type EngineDocumentStore,
  getOrCreateEngineDocumentStore,
} from "../documents/engineDocumentStore";

const PROFILE_DOCUMENT_SYNC_TIMEOUT_MS = 15_000;

function presentRosterProfileNames(
  names: RosterProfileNames | undefined,
): Record<string, string> {
  const present: Record<string, string> = {};
  for (const [field, value] of Object.entries(names ?? {})) {
    const trimmed = typeof value === "string" ? value.trim() : "";
    if (trimmed.length > 0) {
      present[field] = trimmed;
    }
  }
  return present;
}

async function waitForEngineDocumentId(input: {
  readonly client: EngineClient;
  readonly containerId: string;
  readonly localId: string;
  readonly stillCurrent: () => boolean;
  readonly store: EngineDocumentStore;
}): Promise<string | null> {
  const { client, containerId, localId, stillCurrent, store } = input;
  const readNow = async (): Promise<string | null> => {
    const snapId = store.getSnapshot().documentId;
    if (snapId) return snapId;
    const summary = await loadEngineDocumentSummary(client, localId);
    return summary?.documentId ?? null;
  };
  const immediate = await readNow();
  if (immediate || !stillCurrent()) return immediate;

  await client
    .dispatch({ containerId, method: "syncNow" })
    .catch(() => undefined);
  const afterSync = await readNow();
  if (afterSync || !stillCurrent()) return afterSync;

  return new Promise<string | null>((resolve) => {
    let completed = false;
    let unsubscribeStore: (() => void) | null = null;
    let unsubscribeSlice: (() => void) | null = null;
    const finish = (documentId: string | null) => {
      if (completed) return;
      completed = true;
      clearTimeout(timeout);
      unsubscribeStore?.();
      unsubscribeSlice?.();
      resolve(documentId);
    };
    const check = () => {
      if (!stillCurrent()) {
        finish(null);
        return;
      }
      void readNow().then((docId) => {
        if (docId) finish(docId);
      });
    };
    const timeout = setTimeout(() => {
      finish(null);
    }, PROFILE_DOCUMENT_SYNC_TIMEOUT_MS);
    unsubscribeStore = store.subscribe(check);
    unsubscribeSlice = client.subscribe("explorer", check);
    check();
  });
}

async function resolveExistingProfileOwner(input: {
  readonly client: EngineClient;
  readonly containerId: string;
  readonly documentKind: StoredDocumentKind;
  readonly preferredLocalId: string;
}): Promise<
  | {
      readonly status: "existing";
      readonly localId: string;
      readonly documentId: string | null;
    }
  | { readonly status: "create"; readonly localId: string }
  | { readonly status: "conflict" }
> {
  const { client, containerId, documentKind, preferredLocalId } = input;
  const preferred = await loadEngineDocumentSummary(client, preferredLocalId);
  const targetDocumentId =
    preferred?.documentId ?? (await deriveStableDocumentId(preferredLocalId));

  if (preferred) {
    const preferredIdentity =
      preferred.documentId ?? (await deriveStableDocumentId(preferred.id));
    if (preferredIdentity === targetDocumentId) {
      if (preferred.documentKind !== documentKind) {
        return { status: "conflict" };
      }
      return {
        documentId: preferred.documentId,
        localId: preferred.id,
        status: "existing",
      };
    }
  }

  const allDocs = await listEngineAllDocuments(client, { containerId });
  const matching = allDocs.find((doc) => doc.documentId === targetDocumentId);
  if (matching) {
    if (matching.documentKind !== documentKind) {
      return { status: "conflict" };
    }
    return {
      documentId: matching.documentId,
      localId: matching.id,
      status: "existing",
    };
  }

  if (preferred) {
    return { status: "conflict" };
  }
  return { localId: preferredLocalId, status: "create" };
}

async function ensureEngineProfileDocument(input: {
  readonly apiBaseUrl: string;
  readonly client: EngineClient;
  readonly containerId: string;
  readonly documentKind: StoredDocumentKind;
  readonly fields: Record<string, string | undefined>;
  readonly infraOverlay: EngineWorkflowInfraOverlay;
  readonly preferredLocalId: string;
  readonly stillCurrent: () => boolean;
  readonly tearleads: Tearleads;
}): Promise<string | null> {
  const {
    apiBaseUrl,
    client,
    containerId,
    documentKind,
    fields,
    infraOverlay,
    preferredLocalId,
    stillCurrent,
    tearleads,
  } = input;
  if (!stillCurrent()) return null;

  await ensureAuthenticatedEngineSyncSession(client, apiBaseUrl, tearleads);
  if (!stillCurrent()) return null;

  const selected = await resolveExistingProfileOwner({
    client,
    containerId,
    documentKind,
    preferredLocalId,
  });
  if (selected.status === "conflict" || !stillCurrent()) return null;

  const runtime = withEngineWorkflowInfraOverlay(
    tearleads.documents.workflowRuntime(containerId),
    infraOverlay,
  );
  const store = getOrCreateEngineDocumentStore(
    client,
    selected.localId,
    runtime,
    {
      containerId,
      documentId: selected.status === "existing" ? selected.documentId : null,
      initialDocumentKind: documentKind,
      initialStructuredFields:
        selected.status === "create" ? fields : undefined,
    },
  );
  const release = store.retainSession();
  try {
    const initialized = await store.ensureInitialized();
    if (!initialized || !stillCurrent()) return null;
    if (store.getSnapshot().documentKind !== documentKind) return null;
    const documentId = await waitForEngineDocumentId({
      client,
      containerId,
      localId: selected.localId,
      stillCurrent,
      store,
    });
    return stillCurrent() ? documentId : null;
  } finally {
    release();
  }
}

export async function ensureEngineRosterProfileDocument(input: {
  readonly apiBaseUrl: string;
  readonly client: EngineClient;
  readonly ensureRosterProfileContainer: () => Promise<ContainerNode | null>;
  readonly infraOverlay: EngineWorkflowInfraOverlay;
  readonly names?: RosterProfileNames | undefined;
  readonly organizationId: string;
  readonly scopeActive: () => boolean;
  readonly selfUserId: string;
  readonly tearleads: Tearleads;
  readonly updateRosterEntry: Organizations["updateRosterEntry"];
  readonly user: OrganizationDirectoryUser;
}): Promise<OrganizationDirectoryUser | null> {
  const {
    apiBaseUrl,
    client,
    ensureRosterProfileContainer,
    infraOverlay,
    names,
    organizationId,
    scopeActive,
    selfUserId,
    tearleads,
    updateRosterEntry,
    user,
  } = input;
  if (user.profileDocumentId) {
    return user;
  }
  const container = await ensureRosterProfileContainer();
  if (!container?.id || !scopeActive()) {
    return null;
  }
  const identity = await resolveEngineVerifiedIdentity({
    apiBaseUrl,
    client,
    sdk: tearleads,
    userId: user.userId,
  });
  if (!scopeActive()) {
    return null;
  }
  if (!identity) {
    throw new UnverifiedUserIdentityError(user.userId);
  }
  const fields = {
    ...buildRosterProfileDocumentPatch({
      encapsulationPublicKey: identity.encapsulationPublicKey,
      isSelf: identity.userId === selfUserId,
      userId: identity.userId,
    }),
    ...presentRosterProfileNames(names),
  };
  const profileDocumentId = await ensureEngineProfileDocument({
    apiBaseUrl,
    client,
    containerId: container.id,
    documentKind: "contact",
    fields,
    infraOverlay,
    preferredLocalId: getRosterProfileDocumentLocalId({
      organizationId,
      userId: identity.userId,
    }),
    stillCurrent: scopeActive,
    tearleads,
  });
  if (!profileDocumentId || !scopeActive()) {
    return null;
  }
  return updateRosterEntry(user.userId, profileDocumentId);
}

export async function ensureEngineOrganizationProfileDocument(input: {
  readonly apiBaseUrl: string;
  readonly client: EngineClient;
  readonly ensureOrganizationMetadataContainer: () => Promise<ContainerNode | null>;
  readonly infraOverlay: EngineWorkflowInfraOverlay;
  readonly organizationId: string;
  readonly profileDocumentId: string | null;
  readonly scopeActive: () => boolean;
  readonly tearleads: Tearleads;
  readonly updateProfile: Organizations["updateProfile"];
}): Promise<string | null> {
  const {
    apiBaseUrl,
    client,
    ensureOrganizationMetadataContainer,
    infraOverlay,
    organizationId,
    profileDocumentId,
    scopeActive,
    tearleads,
    updateProfile,
  } = input;
  if (profileDocumentId) {
    return profileDocumentId;
  }
  const ensuredContainer = await ensureOrganizationMetadataContainer();
  if (!ensuredContainer?.id || !scopeActive()) {
    return null;
  }
  const nextProfileDocumentId = await ensureEngineProfileDocument({
    apiBaseUrl,
    client,
    containerId: ensuredContainer.id,
    documentKind: ORGANIZATION_PROFILE_DOCUMENT_KIND,
    fields: buildOrganizationProfileDocumentPatch({
      name: DEFAULT_PERSONAL_ORGANIZATION_PROFILE_NAME,
    }),
    infraOverlay,
    preferredLocalId: getOrganizationProfileDocumentLocalId({ organizationId }),
    stillCurrent: scopeActive,
    tearleads,
  });
  if (!nextProfileDocumentId || !scopeActive()) {
    return null;
  }
  const updated = await updateProfile(nextProfileDocumentId);
  return updated?.profileDocumentId ?? null;
}
