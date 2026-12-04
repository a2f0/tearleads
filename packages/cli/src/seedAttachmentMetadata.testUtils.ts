import { expect } from "bun:test";
import {
  addDocumentAttachments,
  assertNoVoidedDocumentSyncUpdates,
  type DocumentAttachment,
  type DocumentStore,
  defaultDocumentsPersistence,
  RemoteDocumentService,
  resolveDocumentCreateAuthor,
  type Tearleads,
  validateDocumentSyncUpdateImports,
} from "@tearleads/client-sdk";
import {
  createDocument,
  encodeVersionVector,
  exportUpdatesSince,
  getUpdateVersionVectors,
  importSnapshot,
} from "@tearleads/loro";

/** Publish a content-only edit so the active binding generation stays fixed. */
export async function restoreAttachmentMetadata(
  sdk: Tearleads,
  store: DocumentStore,
  attachment: DocumentAttachment,
) {
  await publishSeedEdit(sdk, store, (doc) =>
    addDocumentAttachments(doc, [attachment]),
  );
}

export async function publishSeedEdit(
  sdk: Tearleads,
  store: DocumentStore,
  edit: (doc: Awaited<ReturnType<typeof createDocument>>) => void,
) {
  const runtime = sdk.documents.workflowRuntime();
  const { documentId } = store.getSnapshot();
  const author = resolveDocumentCreateAuthor(runtime);
  if (!documentId || !author) throw new Error("Missing document author");
  const doc = await createDocument(crypto.randomUUID());
  importSnapshot(doc, await store.assertCanRotateContentKey("prove"));
  const before = encodeVersionVector(doc);
  edit(doc);
  const update = exportUpdatesSince(doc, before);
  const id = crypto.randomUUID();
  const localId = await sdk.documents.findLocalIdByDocumentId(documentId);
  const execSql = runtime.infra.execSql;
  const userKeys = runtime.crypto.userEncryptionSecretKeys;
  const encapsulationSecretKey =
    userKeys && userKeys.length > 0
      ? userKeys
      : runtime.crypto.encapsulationKeyPair?.secretKey;
  if (!localId || !encapsulationSecretKey)
    throw new Error("Missing document keys");
  const result = await new RemoteDocumentService({
    api: runtime.apiClient,
    execSql,
    encapsulationSecretKey,
  }).syncRemoteDocument({
    author,
    documentId,
    localVersionVector: encodeVersionVector(doc),
    persistedState: await defaultDocumentsPersistence.loadDocument(
      execSql,
      localId,
    ),
    pendingUpdates: [
      {
        id,
        ...getUpdateVersionVectors(update),
        updateData: Buffer.from(update).toString("base64"),
      },
    ],
    resolveProjectionUserKey:
      sdk.containerContents.documentLinks().resolveProjectionUserKey,
    resolveWriterPublicKey: async ({
      writerUserId,
      writerSigningKeyFingerprint,
    }) => {
      const identity = await runtime.resolveTrustedUserIdentity(writerUserId);
      return identity?.signingKeyFingerprint === writerSigningKeyFingerprint
        ? identity.signingPublicKey
        : null;
    },
    validateIncomingUpdates: ({ decryptedUpdates, response }) =>
      validateDocumentSyncUpdateImports({
        currentDocument: doc,
        decryptedUpdates,
        responseUpdates: response.updates,
      }).then(assertNoVoidedDocumentSyncUpdates),
    warmReferencedPrincipalPolicies: runtime.principalPolicies.createWarmer(),
  });
  expect(result?.settledPendingUpdateIds).toContain(id);
}
