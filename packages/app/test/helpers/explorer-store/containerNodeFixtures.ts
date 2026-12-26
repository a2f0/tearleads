import {
  type ContainerContentsSnapshot,
  type ContainerContentsStore,
  type ContainerNode,
  createContainerDocumentObjectSyncState,
  syncedContainerDocumentObjectSyncState,
} from "@tearleads/client-sdk";

export function createLegacyContainerStoreStub(options: {
  ensureSystemContainer?: ContainerContentsStore["ensureSystemContainer"];
  getSnapshot: () => ContainerContentsSnapshot;
  refresh?: ContainerContentsStore["refresh"];
}): ContainerContentsStore {
  const unused = async () => undefined;
  return {
    cancelContainerMove: unused,
    createChild: unused,
    deleteContainer: unused,
    discardBlockedContainerCreate: unused,
    emptyTrash: unused,
    ensureSystemContainer: options.ensureSystemContainer ?? unused,
    getSnapshot: options.getSnapshot,
    moveContainer: unused,
    purgeContainer: unused,
    refresh: options.refresh ?? unused,
    refreshRootLane: unused,
    renameContainer: unused,
    requestSync: unused,
    setContainerIcon: unused,
    setContainerPrimaryDocument: unused,
    shareWithGroup: unused,
    shareWithUser: unused,
    subscribe: () => () => undefined,
  } as unknown as ContainerContentsStore;
}

export function createContainerNode(
  id: string,
  overrides: Partial<Omit<ContainerNode, "id">> = {},
): ContainerNode {
  const { name = id, ...rest } = overrides;
  return {
    id,
    kind: "container",
    name,
    organizationId: "org-1",
    parentId: "root-container",
    syncState: syncedContainerDocumentObjectSyncState,
    ...rest,
  };
}

export function createLocalOnlyContainerNode(
  id: string,
  overrides: Partial<Omit<ContainerNode, "id">> = {},
): ContainerNode {
  return createContainerNode(id, {
    syncState: createContainerDocumentObjectSyncState({ localOnly: true }),
    ...overrides,
  });
}

export function createRootContainerNode(
  id: string,
  organizationId = "org-1",
  overrides: Partial<Omit<ContainerNode, "id" | "organizationId">> = {},
): ContainerNode {
  return createContainerNode(id, {
    name: "/",
    organizationId,
    parentId: null,
    ...overrides,
  });
}

export function createSystemContainerNode(
  id: string,
  name: string,
  systemSlot: string,
  overrides: Partial<Omit<ContainerNode, "id" | "name" | "systemSlot">> = {},
): ContainerNode {
  return createContainerNode(id, { name, systemSlot, ...overrides });
}

export const EXPLORER_TEST_SLOTS = {
  contacts: "sys_v1_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  roster: "sys_v1_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  trash: "sys_v1_ccccccccccccccccccccccccccccccccccccccccccc",
} as const;
