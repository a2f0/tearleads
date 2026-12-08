import { expect, test } from "bun:test";
import { APP_DOCUMENT_PROJECTOR_DEFINITIONS } from "@tearleads/app-domain/document-types/projectors";
import type { ResolvedUserIdentity } from "@tearleads/client-sdk";
import {
  createDocumentStore,
  createDocumentsWorkflowRuntime,
  defaultDocumentsPersistence,
  openDocumentStore,
} from "@tearleads/client-sdk";
import { createMockApiClient } from "@tearleads/test-utils";
import { createSqlRuntimeBase } from "../../../test/helpers/createSqlRuntime";
import { waitForCondition } from "../../../test/helpers/waitForCondition";
import {
  type ContactsRuntime,
  createContactsStore,
  getSelfContactLocalId,
} from "./contactStore";

const CONTACTS_CONTAINER_ID = "builtin-contacts-container";

async function createContactsRuntime(): Promise<
  ContactsRuntime & { close: () => void }
> {
  const runtimeBase = await createSqlRuntimeBase(
    "contacts-store-self-contact-test",
  );
  const { close, ...runtimeInputBase } = runtimeBase;
  const documents = createDocumentsWorkflowRuntime({
    ...runtimeInputBase,
    apiClient: createMockApiClient(),
    auth: {
      ...runtimeInputBase.auth,
      userId: "self-user",
    },
    crypto: {
      ...runtimeInputBase.crypto,
      signingFingerprint: "self-signing-fingerprint",
    },
    infra: {
      ...runtimeInputBase.infra,
      documentProjectors: APP_DOCUMENT_PROJECTOR_DEFINITIONS,
    },
    state: {
      ...runtimeInputBase.state,
      containerId: CONTACTS_CONTAINER_ID,
    },
  });

  return {
    close,
    documents,
    listPendingWrites: async () => [],
    loadDocumentSummary: () => Promise.resolve(null),
    moveDocumentToTrash: () => Promise.resolve(null),
    openDocumentStore: (input) =>
      openDocumentStore(
        documents.state.domainScope,
        input.localId,
        documents,
        input.documentId ?? null,
        input.initialText,
        input.initialDocumentKind,
      ),
  };
}

test("contacts store promotes a deferred self contact on later ensure", async () => {
  const baseRuntime = await createContactsRuntime();
  const structuredFieldDeferOptions: Array<boolean | undefined> = [];
  const runtime: ContactsRuntime & { close: () => void } = {
    ...baseRuntime,
    openDocumentStore: (input) => {
      const documentStore = baseRuntime.openDocumentStore(input);
      return {
        ...documentStore,
        setStructuredFields: async (kind, patch, options) => {
          structuredFieldDeferOptions.push(options?.deferRemoteSync);
          return documentStore.setStructuredFields(kind, patch, options);
        },
      };
    },
  };
  const selfKey: ResolvedUserIdentity = {
    encapsulationKeyFingerprint: "self-encapsulation-fingerprint",
    encapsulationPublicKey: "self-encapsulation-public-key",
    signingKeyFingerprint: "self-signing-fingerprint",
    signingPublicKey: "self-signing-public-key",
    userId: "self-user",
  };
  const store = createContactsStore(runtime, {
    resolveVerified: async () => {
      throw new Error("unexpected remote self key fetch");
    },
    logError: (message, cause) => {
      throw new Error(String(message), { cause });
    },
  });

  try {
    store.updateRuntime(runtime);
    await waitForCondition(
      () => store.getSnapshot().ready,
      "Contacts store did not initialize.",
    );

    const selfContactId = getSelfContactLocalId(selfKey.signingKeyFingerprint);
    await store.ensureSelfContact({
      deferRemoteSync: true,
      encapsulationPublicKey: selfKey.encapsulationPublicKey,
      localId: selfContactId,
      userId: selfKey.userId,
    });
    expect(structuredFieldDeferOptions).toEqual([true]);

    await store.ensureSelfContact({
      encapsulationPublicKey: selfKey.encapsulationPublicKey,
      localId: selfContactId,
      userId: selfKey.userId,
    });
    expect(structuredFieldDeferOptions).toEqual([true, false]);
    const reopened = createDocumentStore(selfContactId, runtime.documents);
    expect(await reopened.ensureInitialized()).toBe(true);
    expect(reopened.getSnapshot().structuredFields).toMatchObject({
      encapsulationPublicKey: selfKey.encapsulationPublicKey,
      isSelf: "1",
      userId: selfKey.userId,
    });
  } finally {
    runtime.close();
  }
});

test("signed-out ensure preserves a promoted self contact without a deferred edit", async () => {
  const baseRuntime = await createContactsRuntime();
  const structuredFieldDeferOptions: Array<boolean | undefined> = [];
  const runtime: ContactsRuntime & { close: () => void } = {
    ...baseRuntime,
    openDocumentStore: (input) => {
      const documentStore = baseRuntime.openDocumentStore(input);
      return {
        ...documentStore,
        setStructuredFields: async (kind, patch, options) => {
          structuredFieldDeferOptions.push(options?.deferRemoteSync);
          return documentStore.setStructuredFields(kind, patch, options);
        },
      };
    },
  };
  const selfKey: ResolvedUserIdentity = {
    encapsulationKeyFingerprint: "self-encapsulation-fingerprint",
    encapsulationPublicKey: "self-encapsulation-public-key",
    signingKeyFingerprint: "self-signing-fingerprint",
    signingPublicKey: "self-signing-public-key",
    userId: "self-user",
  };
  const store = createContactsStore(runtime, {
    resolveVerified: async () => {
      throw new Error("unexpected remote self key fetch");
    },
    logError: (message, cause) => {
      throw new Error(String(message), { cause });
    },
  });

  try {
    store.updateRuntime(runtime);
    await waitForCondition(
      () => store.getSnapshot().ready,
      "Contacts store did not initialize.",
    );

    const selfContactId = getSelfContactLocalId(selfKey.signingKeyFingerprint);
    await store.ensureSelfContact({
      encapsulationPublicKey: selfKey.encapsulationPublicKey,
      localId: selfContactId,
      userId: selfKey.userId,
    });
    expect(structuredFieldDeferOptions).toEqual([false]);

    const execSql = runtime.documents.infra.execSql;
    const before = await defaultDocumentsPersistence.loadDocument(
      execSql,
      selfContactId,
    );
    const history = await defaultDocumentsPersistence.loadHistoryRestoreState(
      execSql,
      selfContactId,
    );
    expect(before).not.toBeNull();
    expect(history).not.toBeNull();
    store.updateRuntime({
      ...runtime,
      documents: {
        ...runtime.documents,
        auth: {
          ...runtime.documents.auth,
          isAuthenticated: false,
          userId: null,
        },
      },
    });
    expect(
      await store.ensureSelfContact({
        deferRemoteSync: true,
        localId: selfContactId,
      }),
    ).toBe(selfContactId);

    expect(structuredFieldDeferOptions).toEqual([false]);
    expect(
      await defaultDocumentsPersistence.loadDocument(execSql, selfContactId),
    ).toEqual(before);
    expect(
      await defaultDocumentsPersistence.loadHistoryRestoreState(
        execSql,
        selfContactId,
      ),
    ).toEqual(history);
    expect(store.getSnapshot().entries).toContainEqual(
      expect.objectContaining({
        encapsulationPublicKey: selfKey.encapsulationPublicKey,
        id: selfContactId,
        isSelf: true,
        userId: selfKey.userId,
      }),
    );
  } finally {
    runtime.close();
  }
});
