import { APP_DOCUMENT_PROJECTOR_DEFINITIONS } from "@tearleads/app-domain/continuity";
import { loadFolderTree } from "./folderTree";
import {
  createRestoredDocuments,
  type RestoreDocument,
} from "./restoreDocuments";
import { withSession } from "./session";

/** Adds a document, as another device would, to the folder at `path`. */
export async function addDocument(
  apiBaseUrl: string,
  recoveryKey: string,
  path: readonly string[],
  document: Omit<RestoreDocument, "folderId">,
): Promise<void> {
  await withSession(
    {
      apiBaseUrl,
      documentProjectors: APP_DOCUMENT_PROJECTOR_DEFINITIONS,
      recoveryKey,
    },
    async (session) => {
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
      const keys = session.sdk.identity.signingKeyPair;
      if (!keys) throw new Error("No signing key");
      await createRestoredDocuments(session, {
        documents: [{ ...document, folderId }],
        noun: "document",
        restoreFolderId: folderId,
        scope: "tearleads.export-test",
        signingPrivateKey: keys.signingPrivateKey,
      });
    },
  );
}
