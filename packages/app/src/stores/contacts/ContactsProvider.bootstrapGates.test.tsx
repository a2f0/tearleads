import { afterEach, expect, mock, spyOn, test } from "bun:test";
import type { UserSystemContainer } from "@tearleads/app-domain/stores/systemContainers";
import type {
  ContainerContentsStore,
  ContainerNode,
} from "@tearleads/client-sdk";
import { cleanup, render, waitFor } from "@testing-library/react";
import * as TearleadsProvider from "../../providers/sdk/TearleadsProvider";
import * as PrimaryOrg from "../../providers/sdk/usePrimaryLocalOrganization";
import * as UserSystemContainersProvider from "../../providers/system-bootstrap/UserSystemContainersProvider";
import * as DeviceFirstProvider from "../device-first/DeviceFirstProvider";
import { ContactsProvider } from "./ContactsProvider";
import * as ContactsStoreHook from "./useContactsStoreForContainer";

afterEach(() => {
  cleanup();
  mock.restore();
});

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
    effectiveAccessLevel: "admin",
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

function mountContactsProvider(input: {
  readonly nodes: ReadonlyArray<ContainerNode>;
  readonly systemContainers: ReadonlyArray<UserSystemContainer>;
  readonly userEncryptionSecretKeys: ReadonlyArray<Uint8Array> | undefined;
}) {
  const ensureSystemContainer = mock(
    (..._args: Parameters<ContainerContentsStore["ensureSystemContainer"]>) =>
      Promise.resolve(null),
  );
  const snapshot = { nodes: input.nodes, ready: true };
  const containerStore = {
    ensureSystemContainer,
    getSnapshot: () => snapshot,
    subscribe: () => () => undefined,
  } as unknown as ContainerContentsStore;
  const runtime = {
    auth: {
      defaultOrganizationId: "org-1",
      isAuthenticated: true,
      organizationId: "org-1",
      userId: "user-1",
    },
    crypto: {
      signingFingerprint: "fp-1",
      userEncryptionSecretKeys: input.userEncryptionSecretKeys,
    },
    infra: { dbStatus: "ready" },
    state: { containerId: "root-1", domainScope: {} },
  };
  const tearleads = {
    containerContents: { workflowRuntime: () => runtime },
    logError: () => undefined,
  };
  spyOn(TearleadsProvider, "useTearleads").mockReturnValue(
    tearleads as unknown as ReturnType<typeof TearleadsProvider.useTearleads>,
  );
  spyOn(TearleadsProvider, "useTearleadsRuntime").mockReturnValue(
    runtime as unknown as ReturnType<
      typeof TearleadsProvider.useTearleadsRuntime
    >,
  );
  spyOn(PrimaryOrg, "usePrimaryLocalOrganization").mockReturnValue({
    organizationId: "org-1",
    ready: true,
  });
  spyOn(DeviceFirstProvider, "useDeviceFirstContainerContents").mockReturnValue(
    {
      containerStore,
    } as unknown as ReturnType<
      typeof DeviceFirstProvider.useDeviceFirstContainerContents
    >,
  );
  spyOn(
    UserSystemContainersProvider,
    "useUserSystemContainers",
  ).mockReturnValue(input.systemContainers);
  spyOn(ContactsStoreHook, "useContactsStoreForContainer").mockReturnValue({
    getSnapshot: () => ({ entries: [], ready: true }),
    subscribe: () => () => undefined,
  } as unknown as ReturnType<
    typeof ContactsStoreHook.useContactsStoreForContainer
  >);

  render(
    <ContactsProvider>
      <div />
    </ContactsProvider>,
  );
  return { ensureSystemContainer };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 25));

test("ContactsProvider skips bootstrapping Contacts while user encryption keys are still hydrating", async () => {
  const { ensureSystemContainer } = mountContactsProvider({
    nodes: [
      contactsNode({ id: "local-v1", slot: V1_SLOT, status: "local-only" }),
    ],
    systemContainers: [
      {
        icon: "theme:address-book",
        kind: "contacts",
        name: "Contacts",
        provisionedAtOrganizationCreation: false,
        systemSlot: V1_SLOT,
      },
    ],
    userEncryptionSecretKeys: [],
  });

  await flush();
  expect(ensureSystemContainer).not.toHaveBeenCalled();
});

test("ContactsProvider skips promoting a local-only legacy v1 Contacts node when v2 keys are present", async () => {
  const { ensureSystemContainer } = mountContactsProvider({
    nodes: [
      contactsNode({ id: "local-v1", slot: V1_SLOT, status: "local-only" }),
    ],
    systemContainers: [
      {
        icon: "theme:address-book",
        kind: "contacts",
        legacySystemSlots: [V1_SLOT],
        name: "Contacts",
        provisionedAtOrganizationCreation: false,
        systemSlot: V2_SLOT,
      },
    ],
    userEncryptionSecretKeys: [new Uint8Array(32).fill(0x22)],
  });

  await flush();
  expect(ensureSystemContainer).not.toHaveBeenCalled();
});

test("ContactsProvider queues v2 Contacts bootstrap when encryption keys are ready and no local-only legacy node blocks it", async () => {
  const { ensureSystemContainer } = mountContactsProvider({
    nodes: [],
    systemContainers: [
      {
        icon: "theme:address-book",
        kind: "contacts",
        legacySystemSlots: [V1_SLOT],
        name: "Contacts",
        provisionedAtOrganizationCreation: false,
        systemSlot: V2_SLOT,
      },
    ],
    userEncryptionSecretKeys: [new Uint8Array(32).fill(0x22)],
  });

  await waitFor(() => expect(ensureSystemContainer).toHaveBeenCalledTimes(1));
  expect(ensureSystemContainer.mock.calls[0]?.[0]).toBe(V2_SLOT);
});
