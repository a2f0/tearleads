import { expect, test } from "bun:test";
import { exportAllUpdates, importUpdates } from "@tearleads/loro";
import { createMockApiClient } from "@tearleads/test-utils";
import { createContainerContentsStoreTestRuntime } from "../../../../test/helpers/workflows/containerContentsTestRuntime";
import type { BlobStore } from "../../../data/blobs/blobContracts";
import { defaultDocumentProjectorRegistry } from "../../../data/documents/documentKinds";
import type { DomainScope } from "../../../data/shared/domainScope";
import type { ExecSql } from "../../../data/sqlite/sqlSchema";
import type { ContainerContentsPersistence } from "../../../workflows/container-contents/containerPersistence";
import {
  createContainerMetadataDocument,
  createInitializedContainerMetadataDocument,
  getDefaultContainerName,
  readContainerMetadataValue,
  writeContainerMetadataValue,
} from "../../../workflows/container-contents/metadata/containerMetadataDocument";
import type { ContainerState } from "../../../workflows/container-contents/remoteHydration";
import { createContainerContentsStoreState } from "../state";
import type { ContainerContentsStoreSyncAgent } from "../syncAgent";
import { toContainerNode } from "../utils";
import { applySystemContainerIcon } from "./systemContainerIcon";

const CONTACTS_ICON = "theme:address-book";

type MetadataFields = Parameters<typeof writeContainerMetadataValue>[1];

/**
 * A remote folder as this device holds it. With `downloaded`, its metadata
 * document holds what its creator wrote. Without, a listing has discovered
 * the folder and nothing more: the document is empty, and the name and icon
 * are the placeholders a folder shows until its metadata arrives.
 */
async function remoteContainerState(input: {
  downloaded?: MetadataFields | undefined;
  id: string;
  parentId: string | null;
}): Promise<ContainerState> {
  const metadataDocumentId = `${input.id}-metadata`;
  const doc = await createContainerMetadataDocument(input.id);
  if (input.downloaded) writeContainerMetadataValue(doc, input.downloaded);
  const metadata = readContainerMetadataValue(
    doc,
    getDefaultContainerName(input.parentId),
  );
  return {
    container: {
      effectiveAccessLevel: "admin",
      icon: metadata.icon,
      id: input.id,
      metadataDocumentId,
      name: metadata.name,
      organizationId: "organization-id",
      parentId: input.parentId,
      systemSlot: null,
    },
    doc,
    record: {
      accessEpoch: 1,
      accessStateHash: `${input.id}-access-state`,
      contentKeyBundle: null,
      documentId: metadataDocumentId,
      documentKekTargets: null,
      documentManifestBundle: null,
      id: input.id,
      lastCommitLsn: null,
      metadataUpdates: "",
      snapshotEndVersion: "",
    },
  };
}

function storeState(
  containerStates: readonly ContainerState[],
  persistence: ContainerContentsPersistence = {} as ContainerContentsPersistence,
) {
  const [root] = containerStates;
  if (!root) throw new Error("A store needs its root.");
  const runtime = createContainerContentsStoreTestRuntime({
    apiClient: createMockApiClient(),
    auth: {
      isAuthenticated: true,
      organizationId: "organization-id",
      userId: "user-id",
    },
    crypto: {
      encapsulationKeyPair: null,
      signingFingerprint: null,
      signingKeyPair: null,
    },
    infra: {
      blobStore: {} as BlobStore,
      dbStatus: "ready",
      documentProjectors: defaultDocumentProjectorRegistry,
      execSql: (async () => []) as ExecSql,
    },
    resolveTrustedUserIdentity: async () => null,
    state: {
      containerId: root.container.id,
      domainScope: {} as DomainScope,
      events: [],
      online: true,
    },
    util: {
      log: () => {},
      reportSecurityIncident: async () => undefined,
    },
  });
  const state = createContainerContentsStoreState(runtime, persistence);
  for (const containerState of containerStates) {
    state.containersById.set(containerState.container.id, containerState);
  }
  return state;
}

test("a superseded system icon is identity-guarded before enqueue", async () => {
  const root = await remoteContainerState({
    downloaded: { icon: null, name: "/" },
    id: "root",
    parentId: null,
  });
  const system = await remoteContainerState({
    downloaded: { icon: null, name: "Contacts" },
    id: "remote-contacts",
    parentId: root.container.id,
  });
  const pendingUpdateIds = new Set(["other-pane-update"]);
  let deleteAllCalls = 0;
  let enqueueCalls = 0;
  const persistence = {
    ...({} as ContainerContentsPersistence),
    deletePendingUpdate: async (_execSql: ExecSql, id: string) => {
      pendingUpdateIds.delete(id);
    },
    deletePendingUpdates: async () => {
      deleteAllCalls += 1;
      pendingUpdateIds.clear();
    },
    enqueuePendingUpdate: async () => {
      enqueueCalls += 1;
      const id = "stale-icon-update";
      pendingUpdateIds.add(id);
      return id;
    },
  };
  const state = storeState([root, system], persistence);
  let syncRequests = 0;
  let capturedUpdateByteLength = 0;

  expect(
    await applySystemContainerIcon({
      containerState: system,
      icon: CONTACTS_ICON,
      persistIcon: async (_containerState, _icon, update) => {
        capturedUpdateByteLength = update.byteLength;
        return "identity-superseded";
      },
      state,
      syncAgent: {
        scheduleSync: () => {
          syncRequests += 1;
        },
      } as unknown as ContainerContentsStoreSyncAgent,
    }),
  ).toBe(false);
  expect([...pendingUpdateIds]).toEqual(["other-pane-update"]);
  expect(enqueueCalls).toBe(0);
  expect(capturedUpdateByteLength).toBeGreaterThan(0);
  expect(deleteAllCalls).toBe(0);
  expect(syncRequests).toBe(0);
  expect(readContainerMetadataValue(system.doc, "Contacts").icon).toBeNull();

  let current = true;
  expect(
    await applySystemContainerIcon({
      containerState: system,
      icon: CONTACTS_ICON,
      isCurrent: () => current,
      persistIcon: async () => {
        current = false;
        return "persisted";
      },
      state,
      syncAgent: {
        scheduleSync: () => {
          syncRequests += 1;
        },
      } as unknown as ContainerContentsStoreSyncAgent,
    }),
  ).toBe(false);
  expect(readContainerMetadataValue(system.doc, "Contacts").icon).toBeNull();
  expect(syncRequests).toBe(0);
});

// The app asks for a system folder's icon when the folder appears in the
// tree, and the store downloads the folder's metadata when a listing
// discovers it. Nothing orders the two: #3682 found the outcome decided by
// whether a keying hash took a task turn.
for (const order of ["download first", "icon first"] as const) {
  test(`a listed system folder keeps its creator's name and icon: ${order}`, async () => {
    const root = await remoteContainerState({
      downloaded: { icon: null, name: "/" },
      id: "root",
      parentId: null,
    });
    const system = await remoteContainerState({
      id: "remote-contacts",
      parentId: root.container.id,
    });
    const state = storeState([root, system]);
    const created = await createInitializedContainerMetadataDocument(
      system.container.id,
      { icon: CONTACTS_ICON, name: "Contacts" },
    );
    expect(toContainerNode(system).metadataReady).toBe(false);

    const persistedEdits: Uint8Array[] = [];
    let syncRequests = 0;
    const requestIcon = () =>
      applySystemContainerIcon({
        containerState: system,
        icon: CONTACTS_ICON,
        persistIcon: async (_containerState, _icon, update) => {
          persistedEdits.push(update);
          return "persisted";
        },
        state,
        syncAgent: {
          scheduleSync: () => {
            syncRequests += 1;
          },
        } as unknown as ContainerContentsStoreSyncAgent,
      });
    const download = () => {
      importUpdates(system.doc, [created.initialUpdate]);
      const metadata = readContainerMetadataValue(system.doc, "Untitled");
      system.container = { ...system.container, ...metadata };
    };

    if (order === "download first") {
      download();
      expect(await requestIcon()).toBe(true);
    } else {
      expect(await requestIcon()).toBe(true);
      download();
    }

    // No edit was decided from the placeholder, so none is uploaded.
    expect(persistedEdits).toEqual([]);
    expect(syncRequests).toBe(0);
    expect(system.doc.opCount()).toBe(created.doc.opCount());
    expect(readContainerMetadataValue(system.doc, "Untitled")).toEqual({
      icon: CONTACTS_ICON,
      name: "Contacts",
    });
  });
}

test("a system icon edit does not write the placeholder name", async () => {
  const root = await remoteContainerState({
    downloaded: { icon: null, name: "/" },
    id: "root",
    parentId: null,
  });
  // Metadata that holds no name: the placeholder is all a reader has.
  const system = await remoteContainerState({
    downloaded: { primaryDocumentId: "document-id" },
    id: "remote-contacts",
    parentId: root.container.id,
  });
  expect(toContainerNode(system).metadataReady).toBe(true);
  expect(system.container.name).toBe("Untitled");
  const downloaded = exportAllUpdates(system.doc);
  const downloadedOps = system.doc.opCount();

  let edit: Uint8Array | null = null;
  await applySystemContainerIcon({
    containerState: system,
    icon: CONTACTS_ICON,
    persistIcon: async (_containerState, _icon, update) => {
      edit = update;
      return "identity-superseded";
    },
    state: storeState([root, system]),
    syncAgent: {
      scheduleSync: () => {},
    } as unknown as ContainerContentsStoreSyncAgent,
  });

  if (!edit) throw new Error("The icon was not written.");
  const reader = await createContainerMetadataDocument(system.container.id);
  importUpdates(reader, [downloaded, edit]);
  expect(reader.opCount() - downloadedOps).toBe(1);
  expect(reader.getMap("container").get("icon")).toBe(CONTACTS_ICON);
  expect(reader.getMap("container").get("name")).toBeUndefined();
});
