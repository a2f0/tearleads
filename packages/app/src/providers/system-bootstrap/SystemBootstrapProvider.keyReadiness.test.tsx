import { afterEach, expect, mock, spyOn, test } from "bun:test";
import type { UserSystemContainer } from "@tearleads/app-domain/stores/systemContainers";
import type {
  ContainerContentsStore,
  ContainerNode,
} from "@tearleads/client-sdk";
import { cleanup, render, waitFor } from "@testing-library/react";
import * as DeviceFirstProvider from "../../stores/device-first/DeviceFirstProvider";
import * as TearleadsProvider from "../sdk/TearleadsProvider";
import * as PrimaryOrg from "../sdk/usePrimaryLocalOrganization";
import { SystemBootstrapProvider } from "./SystemBootstrapProvider";
import * as UserSystemContainersProvider from "./UserSystemContainersProvider";

afterEach(() => {
  cleanup();
  mock.restore();
});

const V1_SLOT =
  "sys_v1_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" as UserSystemContainer["systemSlot"];
const V2_SLOT =
  "sys_v1_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" as UserSystemContainer["systemSlot"];

const flush = () => new Promise((resolve) => setTimeout(resolve, 25));

const ROOT_NODE: ContainerNode = {
  effectiveAccessLevel: "admin",
  icon: null,
  id: "root-1",
  kind: "container",
  name: "Root",
  organizationId: "org-1",
  parentId: null,
  syncState: {
    category: null,
    lastError: null,
    pendingAttachmentBytes: 0,
    pendingAttachmentCount: 0,
    pendingUpdateCount: 0,
    refusalCode: null,
    status: "synced",
  },
  systemSlot: null,
};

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

function createHarness(initial: {
  isAuthenticated: boolean;
  systemContainers: ReadonlyArray<UserSystemContainer>;
  userEncryptionSecretKeys: ReadonlyArray<Uint8Array>;
}) {
  let state = { ...initial };
  const buildRuntime = () =>
    ({
      auth: {
        defaultOrganizationId: "org-1",
        isAuthenticated: state.isAuthenticated,
        organizationId: "org-1",
        userId: state.isAuthenticated ? "user-1" : null,
      },
      crypto: {
        signingFingerprint: "fp-1",
        userEncryptionSecretKeys: state.userEncryptionSecretKeys,
      },
      infra: { dbId: "db-1", dbStatus: "ready" },
      state: { containerId: "root-1", domainScope: {}, online: true },
    }) as unknown as ReturnType<typeof TearleadsProvider.useTearleadsRuntime>;
  let runtime = buildRuntime();
  const snapshot = { nodes: [ROOT_NODE], ready: true };
  const ensureSystemContainer = mock(
    (..._args: Parameters<ContainerContentsStore["ensureSystemContainer"]>) =>
      Promise.resolve(null),
  );
  const containerStore = {
    ensureSystemContainer,
    getSnapshot: () => snapshot,
    refreshRootLane: mock(() => Promise.resolve(true)),
    subscribe: () => () => undefined,
  } as unknown as ContainerContentsStore;
  const tearleads = {
    documents: { subscribe: () => () => undefined },
    log: () => undefined,
    logError: () => undefined,
  };

  spyOn(TearleadsProvider, "useTearleads").mockReturnValue(
    tearleads as unknown as ReturnType<typeof TearleadsProvider.useTearleads>,
  );
  spyOn(TearleadsProvider, "useTearleadsRuntime").mockImplementation(
    () => runtime,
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
  ).mockImplementation(() => state.systemContainers);

  const view = render(
    <SystemBootstrapProvider>
      <div />
    </SystemBootstrapProvider>,
  );

  return {
    ensureSystemContainer,
    update(next: Partial<typeof state>) {
      state = { ...state, ...next };
      runtime = buildRuntime();
      view.rerender(
        <SystemBootstrapProvider>
          <div />
        </SystemBootstrapProvider>,
      );
    },
  };
}

test("waits while authenticated user encryption keys hydrate instead of bootstrapping fallback v1 Contacts", async () => {
  const harness = createHarness({
    isAuthenticated: true,
    systemContainers: [contactsSpec(false)],
    userEncryptionSecretKeys: [],
  });

  await flush();
  expect(harness.ensureSystemContainer).not.toHaveBeenCalled();

  harness.update({
    systemContainers: [contactsSpec(true)],
    userEncryptionSecretKeys: [new Uint8Array(32).fill(0x22)],
  });

  await waitFor(() =>
    expect(harness.ensureSystemContainer).toHaveBeenCalledTimes(1),
  );
  expect(harness.ensureSystemContainer.mock.calls[0]?.[0]).toBe(V2_SLOT);
});

test("bootstraps local Contacts immediately when unauthenticated", async () => {
  const harness = createHarness({
    isAuthenticated: false,
    systemContainers: [contactsSpec(false)],
    userEncryptionSecretKeys: [],
  });

  await waitFor(() =>
    expect(harness.ensureSystemContainer).toHaveBeenCalledTimes(1),
  );
  expect(harness.ensureSystemContainer.mock.calls[0]?.[0]).toBe(V1_SLOT);
});
