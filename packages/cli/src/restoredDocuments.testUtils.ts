import { expect } from "bun:test";
import { APP_DOCUMENT_PROJECTOR_DEFINITIONS } from "@tearleads/app-domain/continuity";
import type { ContainerNode, DocumentSummary } from "@tearleads/client-sdk";
import { loadFolderTree } from "./folderTree";
import { withSession } from "./session";

/** A document a restore wrote, as a fresh device reads it back. */
export interface RestoredDocument {
  /** The folder's path under the root, `/`-separated. */
  readonly folder: string;
  readonly kind: string;
  readonly rows: ReadonlyArray<Record<string, string>>;
  readonly fields: Readonly<Record<string, string>>;
  readonly title: string;
}

function folderPath(
  node: ContainerNode,
  byId: ReadonlyMap<string, ContainerNode>,
  rootId: string,
): string {
  const names: string[] = [];
  for (let at: ContainerNode | undefined = node; at && at.id !== rootId; ) {
    names.unshift(at.name);
    at = at.parentId === null ? undefined : byId.get(at.parentId);
  }
  return names.join("/");
}

/**
 * Reads every folder under the root, and every document in them, from a
 * fresh session: what another device would see after the restore.
 */
export async function readRestoredDocuments(
  apiBaseUrl: string,
  recoveryKey: string,
  rootId: string,
) {
  return withSession(
    {
      apiBaseUrl,
      documentProjectors: APP_DOCUMENT_PROJECTOR_DEFINITIONS,
      recoveryKey,
    },
    async (session) => {
      const { sdk } = session;
      const { nodes } = await loadFolderTree(session);
      const byId = new Map(nodes.map((node) => [node.id, node]));
      const folders = nodes
        .filter((node) => node.id !== rootId && !node.systemSlot)
        .map((node) => ({ node, path: folderPath(node, byId, rootId) }));
      const documents: RestoredDocument[] = [];
      for (const { node, path } of folders) {
        const rows = new Map<string, DocumentSummary>();
        for (;;) {
          const batch = await sdk.containerContents.discoverContainerDocuments(
            node.id,
          );
          if (!batch) throw new Error("Could not discover restored documents");
          if (!batch.length) break;
          for (const row of batch) rows.set(row.id, row);
        }
        for (const row of rows.values()) {
          const store = sdk.containerContents.documentLinks().openDocument({
            containerId: node.id,
            documentId: row.documentId,
            localId: row.id,
          });
          expect(await store.ensureInitialized()).toBe(true);
          expect(await store.requestRemoteSyncAndWait()).toBe(true);
          const snapshot = store.getSnapshot();
          documents.push({
            fields: snapshot.structuredFields,
            folder: path,
            kind: snapshot.documentKind,
            rows: snapshot.rows.map((documentRow) => documentRow.fields),
            title: snapshot.title,
          });
        }
      }
      session.assertNoFailures();
      return {
        documents: documents.sort((left, right) =>
          left.title < right.title ? -1 : 1,
        ),
        folders: folders.map(({ path }) => path).sort(),
      };
    },
  );
}
