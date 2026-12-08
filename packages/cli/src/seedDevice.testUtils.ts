import { expect } from "bun:test";
import { APP_DOCUMENT_PROJECTOR_DEFINITIONS } from "@tearleads/app-domain/continuity";
import {
  type DocumentStore,
  type DocumentSummary,
  deriveContainerSystemSlot,
  type Tearleads,
} from "@tearleads/client-sdk";
import { loadFolderTree } from "./folderTree";
import { withSession } from "./session";

export async function onFreshDevice(
  input: {
    additionalFolderId?: string;
    movedContactId?: string;
    apiBaseUrl: string;
    recoveryKey: string;
    rootContainerId: string | null;
  },
  work: (stores: DocumentStore[], sdk: Tearleads) => Promise<void>,
) {
  await withSession(
    { ...input, documentProjectors: APP_DOCUMENT_PROJECTOR_DEFINITIONS },
    async (session) => {
      const { sdk } = session;
      const { nodes } = await loadFolderTree(session);
      // `userEncryptionSecretKeys` is ordered newest-first; `.at(-1)` is epoch 1.
      const epoch1Secret =
        sdk.runtime.input().crypto.userEncryptionSecretKeys?.at(-1) ?? null;
      const secretKey =
        epoch1Secret ?? sdk.identity.signingKeyPair?.signingPrivateKey ?? null;
      if (!secretKey || !input.rootContainerId)
        throw new Error("Missing account root or keys");
      // Resolve the Contacts mini-app's system slot from the second device's
      // identity and the downloaded tree, without provisioning anything.
      const slot = await deriveContainerSystemSlot({
        definition: {
          namespace: "tearleads.contacts",
          projectorId: "contact",
          slotId: "contacts",
          version: epoch1Secret ? 2 : 1,
        },
        secretKey,
      });
      const matchingFolders = nodes.filter(
        (node) =>
          node.systemSlot === slot &&
          node.parentId === input.rootContainerId &&
          node.organizationId === sdk.session.organizationId,
      );
      expect(matchingFolders).toHaveLength(1);
      const contacts = matchingFolders[0]?.id;
      if (!contacts)
        throw new Error("Contacts folder missing from the personal root");
      const stores = [];
      for (const containerId of [
        input.rootContainerId,
        contacts,
        ...(input.additionalFolderId ? [input.additionalFolderId] : []),
      ]) {
        const rows = new Map<string, DocumentSummary>();
        for (;;) {
          const batch =
            await sdk.containerContents.discoverContainerDocuments(containerId);
          if (!batch) throw new Error("Could not discover fixture documents");
          if (!batch.length) break;
          for (const row of batch) rows.set(row.id, row);
        }
        for (const row of rows.values()) {
          const store = sdk.containerContents.documentLinks().openDocument({
            containerId,
            localId: row.id,
            documentId: row.documentId,
          });
          expect(await store.ensureInitialized()).toBe(true);
          expect(await store.requestRemoteSyncAndWait()).toBe(true);
          expect(store.getSnapshot().documentKind === "contact").toBe(
            containerId === contacts ||
              (containerId === input.additionalFolderId &&
                row.documentId === input.movedContactId),
          );
          stores.push(store);
        }
      }
      await work(stores, sdk);
      session.assertNoFailures();
    },
  );
}
