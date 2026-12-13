import { isDocumentsAuthorityCurrent } from "@tearleads/app-domain/stores/documents/documentsAuthority";
import type {
  EngineClient,
  ResolvedUserIdentity,
  Tearleads,
} from "@tearleads/client-sdk";
import { toFingerprint } from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import { useEffect, useMemo, useRef } from "react";
import { useOptionalEngineHost } from "../../providers/engine/EngineProvider";
import { importEngineVerifiedUser } from "../../providers/engine/engineOrgQueries";
import { useTearleads } from "../../providers/sdk/TearleadsProvider";
import { useRuntimeScopedMemo } from "../../providers/sdk/useRuntimeScopedMemo";
import { useDocumentsAuthorityGeneration } from "../documents/useDocumentsAuthorityGeneration";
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

function useContactsRuntime(
  contactsContainerId: string | null,
  resolveTrashContainerForDocument: ContactsRuntime["resolveTrashContainerForDocument"],
): ContactsRuntime {
  const tearleads = useTearleads();
  const documentsRuntime = useRuntimeScopedMemo(
    () => tearleads.documents.workflowRuntime(contactsContainerId),
    [contactsContainerId, tearleads],
  );
  const documentLinks = useRuntimeScopedMemo(
    () => tearleads.containerContents.documentLinks(),
    [tearleads],
  );
  const documentQueries = useRuntimeScopedMemo(
    () => tearleads.containerContents.documentQueries(),
    [tearleads],
  );
  return useMemo(
    () =>
      createContactsRuntimeForContainer(
        tearleads,
        documentsRuntime,
        resolveTrashContainerForDocument,
        (note, targetContainerId) =>
          documentLinks
            .moveDocumentToContainer({
              expandNode: () => undefined,
              mergeDocumentSummary: () => undefined,
              note,
              replaceLinkedContainers: true,
              setLinkedContainerIdsForDocument: () => undefined,
              sourceContainerId: note.containerId,
              targetContainerId,
            })
            .then((result) => result.note),
        (localId) => documentQueries.loadDocumentSummary(localId),
      ),
    [
      documentLinks,
      documentQueries,
      documentsRuntime,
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
  const engineClient = useOptionalEngineHost()?.client ?? null;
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
          const imported = await importEngineVerifiedUser(activeEngine, {
            provenance: "link",
            userId,
          });
          if (tearleads.domainScope !== scope) return null;
          return {
            encapsulationKeyFingerprint: imported.encapsulationKeyFingerprint,
            encapsulationPublicKey: imported.encapsulationPublicKey,
            signingKeyFingerprint: imported.signingKeyFingerprint,
            signingPublicKey: imported.signingPublicKey,
            userId: imported.userId,
          };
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

export function createContactsRuntimeForContainer(
  tearleads: Tearleads,
  documentsRuntime: ContactsRuntime["documents"],
  resolveTrashContainerForDocument: ContactsRuntime["resolveTrashContainerForDocument"] = undefined,
  moveDocumentToTrash: ContactsRuntime["moveDocumentToTrash"] = () =>
    Promise.resolve(null),
  loadDocumentSummary: ContactsRuntime["loadDocumentSummary"] = (localId) =>
    tearleads.containerContents.documentQueries().loadDocumentSummary(localId),
): ContactsRuntime {
  return {
    documents: documentsRuntime,
    listPendingWrites: () =>
      tearleads.containerContents.documentQueries().listPendingWrites(),
    loadDocumentSummary,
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
): ContactsStore {
  return createContactsStore(runtime, tearleads);
}
