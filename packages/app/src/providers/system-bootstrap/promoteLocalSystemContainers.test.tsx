import { afterEach, expect, mock, test } from "bun:test";
import type { UserSystemContainer } from "@tearleads/app-domain/stores/systemContainers";
import type {
  ContainerContentsStore,
  ContainerNode,
} from "@tearleads/client-sdk";
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import { usePromoteLocalSystemContainers } from "./promoteLocalSystemContainers";

afterEach(cleanup);

const V1_SLOT =
  "sys_v1_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" as UserSystemContainer["systemSlot"];
const V2_SLOT =
  "sys_v1_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" as UserSystemContainer["systemSlot"];

function contactsNode(input: {
  id: string;
  slot: UserSystemContainer["systemSlot"];
  status: ContainerNode["syncState"]["status"];
}): ContainerNode {
  return {
    icon: "theme:address-book",
    id: input.id,
    kind: "container",
    name: "Contacts",
    organizationId: "org-1",
    parentId: "root-1",
    syncState: {
      category: null,
      lastError: null,
      pendingAttachmentBytes: 0,
      pendingAttachmentCount: 0,
      pendingUpdateCount: 0,
      refusalCode: null,
      status: input.status,
    },
    systemSlot: input.slot,
  };
}

function contactsSpec(withV2: boolean): UserSystemContainer {
  return {
    icon: "theme:address-book",
    kind: "contacts",
    ...(withV2 ? { legacySystemSlots: [V1_SLOT] } : {}),
    name: "Contacts",
    provisionedAtOrganizationCreation: false,
    systemSlot: withV2 ? V2_SLOT : V1_SLOT,
  };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 20));

test("waits while user encryption keys are still hydrating instead of promoting offline v1 Contacts", async () => {
  const localV1 = contactsNode({
    id: "local-v1",
    slot: V1_SLOT,
    status: "local-only",
  });
  const ensureSystemContainer = mock(() => Promise.resolve(localV1));
  const refreshRootLane = mock(() => Promise.resolve(true));
  const store = {
    ensureSystemContainer,
    getSnapshot: () => ({ nodes: [localV1], ready: true }),
    refreshRootLane,
  } as unknown as ContainerContentsStore;

  renderHook(() =>
    usePromoteLocalSystemContainers({
      allowLegacyPersonalContacts: true,
      awaitingUserEncryptionKeys: true,
      currentOrganizationId: "org-1",
      currentRootContainerId: "root-1",
      enabled: true,
      isAuthenticated: true,
      logError: () => {},
      online: true,
      snapshotNodes: [localV1],
      snapshotReady: true,
      store,
      systemContainers: [contactsSpec(false)],
    }),
  );

  await flush();
  expect(refreshRootLane).not.toHaveBeenCalled();
  expect(ensureSystemContainer).not.toHaveBeenCalled();
});

test("skips promoting offline local-only v1 Contacts once remote root refresh reveals synced v2 Contacts", async () => {
  const localV1 = contactsNode({
    id: "local-v1",
    slot: V1_SLOT,
    status: "local-only",
  });
  const remoteV2 = contactsNode({
    id: "remote-v2",
    slot: V2_SLOT,
    status: "synced",
  });
  let nodes: ContainerNode[] = [localV1];
  const ensureSystemContainer = mock(
    (..._args: Parameters<ContainerContentsStore["ensureSystemContainer"]>) =>
      Promise.resolve(localV1),
  );
  const refreshRootLane = mock(
    async (..._args: Parameters<ContainerContentsStore["refreshRootLane"]>) => {
      nodes = [localV1, remoteV2];
      return true;
    },
  );
  const store = {
    ensureSystemContainer,
    getSnapshot: () => ({ nodes, ready: true }),
    refreshRootLane,
  } as unknown as ContainerContentsStore;

  renderHook(() =>
    usePromoteLocalSystemContainers({
      allowLegacyPersonalContacts: true,
      awaitingUserEncryptionKeys: false,
      currentOrganizationId: "org-1",
      currentRootContainerId: "root-1",
      enabled: true,
      isAuthenticated: true,
      logError: () => {},
      online: true,
      snapshotNodes: [localV1],
      snapshotReady: true,
      store,
      systemContainers: [contactsSpec(true)],
    }),
  );

  await waitFor(() => expect(refreshRootLane).toHaveBeenCalledTimes(1));
  await flush();
  expect(refreshRootLane.mock.calls[0]).toEqual([
    { includeActiveRootChildLane: true },
  ]);
  expect(ensureSystemContainer).not.toHaveBeenCalled();
});

test("promotes offline local-only v1 Contacts when remote root refresh confirms no server Contacts exists", async () => {
  const localV1 = contactsNode({
    id: "local-v1",
    slot: V1_SLOT,
    status: "local-only",
  });
  const ensureSystemContainer = mock(
    (..._args: Parameters<ContainerContentsStore["ensureSystemContainer"]>) =>
      Promise.resolve(localV1),
  );
  const refreshRootLane = mock(
    async (..._args: Parameters<ContainerContentsStore["refreshRootLane"]>) =>
      true,
  );
  const store = {
    ensureSystemContainer,
    getSnapshot: () => ({ nodes: [localV1], ready: true }),
    refreshRootLane,
  } as unknown as ContainerContentsStore;

  renderHook(() =>
    usePromoteLocalSystemContainers({
      allowLegacyPersonalContacts: true,
      awaitingUserEncryptionKeys: false,
      currentOrganizationId: "org-1",
      currentRootContainerId: "root-1",
      enabled: true,
      isAuthenticated: true,
      logError: () => {},
      online: true,
      snapshotNodes: [localV1],
      snapshotReady: true,
      store,
      systemContainers: [contactsSpec(true)],
    }),
  );

  await waitFor(() => expect(ensureSystemContainer).toHaveBeenCalledTimes(1));
  expect(refreshRootLane).toHaveBeenCalledTimes(1);
  expect(ensureSystemContainer.mock.calls[0]).toEqual([
    V1_SLOT,
    "Contacts",
    { icon: "theme:address-book" },
  ]);
});

test("defers promoting offline local-only v1 Contacts while offline or when root refresh cannot list", async () => {
  const localV1 = contactsNode({
    id: "local-v1",
    slot: V1_SLOT,
    status: "local-only",
  });
  const ensureSystemContainer = mock(() => Promise.resolve(localV1));
  const refreshRootLane = mock(async () => false);
  const store = {
    ensureSystemContainer,
    getSnapshot: () => ({ nodes: [localV1], ready: true }),
    refreshRootLane,
  } as unknown as ContainerContentsStore;

  const { rerender } = renderHook(
    ({ online }: { online: boolean }) =>
      usePromoteLocalSystemContainers({
        allowLegacyPersonalContacts: true,
        awaitingUserEncryptionKeys: false,
        currentOrganizationId: "org-1",
        currentRootContainerId: "root-1",
        enabled: true,
        isAuthenticated: true,
        logError: () => {},
        online,
        snapshotNodes: [localV1],
        snapshotReady: true,
        store,
        systemContainers: [contactsSpec(true)],
      }),
    { initialProps: { online: false } },
  );

  await flush();
  expect(refreshRootLane).not.toHaveBeenCalled();
  expect(ensureSystemContainer).not.toHaveBeenCalled();

  rerender({ online: true });
  await waitFor(() => expect(refreshRootLane).toHaveBeenCalledTimes(1));
  await flush();
  expect(ensureSystemContainer).not.toHaveBeenCalled();
});
