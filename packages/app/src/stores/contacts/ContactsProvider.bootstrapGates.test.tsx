import { afterEach, expect, mock, spyOn, test } from "bun:test";
import type { UserSystemContainer } from "@tearleads/app-domain/stores/systemContainers";
import type {
  ContainerContentsStore,
  ContainerNode,
} from "@tearleads/client-sdk";
import { cleanup, render } from "@testing-library/react";
import * as TearleadsProvider from "../../providers/sdk/TearleadsProvider";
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

function contactsSpec(
  systemSlot: UserSystemContainer["systemSlot"],
  preEnrollmentSystemSlots?: ReadonlyArray<UserSystemContainer["systemSlot"]>,
): UserSystemContainer {
  return {
    icon: "theme:address-book",
    kind: "contacts",
    ...(preEnrollmentSystemSlots ? { preEnrollmentSystemSlots } : {}),
    name: "Contacts",
    provisionedAtOrganizationCreation: false,
    systemSlot,
  };
}

function contactsNode(
  id: string,
  slot: UserSystemContainer["systemSlot"],
  status: ContainerNode["syncState"]["status"],
): ContainerNode {
  return {
    effectiveAccessLevel: "admin",
    icon: "theme:address-book",
    id,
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
      status,
    },
    systemSlot: slot,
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
    state: {
      containerId: "root-1",
      documentContainerId: "root-1",
      domainScope: {},
    },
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

test("ContactsProvider never creates Contacts on its own and waits for SystemBootstrapProvider", async () => {
  const v2Key = [new Uint8Array(32).fill(0x22)];
  const localV1 = [contactsNode("local-v1", V1_SLOT, "local-only")];
  const scenarios = [
    // Fresh sign-in with v2 keys ready before the account's Contacts folder
    // (which may sit on v1 or v2) has been listed: opening Contacts must not
    // race SystemBootstrapProvider by queuing a second folder on v2.
    {
      nodes: [],
      systemContainers: [contactsSpec(V2_SLOT, [V1_SLOT])],
      userEncryptionSecretKeys: v2Key,
    },
    // While user encryption keys are still hydrating over a local-only v1 node.
    {
      nodes: localV1,
      systemContainers: [contactsSpec(V1_SLOT)],
      userEncryptionSecretKeys: [],
    },
    // When a local-only legacy v1 node exists alongside v2 keys.
    {
      nodes: localV1,
      systemContainers: [contactsSpec(V2_SLOT, [V1_SLOT])],
      userEncryptionSecretKeys: v2Key,
    },
  ];
  for (const scenario of scenarios) {
    const { ensureSystemContainer } = mountContactsProvider(scenario);
    await flush();
    expect(ensureSystemContainer).not.toHaveBeenCalled();
    cleanup();
    mock.restore();
  }
});
