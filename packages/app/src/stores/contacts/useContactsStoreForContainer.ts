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
import { subscribeEngineSliceUpdates } from "../../providers/engine/useEngineSlice";
import { useIdentityEngineClient } from "../../providers/engine/useIdentityEngineClient";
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
      engineClient &&
      rawDocumentsRuntime.infra.dbStatus !== appData.infra.dbStatus
        ? {
            ...rawDocumentsRuntime,
            infra: {
              ...rawDocumentsRuntime.infra,
              dbStatus: appData.infra.dbStatus,
              execSql: appData.infra.execSql,
            },
          }
        : rawDocumentsRuntime,
    [
      appData.infra.dbStatus,
      appData.infra.execSql,
      engineClient,
      rawDocumentsRuntime,
    ],
  );
  const documentLinks = useRuntimeScopedMemo(
    () =>
      engineClient
        ? createEngineDocumentLinks(engineClient, tearleads)
        : tearleads.containerContents.documentLinks(),
    [engineClient, tearleads],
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
  const engineClientRef = useRef<EngineClient | null>(engineClient);
  engineClientRef.current = engineClient;
  return useMemo(
    () => createContactsStore(runtimeRef.current, tearleads, engineClientRef),
    // getOrCreateContactsStore keys its scoped singleton on (domainScope, containerId);
    // subsequent runtime updates flow through store.updateRuntime in useEffect.
    [containerId, domainScope, runtimeRef, tearleads],
  );
}

function createContactsStore(
  runtime: ContactsRuntime,
  tearleads: Tearleads,
  engineClientRef?: { readonly current: EngineClient | null },
): ContactsStore {
  return getOrCreateContactsStore(
    runtime.documents.state.domainScope,
    runtime,
    {
      // The SDK reads whichever trust store is active, so the store's own
      // scope must be active before and after the lookup.
      resolveVerified: async (userId, scope) => {
        if (tearleads.domainScope !== scope) return null;
        const activeEngine = engineClientRef?.current ?? null;
        if (activeEngine) {
          if (userId === tearleads.session.userId) {
            const own = await getLocalUserIdentity({
              encapsulationKeyPair: tearleads.identity.encapsulationKeyPair,
              rootIdentity: tearleads.identity.rootIdentity,
              signingFingerprint: tearleads.identity.signingFingerprint,
              signingKeyPair: tearleads.identity.signingKeyPair,
              userId,
            });
            return tearleads.domainScope === scope ? own : null;
          }
          // `resolveVerified` must only return keys established by a verified
          // out-of-band identity link or this device's own keys — never a
          // server fetch. Fail closed until the Rust engine exposes a
          // local-only verified-pin read query.
          return null;
        }
        const identity = await tearleads.userIdentities.resolveVerified(userId);
        return tearleads.domainScope === scope ? identity : null;
      },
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

function createEngineContactsRuntime(input: {
  readonly documentsRuntime: ContactsRuntime["documents"];
  readonly engineClient: EngineClient;
  readonly loadDocumentSummary:
    | ContactsRuntime["loadDocumentSummary"]
    | undefined;
  readonly moveDocumentToTrash: ContactsRuntime["moveDocumentToTrash"];
  readonly resolveTrashContainerForDocument: ContactsRuntime["resolveTrashContainerForDocument"];
  readonly tearleads: Tearleads;
}): ContactsRuntime {
  const { documentsRuntime, engineClient, tearleads } = input;
  const engineQueries = createEngineDocumentQueries(
    engineClient,
    tearleads.containerContents.documentQueries(),
  );
  const engineLinks = createEngineDocumentLinks(engineClient, tearleads);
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
    openDocumentStore: (openInput) =>
      getOrCreateEngineDocumentStore(
        engineClient,
        openInput.localId,
        documentsRuntime,
        { ...openInput, containerId: openInput.containerId ?? containerId },
      ),
    resolveTrashContainerForDocument: input.resolveTrashContainerForDocument,
    subscribeToPersistedDocuments: (listener) =>
      subscribeEngineSliceUpdates(
        engineClient,
        "contacts",
        (sliceState) => {
          for (const contact of sliceState.contacts) {
            listener({
              containerId: contact.containerId ?? containerId,
              documentId: contact.documentId,
              documentKind: "contact",
              id: contact.localId,
              title:
                [contact.firstName, contact.lastName]
                  .filter(Boolean)
                  .join(" ") || contact.nickname,
              updatedAt: contact.updatedAt,
            });
          }
        },
        containerId ? { containerId } : undefined,
      ),
  };
}

export function createContactsRuntimeForContainer(
  tearleads: Tearleads,
  documentsRuntime: ContactsRuntime["documents"],
  resolveTrashContainerForDocument: ContactsRuntime["resolveTrashContainerForDocument"] = undefined,
  moveDocumentToTrash: ContactsRuntime["moveDocumentToTrash"] = () =>
    Promise.resolve(null),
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
    moveDocumentToTrash,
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
