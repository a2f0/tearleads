import { expect, test } from "bun:test";
import {
  clearRemoteSyncState,
  createDomainScope,
  defaultDocumentsPersistence,
  deriveStableDocumentId,
  openDocumentStore,
} from "@tearleads/client-sdk";
import {
  clientSQLiteSchema,
  getSQLitePersistenceRuntime,
} from "@tearleads/client-sdk/sqlite";
import { eq } from "drizzle-orm";
import { createRecoveryContactsRuntime } from "../../../test/helpers/contactStoreRecovery";
import { createContactsStore, getSelfContactLocalId } from "./contactStore";

const FINGERPRINT = "recovery-alias-self-signing-fingerprint";
const USER_ID = "8f0c1d4e-2b7a-4c39-9e51-6a3d2f1b0c77";
const ALIAS_ID = "self-recovery-alias";
const ELSEWHERE = "elsewhere-container";

test("an out-of-place recovery-only Me alias refuses a second canonical birth", async () => {
  const runtime = await createRecoveryContactsRuntime({
    runtimeKey: "self-recovery-alias-out-of-place",
    signingFingerprint: FINGERPRINT,
    userId: USER_ID,
  });
  const execSql = runtime.documents.infra.execSql;
  const canonicalId = getSelfContactLocalId(FINGERPRINT);
  const documentId = await deriveStableDocumentId(canonicalId);
  try {
    const { documents } = runtime;
    // The alias was born outside the Contacts container (e.g. a profile).
    const alias = openDocumentStore(
      documents.state.domainScope,
      ALIAS_ID,
      { ...documents, state: { ...documents.state, containerId: ELSEWHERE } },
      documentId,
      "",
      "contact",
      { initialStructuredFields: { firstName: "Preserved" } },
    );
    expect(await alias.ensureInitialized()).toBe(true);
    // Reader coverage for already-admitted metadata: a reset left D only as
    // recovery identity. Ordinary saveDocument clears recovery on binding.
    await execSql(
      "UPDATE documents SET document_id = NULL, recovery_document_id = :recovery WHERE local_id = :localId",
      { ":recovery": documentId, ":localId": ALIAS_ID },
    );
    const before = await defaultDocumentsPersistence.loadDocument(
      execSql,
      ALIAS_ID,
    );
    expect(before).toMatchObject({
      containerId: ELSEWHERE,
      documentId: null,
      recoveryDocumentId: documentId,
    });
    // Seed before the store subscribes, so the alias is never a tracked entry.
    const errors: unknown[] = [];
    const store = createContactsStore(runtime, {
      resolveVerified: async () => null,
      logError: (message, cause) => errors.push({ message, cause }),
    });
    store.updateRuntime(runtime);

    expect(
      await store.ensureSelfContact({
        deferRemoteSync: true,
        localId: canonicalId,
      }),
    ).toBeNull();
    expect(
      await defaultDocumentsPersistence.loadDocument(execSql, canonicalId),
    ).toBeNull();
    expect(
      await defaultDocumentsPersistence.loadDocument(execSql, ALIAS_ID),
    ).toEqual(before);
    expect(errors).toEqual([]);
  } finally {
    runtime.close();
  }
});

test("after a billing-purge replacement reset, ContactsStore creates canonical Me cleanly while keeping archived history", async () => {
  const newOrganizationId = "replacement-personal-org";
  const oldContactsId = "old-contacts-container";
  const newContactsId = "new-contacts-container";
  const runtime = await createRecoveryContactsRuntime({
    containerId: oldContactsId,
    runtimeKey: "self-contact-post-purge-replacement",
    signingFingerprint: FINGERPRINT,
    userId: USER_ID,
  });
  const oldOrganizationId =
    runtime.documents.auth.organizationId ?? "purged-personal-org";
  const execSql = runtime.documents.infra.execSql;
  const canonicalId = getSelfContactLocalId(FINGERPRINT);
  const canonicalDocumentId = await deriveStableDocumentId(canonicalId);
  try {
    const oldStore = createContactsStore(runtime, {
      logError: () => undefined,
      resolveVerified: async () => null,
    });
    oldStore.updateRuntime(runtime);
    const createdOld = await oldStore.ensureSelfContact({
      deferRemoteSync: true,
      localId: canonicalId,
    });
    expect(createdOld).toBe(canonicalId);
    const { db } = getSQLitePersistenceRuntime(execSql);
    await db
      .update(clientSQLiteSchema.documents)
      .set({ documentId: canonicalDocumentId })
      .where(eq(clientSQLiteSchema.documents.localId, canonicalId))
      .run();
    await db
      .update(clientSQLiteSchema.documentProjection)
      .set({
        documentId: canonicalDocumentId,
        organizationId: oldOrganizationId,
      })
      .where(eq(clientSQLiteSchema.documentProjection.localId, canonicalId))
      .run();

    await clearRemoteSyncState(execSql, {
      organizationId: oldOrganizationId,
      replacement: {
        idDerivationSecret: new Uint8Array(32).fill(21),
        organizationId: newOrganizationId,
        rootContainerId: "replacement-root",
      },
    });

    // The archived pre-purge copy moved off the canonical localId.
    expect(
      await defaultDocumentsPersistence.loadDocument(execSql, canonicalId),
    ).toBeNull();
    const archivedRows = await db
      .select()
      .from(clientSQLiteSchema.documents)
      .where(eq(clientSQLiteSchema.documents.appKind, "documents"));
    expect(archivedRows).toHaveLength(1);
    expect(archivedRows[0]?.localId).not.toBe(canonicalId);
    expect(archivedRows[0]?.recoveryDocumentId).toBe(archivedRows[0]?.localId);

    // In the replacement organization's fresh Contacts container (after the
    // SDK rotates its domain scope on purge recovery), ensureSelfContact
    // succeeds cleanly instead of refusing the occupied canonical localId.
    const nextDocuments = {
      ...runtime.documents,
      auth: {
        ...runtime.documents.auth,
        organizationId: newOrganizationId,
      },
      state: {
        ...runtime.documents.state,
        containerId: newContactsId,
        domainScope: createDomainScope(),
      },
    };
    const nextRuntime = {
      ...runtime,
      documents: nextDocuments,
      openDocumentStore: (
        documentInput: Parameters<typeof runtime.openDocumentStore>[0],
      ) =>
        openDocumentStore(
          nextDocuments.state.domainScope,
          documentInput.localId,
          nextDocuments,
          documentInput.documentId ?? null,
          documentInput.initialText,
          documentInput.initialDocumentKind,
          { initialStructuredFields: documentInput.initialStructuredFields },
        ),
    };
    const errors: unknown[] = [];
    const nextStore = createContactsStore(nextRuntime, {
      logError: (message, cause) => errors.push({ message, cause }),
      resolveVerified: async () => null,
    });
    nextStore.updateRuntime(nextRuntime);
    const recreated = await nextStore.ensureSelfContact({
      deferRemoteSync: true,
      localId: canonicalId,
    });
    expect(errors).toEqual([]);
    expect(recreated).toBe(canonicalId);
    const newRecord = await defaultDocumentsPersistence.loadDocument(
      execSql,
      canonicalId,
    );
    expect(newRecord).toMatchObject({
      containerId: newContactsId,
      id: canonicalId,
    });
  } finally {
    runtime.close();
  }
});
