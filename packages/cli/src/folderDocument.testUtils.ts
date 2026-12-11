import { APP_DOCUMENT_PROJECTOR_DEFINITIONS } from "@tearleads/app-domain/continuity";
import type { StoredDocumentKind } from "@tearleads/client-sdk";
import { loadFolderTree } from "./folderTree";
import {
  createRestoredDocuments,
  type RestoreDocument,
} from "./restoreDocuments";
import { type CliSession, withSession } from "./session";

/** As another device signed in to the account would. */
function onAnotherDevice(
  apiBaseUrl: string,
  recoveryKey: string,
  work: (session: CliSession) => Promise<void>,
): Promise<void> {
  return withSession(
    {
      apiBaseUrl,
      documentProjectors: APP_DOCUMENT_PROJECTOR_DEFINITIONS,
      recoveryKey,
    },
    work,
  );
}

/** The ID of the folder at `path`, by name from the root. */
async function folderAt(
  session: CliSession,
  path: readonly string[],
): Promise<string> {
  const { nodes } = await loadFolderTree(session);
  const rootId = session.sdk.runtime.input().auth.rootContainerId;
  if (!rootId) throw new Error("No root folder");
  let folderId = rootId;
  for (const name of path) {
    const parentId = folderId;
    const child = nodes.find(
      (node) => node.parentId === parentId && node.name === name,
    );
    if (!child) throw new Error(`No folder ${name}`);
    folderId = child.id;
  }
  return folderId;
}

/** Adds a document, as another device would, to the folder at `path`. */
export async function addDocument(
  apiBaseUrl: string,
  recoveryKey: string,
  path: readonly string[],
  document: Omit<RestoreDocument, "folderId">,
): Promise<void> {
  await onAnotherDevice(apiBaseUrl, recoveryKey, async (session) => {
    const folderId = await folderAt(session, path);
    const keys = session.sdk.identity.signingKeyPair;
    if (!keys) throw new Error("No signing key");
    await createRestoredDocuments(session, {
      documents: [{ ...document, folderId }],
      noun: "document",
      restoreFolderId: folderId,
      scope: "tearleads.export-test",
      signingPrivateKey: keys.signingPrivateKey,
    });
  });
}

/**
 * Edits the fields of the document titled `title` in the folder at `path`,
 * as another device would. An edit, unlike a create, keeps a value the
 * document's kind flags as invalid.
 */
export async function editDocument(
  apiBaseUrl: string,
  recoveryKey: string,
  path: readonly string[],
  title: string,
  edit: {
    readonly kind: Exclude<StoredDocumentKind, "note">;
    readonly fields: Readonly<Record<string, string>>;
  },
): Promise<void> {
  await onAnotherDevice(apiBaseUrl, recoveryKey, async (session) => {
    const { sdk } = session;
    const containerId = await folderAt(session, path);
    const rows =
      (await sdk.containerContents.discoverContainerDocuments(containerId)) ??
      [];
    for (const row of rows) {
      if (!row.documentId) continue;
      const store = sdk.containerContents.documentLinks().openDocument({
        containerId,
        documentId: row.documentId,
        localId: row.id,
      });
      if (!(await store.ensureInitialized())) continue;
      if (!(await store.requestRemoteSyncAndWait())) continue;
      if (store.getSnapshot().title !== title) continue;
      await store.setStructuredFields(edit.kind, edit.fields);
      if (!(await store.requestRemoteSyncAndWait())) {
        throw new Error(`Could not sync the edit to ${title}`);
      }
      session.assertNoFailures();
      return;
    }
    throw new Error(`No document titled ${title}`);
  });
}
