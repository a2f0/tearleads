import { isDocumentsAuthorityCurrent } from "@tearleads/app-domain/stores/documents/documentsAuthority";
import type {
  EngineClient,
  ResolvedUserIdentity,
  Tearleads,
} from "@tearleads/client-sdk";
import { toFingerprint } from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import { useEffect, useMemo, useRef } from "react";
import {
  createEngineDocumentQueries,
  loadEngineDocumentSummary,
} from "../../providers/engine/engineDocumentQueries";
import { resolveEngineVerifiedIdentity } from "../../providers/engine/engineIdentityLinks";
import { withEngineWorkflowInfraOverlay } from "../../providers/engine/overlayEngineWorkflowInfra";
import { subscribeEngineSliceUpdates } from "../../providers/engine/useEngineSlice";
import { useIdentityEngineClient } from "../../providers/engine/useIdentityEngineClient";
import { useOptionalAppHostConfig } from "../../providers/host/AppHostConfigProvider";
import {
  useTearleads,
  useTearleadsRuntime,
} from "../../providers/sdk/TearleadsProvider";
import { useRuntimeScopedMemo } from "../../providers/sdk/useRuntimeScopedMemo";
import { getOrCreateEngineDocumentStore } from "../documents/engineDocumentStore";
import { useDocumentsAuthorityGeneration } from "../documents/useDocumentsAuthorityGeneration";
import { createEngineDocumentLinks } from "../explorer/engineDocumentLinks";
import {
  type ContactsRuntime,
  type ContactsStore,
  getOrCreateContactsStore,
} from "./contactStore";

async function getLocalUserIdentity(input: {
  encapsulationKeyPair: ReturnType<
    typeof useTearleads
  >["identity"]["encapsulationKeyPair"];
  rootIdentity: ReturnType<typeof useTearleads>["identity"]["rootIdentity"];
  signingFingerprint: ReturnType<
    typeof useTearleads
  >["identity"]["signingFingerprint"];
  signingKeyPair: ReturnType<typeof useTearleads>["identity"]["signingKeyPair"];
  userId: string;
}): Promise<ResolvedUserIdentity | null> {
  const {
    encapsulationKeyPair,
    rootIdentity,
    signingFingerprint,
    signingKeyPair,
    userId,
  } = input;
  const signingPublicKey =
    signingKeyPair?.signingPublicKey ?? rootIdentity?.signingPublicKey ?? null;
  const encapsulationPublicKey =
    encapsulationKeyPair?.publicKey ??
    rootIdentity?.encapsulationPublicKey ??
    null;
  if (!encapsulationPublicKey || !signingPublicKey) {
    return null;
  }

  const [computedSigningFingerprint, encapsulationKeyFingerprint] =
    await Promise.all([
      toFingerprint(signingPublicKey),
      toFingerprint(encapsulationPublicKey),
    ]);
  if (signingFingerprint && signingFingerprint !== computedSigningFingerprint) {
    return null;
  }

  return {
    encapsulationKeyFingerprint,
    encapsulationPublicKey: bytesToBase64(encapsulationPublicKey),
    signingKeyFingerprint: computedSigningFingerprint,
    signingPublicKey: bytesToBase64(signingPublicKey),
    userId,
  };
}

export function useContactsStoreForContainer(
  contactsContainerId: string | null,
  resolveTrashContainerForDocument?: ContactsRuntime["resolveTrashContainerForDocument"],
): ContactsStore {
  const tearleads = useTearleads();
  const runtime = useContactsRuntime(
    contactsContainerId,
    resolveTrashContainerForDocument,
  );
  const runtimeRef = useRef(runtime);
  runtimeRef.current = runtime;
  const store = useContactsStore(
    runtime.documents.state.domainScope,
    runtime.documents.state.containerId,
    runtimeRef,
  );

  useEffect(() => {
    store.updateRuntime(runtime);
  }, [store, runtime]);

  // Bootstrap and Explorer also refresh this shared store, without removal
  // ports. Bind this consumer's ports and lifetime to its own action instead,
  // reading the latest runtime through a ref so non-authority runtime
  // snapshots do not rotate the returned store wrapper on every WS event.
  const authority = useDocumentsAuthorityGeneration();
  const removeContact = useMemo<ContactsStore["removeContact"]>(
    () => (contactId, operation) =>
      store.removeContact(contactId, {
        runtime: runtimeRef.current,
        // Trash provisioning can notify the runtime mid-removal; only an
        // authority change (including A -> B -> A) refuses this removal.
        isCurrent: () =>
          isDocumentsAuthorityCurrent(tearleads, authority) &&
          (operation?.isCurrent() ?? true),
        runWhenCurrent: operation?.runWhenCurrent,
      }),
    [authority, store, tearleads],
  );
  return useMemo(() => ({ ...store, removeContact }), [removeContact, store]);
}

function moveContactDocumentToTrashViaLinks(
  documentLinks: ReturnType<Tearleads["containerContents"]["documentLinks"]>,
  note: Parameters<ContactsRuntime["moveDocumentToTrash"]>[0],
  targetContainerId: string,
) {
  return documentLinks
    .moveDocumentToContainer({
      expandNode: () => undefined,
      mergeDocumentSummary: () => undefined,
      note,
      replaceLinkedContainers: true,
      setLinkedContainerIdsForDocument: () => undefined,
      sourceContainerId: note.containerId,
      targetContainerId,
    })
    .then((result) => result.note);
}

function useContactsRuntime(
  contactsContainerId: string | null,
  resolveTrashContainerForDocument: ContactsRuntime["resolveTrashContainerForDocument"],
): ContactsRuntime {
  const tearleads = useTearleads();
  const appData = useTearleadsRuntime();
  const engineClient = useIdentityEngineClient();
  const rawDocumentsRuntime = useRuntimeScopedMemo(
    () => tearleads.documents.workflowRuntime(contactsContainerId),
    [contactsContainerId, tearleads],
  );
  // Project Rust-engine dbStatus overlay onto the contacts documents runtime so
  // ContactsStore initialization and write guards unlock without legacy SQLite.
  const documentsRuntime = useMemo(
    () =>
      engineClient
        ? withEngineWorkflowInfraOverlay(rawDocumentsRuntime, appData.infra)
        : rawDocumentsRuntime,
    [appData.infra, engineClient, rawDocumentsRuntime],
  );
  const documentLinks = useRuntimeScopedMemo(
    () =>
      engineClient
        ? createEngineDocumentLinks(engineClient, tearleads, appData.infra)
        : tearleads.containerContents.documentLinks(),
    [appData.infra, engineClient, tearleads],
  );
  const documentQueries = useRuntimeScopedMemo(
    () =>
      engineClient
        ? createEngineDocumentQueries(
            engineClient,
            tearleads.containerContents.documentQueries(),
          )
        : tearleads.containerContents.documentQueries(),
    [engineClient, tearleads],
  );
  return useMemo(
    () =>
      createContactsRuntimeForContainer(
        tearleads,
        documentsRuntime,
        resolveTrashContainerForDocument,
        (note, targetContainerId) =>
          moveContactDocumentToTrashViaLinks(
            documentLinks,
            note,
            targetContainerId,
          ),
        (localId) => documentQueries.loadDocumentSummary(localId),
        engineClient,
      ),
    [
      documentLinks,
      documentQueries,
      documentsRuntime,
      engineClient,
      resolveTrashContainerForDocument,
      tearleads,
    ],
  );
}

function useContactsStore(
  domainScope: ContactsRuntime["documents"]["state"]["domainScope"],
  containerId: ContactsRuntime["documents"]["state"]["containerId"],
  runtimeRef: { readonly current: ContactsRuntime },
): ContactsStore {
  const tearleads = useTearleads();
  const engineClient = useIdentityEngineClient();
  const apiBaseUrl = useOptionalAppHostConfig()?.apiBaseUrl;
  const engineClientRef = useRef<EngineClient | null>(engineClient);
  engineClientRef.current = engineClient;
  const apiBaseUrlRef = useRef<string | undefined>(apiBaseUrl);
  apiBaseUrlRef.current = apiBaseUrl;
  return useMemo(
    () =>
      createContactsStore(
        runtimeRef.current,
        tearleads,
        engineClientRef,
        apiBaseUrlRef,
      ),
    // getOrCreateContactsStore keys its scoped singleton on (domainScope, containerId);
    // subsequent runtime updates flow through store.updateRuntime in useEffect.
    [containerId, domainScope, runtimeRef, tearleads],
  );
}

async function resolveVerifiedContactIdentity(input: {
  readonly apiBaseUrl: string | undefined;
  readonly activeEngine: EngineClient | null;
  readonly scope: Tearleads["domainScope"];
  readonly tearleads: Tearleads;
  readonly userId: string;
}) {
  const { activeEngine, apiBaseUrl, scope, tearleads, userId } = input;
  if (tearleads.domainScope !== scope) return null;
  if (!activeEngine) {
    const identity = await tearleads.userIdentities.resolveVerified(userId);
    return tearleads.domainScope === scope ? identity : null;
  }
  const resolved =
    userId === tearleads.session.userId
      ? await getLocalUserIdentity({
          encapsulationKeyPair: tearleads.identity.encapsulationKeyPair,
          rootIdentity: tearleads.identity.rootIdentity,
          signingFingerprint: tearleads.identity.signingFingerprint,
          signingKeyPair: tearleads.identity.signingKeyPair,
          userId,
        })
      : await resolveEngineVerifiedIdentity({
          apiBaseUrl,
          client: activeEngine,
          sdk: tearleads,
          userId,
        });
  return tearleads.domainScope === scope ? resolved : null;
}

function createContactsStore(
  runtime: ContactsRuntime,
  tearleads: Tearleads,
  engineClientRef?: { readonly current: EngineClient | null },
  apiBaseUrlRef?: { readonly current: string | undefined },
): ContactsStore {
  return getOrCreateContactsStore(
    runtime.documents.state.domainScope,
    runtime,
    {
      // The SDK reads whichever trust store is active, so the store's own
      // scope must be active before and after the lookup.
      resolveVerified: (userId, scope) =>
        resolveVerifiedContactIdentity({
          activeEngine: engineClientRef?.current ?? null,
          apiBaseUrl: apiBaseUrlRef?.current,
          scope,
          tearleads,
          userId,
        }),
      getLocalUserIdentity: (userId) =>
        getLocalUserIdentity({
          encapsulationKeyPair: tearleads.identity.encapsulationKeyPair,
          rootIdentity: tearleads.identity.rootIdentity,
          signingFingerprint: tearleads.identity.signingFingerprint,
          signingKeyPair: tearleads.identity.signingKeyPair,
          userId,
        }),
      logError: tearleads.logError,
    },
  );
}

function emitChangedContactsFromSlice(
  contacts: ReadonlyArray<{
    readonly containerId: string | null;
    readonly documentId: string | null;
    readonly firstName: string;
    readonly lastName: string;
    readonly localId: string;
    readonly nickname: string;
    readonly updatedAt: string;
  }>,
  fallbackContainerId: string | null,
  emittedSignatureByLocalId: Map<string, string>,
  listener: Parameters<
    NonNullable<ContactsRuntime["subscribeToPersistedDocuments"]>
  >[0],
): void {
  const activeIds = new Set<string>();
  for (const contact of contacts) {
    activeIds.add(contact.localId);
    const title =
      [contact.firstName, contact.lastName].filter(Boolean).join(" ") ||
      contact.nickname;
    const resolvedContainerId = contact.containerId ?? fallbackContainerId;
    const signature = [
      resolvedContainerId ?? "",
      contact.documentId ?? "",
      title,
      contact.updatedAt,
    ].join("\u0000");
    if (emittedSignatureByLocalId.get(contact.localId) === signature) continue;
    emittedSignatureByLocalId.set(contact.localId, signature);
    listener({
      containerId: resolvedContainerId,
      documentId: contact.documentId,
      documentKind: "contact",
      id: contact.localId,
      title,
      updatedAt: contact.updatedAt,
    });
  }
  for (const id of Array.from(emittedSignatureByLocalId.keys())) {
    if (!activeIds.has(id)) emittedSignatureByLocalId.delete(id);
  }
}

function createEngineContactsSliceSubscriber(
  engineClient: EngineClient,
  containerId: string | null,
): ContactsRuntime["subscribeToPersistedDocuments"] {
  return (listener) => {
    const emittedSignatureByLocalId = new Map<string, string>();
    return subscribeEngineSliceUpdates(
      engineClient,
      "contacts",
      (sliceState) => {
        emitChangedContactsFromSlice(
          sliceState.contacts,
          containerId,
          emittedSignatureByLocalId,
          listener,
        );
      },
      containerId ? { containerId } : undefined,
    );
  };
}

function createEngineContactsRuntime(input: {
  readonly documentsRuntime: ContactsRuntime["documents"];
  readonly engineClient: EngineClient;
  readonly loadDocumentSummary:
    | ContactsRuntime["loadDocumentSummary"]
    | undefined;
  readonly moveDocumentToTrash:
    | ContactsRuntime["moveDocumentToTrash"]
    | undefined;
  readonly resolveTrashContainerForDocument: ContactsRuntime["resolveTrashContainerForDocument"];
  readonly tearleads: Tearleads;
}): ContactsRuntime {
  const { documentsRuntime, engineClient, tearleads } = input;
  const engineQueries = createEngineDocumentQueries(
    engineClient,
    tearleads.containerContents.documentQueries(),
  );
  const engineLinks = createEngineDocumentLinks(
    engineClient,
    tearleads,
    documentsRuntime.infra,
  );
  const containerId = documentsRuntime.state.containerId;
  return {
    documents: documentsRuntime,
    engineClient,
    listPendingWrites: () => engineQueries.listPendingWrites(),
    loadDocumentSummary:
      input.loadDocumentSummary ??
      ((localId) => loadEngineDocumentSummary(engineClient, localId)),
    moveDocumentToTrash:
      input.moveDocumentToTrash ??
      ((note, targetContainerId) =>
        moveContactDocumentToTrashViaLinks(
          engineLinks,
          note,
          targetContainerId,
        )),
    openDocumentStore: (openInput) => {
      const openOptions = {
        ...openInput,
        containerId: openInput.containerId ?? containerId,
      };
      const store = getOrCreateEngineDocumentStore(
        engineClient,
        openInput.localId,
        documentsRuntime,
        openOptions,
      );
      store.joinOpen(openOptions);
      store.updateRuntime(documentsRuntime);
      void store.ensureInitialized();
      return store;
    },
    resolveTrashContainerForDocument: input.resolveTrashContainerForDocument,
    subscribeToPersistedDocuments: createEngineContactsSliceSubscriber(
      engineClient,
      containerId,
    ),
  };
}

export function createContactsRuntimeForContainer(
  tearleads: Tearleads,
  documentsRuntime: ContactsRuntime["documents"],
  resolveTrashContainerForDocument: ContactsRuntime["resolveTrashContainerForDocument"] = undefined,
  moveDocumentToTrash:
    | ContactsRuntime["moveDocumentToTrash"]
    | undefined = undefined,
  loadDocumentSummary:
    | ContactsRuntime["loadDocumentSummary"]
    | undefined = undefined,
  engineClient: EngineClient | null = null,
): ContactsRuntime {
  if (engineClient) {
    return createEngineContactsRuntime({
      documentsRuntime,
      engineClient,
      loadDocumentSummary,
      moveDocumentToTrash,
      resolveTrashContainerForDocument,
      tearleads,
    });
  }
  return {
    documents: documentsRuntime,
    engineClient: null,
    listPendingWrites: () =>
      tearleads.containerContents.documentQueries().listPendingWrites(),
    loadDocumentSummary:
      loadDocumentSummary ??
      ((localId) =>
        tearleads.containerContents
          .documentQueries()
          .loadDocumentSummary(localId)),
    moveDocumentToTrash: moveDocumentToTrash ?? (() => Promise.resolve(null)),
    openDocumentStore: (input) =>
      tearleads.documents.open(input, {
        workflowRuntime: documentsRuntime,
      }),
    resolveTrashContainerForDocument,
    subscribeToPersistedDocuments: (listener) =>
      tearleads.documents.subscribe(listener, {
        containerId: documentsRuntime.state.containerId,
      }),
  };
}

export function getOrCreateContactsStoreForRuntime(
  tearleads: Tearleads,
  runtime: ContactsRuntime,
  engineClient: EngineClient | null = runtime.engineClient ?? null,
): ContactsStore {
  return createContactsStore(
    runtime,
    tearleads,
    engineClient ? { current: engineClient } : undefined,
  );
}
