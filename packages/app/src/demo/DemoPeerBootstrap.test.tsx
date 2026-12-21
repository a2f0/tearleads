import { afterEach, describe, expect, spyOn, test } from "bun:test";
import type {
  ContainerContentsSnapshot,
  ContainerInfo,
} from "@tearleads/client-sdk";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import type { PropsWithChildren } from "react";
import { createMockEngineClient } from "../../test/helpers/mockEngineClient";
import * as CryptoSessionProvider from "../providers/crypto/CryptoSessionProvider";
import * as UseIdentityEngineClient from "../providers/engine/useIdentityEngineClient";
import * as LogProvider from "../providers/logging/LogProvider";
import * as TearleadsProvider from "../providers/sdk/TearleadsProvider";
import * as DualPane from "../shell/pane/dual-pane";
import * as ContactsProvider from "../stores/contacts/ContactsProvider";
import * as DeviceFirstProvider from "../stores/device-first/DeviceFirstProvider";
import * as OrgManagerProvider from "../stores/org-manager/OrgManagerProvider";
import {
  directoryAndGroups,
  directoryUser,
  fakeRosterSeedActions,
  members,
} from "../stores/org-manager/rosterSeed.testUtils";
import { DemoPeerBootstrap } from "./DemoPeerBootstrap";
import * as VerifiedPeerUserId from "./useVerifiedPeerUserId";

const activeSpies: Array<{ mockRestore: () => void }> = [];

afterEach(() => {
  cleanup();
  while (activeSpies.length > 0) {
    activeSpies.pop()?.mockRestore();
  }
});

function createRuntimeSnapshot(input: {
  readonly defaultOrganizationId: string;
  readonly organizationId: string;
  readonly rootContainerId?: string | null | undefined;
}) {
  const rootContainerId =
    input.rootContainerId ?? `${input.organizationId}-root`;
  return {
    auth: {
      defaultOrganizationId: input.defaultOrganizationId,
      isAuthenticated: true,
      organizationId: input.organizationId,
      rootContainerId,
      userId: "user-1",
    },
    crypto: {
      encapsulationKeyPair: {
        privateKey: new Uint8Array([1]),
        publicKey: new Uint8Array([2]),
      },
      signingFingerprint: "fp-1",
      signingKeyPair: {
        privateKey: new Uint8Array([3]),
        publicKey: new Uint8Array([4]),
      },
    },
    infra: {
      dbStatus: "ready",
    },
    state: {
      containerId: rootContainerId,
      documentContainerId: rootContainerId,
      online: true,
    },
  } as unknown as ReturnType<typeof TearleadsProvider.useTearleadsRuntime>;
}

function createContainerSnapshot(input: {
  readonly organizationId: string;
  readonly ready?: boolean | undefined;
  readonly rootContainerId?: string | undefined;
}): ContainerContentsSnapshot {
  const rootContainerId =
    input.rootContainerId ?? `${input.organizationId}-root`;
  return {
    nodes: [
      {
        id: rootContainerId,
        kind: "container",
        metadataDocumentId: `${rootContainerId}-meta`,
        name: "/",
        organizationId: input.organizationId,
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
      },
    ],
    ready: input.ready ?? true,
  };
}

function createRemoteRootInfo(
  grants: ReadonlyArray<{
    readonly accessLevel: "read" | "write" | "admin";
    readonly subjectId: string;
    readonly subjectType: "group" | "user";
  }> = [],
): ContainerInfo {
  return {
    local: {
      createdAt: null,
      updatedAt: null,
    },
    remoteInfo: {
      grantRows: grants.map((grant) => ({
        ...grant,
        inherited: false,
        sourceContainerId: "personal-org-root",
      })),
      grants: [...grants],
      groups: [],
      syncCursors: [],
    },
  };
}

function setupDemoBootstrapMocks(input: {
  readonly actions: ReturnType<typeof fakeRosterSeedActions>["actions"];
  readonly containerSnapshot?: ContainerContentsSnapshot | undefined;
  readonly getRuntime: () => ReturnType<
    typeof TearleadsProvider.useTearleadsRuntime
  >;
  readonly loadContainerInfo?:
    | ((containerId: string) => Promise<ContainerInfo>)
    | undefined;
  readonly shareWithUser?:
    | ((
        containerId: string,
        userId: string,
        accessLevel: "read" | "write" | "admin",
      ) => Promise<boolean>)
    | undefined;
  readonly side?: "left" | "right" | undefined;
}) {
  const snapshot =
    input.containerSnapshot ??
    createContainerSnapshot({ organizationId: "personal-org" });
  const containerStore = {
    getSnapshot: () => snapshot,
    shareWithUser: input.shareWithUser ?? (async () => true),
    subscribe: () => () => undefined,
  };
  const tearleads = {
    containerContents: {
      loadContainerInfo: async ({ containerId }: { containerId: string }) =>
        input.loadContainerInfo
          ? input.loadContainerInfo(containerId)
          : createRemoteRootInfo(),
    },
  };
  const mockEngine = createMockEngineClient({
    dispatch: async (command) => {
      if (command.method === "getOrgReadModel") {
        const rootId =
          input.getRuntime().auth.rootContainerId ??
          input.getRuntime().state.containerId ??
          "personal-org-root";
        const info = input.loadContainerInfo
          ? await input.loadContainerInfo(rootId)
          : createRemoteRootInfo();
        const grants = (info.remoteInfo?.grants ?? []).map((grant) => ({
          accessLevel: grant.accessLevel,
          containerId: rootId,
          subjectId: grant.subjectId,
          subjectType: grant.subjectType,
        }));
        return {
          kind: "orgReadModel",
          readModel: { grants, groups: [], state: null, users: [] },
        };
      }
      return undefined;
    },
  });

  activeSpies.push(
    spyOn(UseIdentityEngineClient, "useIdentityEngineClient").mockReturnValue(
      mockEngine.client,
    ),
    spyOn(DualPane, "usePaneSide").mockReturnValue(input.side ?? "left"),
    spyOn(VerifiedPeerUserId, "useVerifiedPeerUserId").mockReturnValue(
      "peer-user-2",
    ),
    spyOn(CryptoSessionProvider, "useCryptoSession").mockReturnValue({
      isAuthenticated: true,
    } as unknown as ReturnType<typeof CryptoSessionProvider.useCryptoSession>),
    spyOn(LogProvider, "useLog").mockReturnValue({
      log: () => undefined,
      logError: () => undefined,
    } as unknown as ReturnType<typeof LogProvider.useLog>),
    spyOn(ContactsProvider, "ContactsProvider").mockImplementation(
      ({ children }: PropsWithChildren) => <>{children}</>,
    ),
    spyOn(ContactsProvider, "useContacts").mockReturnValue({
      canWrite: false,
      entries: [],
      importVerifiedUser: async () => null,
      ready: false,
      updateContact: async () => undefined,
    } as unknown as ReturnType<typeof ContactsProvider.useContacts>),
    spyOn(OrgManagerProvider, "OrgManagerProvider").mockImplementation(
      ({ children }: PropsWithChildren) => <>{children}</>,
    ),
    spyOn(OrgManagerProvider, "useOrgManagerActions").mockReturnValue(
      input.actions as unknown as ReturnType<
        typeof OrgManagerProvider.useOrgManagerActions
      >,
    ),
    spyOn(TearleadsProvider, "useTearleads").mockReturnValue(
      tearleads as unknown as ReturnType<typeof TearleadsProvider.useTearleads>,
    ),
    spyOn(TearleadsProvider, "useTearleadsRuntime").mockImplementation(
      input.getRuntime,
    ),
    spyOn(
      DeviceFirstProvider,
      "useDeviceFirstContainerContents",
    ).mockReturnValue({
      containerStore,
    } as unknown as ReturnType<
      typeof DeviceFirstProvider.useDeviceFirstContainerContents
    >),
  );
}

function settledRosterFixture() {
  return fakeRosterSeedActions({
    directoryAndGroups: directoryAndGroups({
      memberGroupId: "member-group",
      users: [
        directoryUser({
          profileDocumentId: "peer-profile-doc",
          status: "active",
          userId: "peer-user-2",
        }),
      ],
    }),
    members: members([]),
  });
}

describe("DemoPeerBootstrap", () => {
  test("never seeds the peer onto a non-personal organization roster", async () => {
    const fixture = fakeRosterSeedActions({
      directoryAndGroups: directoryAndGroups({
        memberGroupId: "member-group",
        users: [],
      }),
      members: members([]),
    });
    let directoryLoads = 0;
    const baseLoad = fixture.actions.loadDirectoryAndGroups;
    let runtime = createRuntimeSnapshot({
      defaultOrganizationId: "personal-org",
      organizationId: "custom-org",
    });
    setupDemoBootstrapMocks({
      actions: {
        ...fixture.actions,
        loadDirectoryAndGroups: async () => {
          directoryLoads += 1;
          return baseLoad();
        },
      },
      getRuntime: () => runtime,
    });

    const view = render(<DemoPeerBootstrap />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(directoryLoads).toBe(0);
    expect(fixture.calls.addUserToGroup).toBe(0);

    // Switching back to the personal org permits seeding.
    runtime = createRuntimeSnapshot({
      defaultOrganizationId: "personal-org",
      organizationId: "personal-org",
    });
    view.rerender(<DemoPeerBootstrap />);
    await waitFor(() => {
      expect(directoryLoads).toBeGreaterThanOrEqual(1);
      expect(fixture.calls.addUserToGroup).toBe(1);
    });
  });

  test("aborts an in-flight personal-org seed before writing if the pane switches to a custom org", async () => {
    const fixture = fakeRosterSeedActions({
      directoryAndGroups: directoryAndGroups({
        memberGroupId: "member-group",
        users: [],
      }),
      members: members([]),
    });
    const baseLoad = fixture.actions.loadDirectoryAndGroups;
    let releaseLoad!: () => void;
    const loadGate = new Promise<void>((resolve) => {
      releaseLoad = resolve;
    });
    let loadStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      loadStarted = resolve;
    });
    let runtime = createRuntimeSnapshot({
      defaultOrganizationId: "personal-org",
      organizationId: "personal-org",
    });
    setupDemoBootstrapMocks({
      actions: {
        ...fixture.actions,
        loadDirectoryAndGroups: async () => {
          loadStarted();
          await loadGate;
          return baseLoad();
        },
      },
      getRuntime: () => runtime,
    });

    const view = render(<DemoPeerBootstrap />);
    await started;

    // Switch to a custom org while loadDirectoryAndGroups is still in flight.
    runtime = createRuntimeSnapshot({
      defaultOrganizationId: "personal-org",
      organizationId: "custom-org",
    });
    view.rerender(<DemoPeerBootstrap />);

    await act(async () => {
      releaseLoad();
      await Promise.resolve();
    });
    expect(fixture.calls.addUserToGroup).toBe(0);
    expect(fixture.calls.ensureRosterProfileDocument).toBe(0);
  });

  test("grants Peer 2 read-only access to Peer 1's personal root once roster seeding settles", async () => {
    const fixture = settledRosterFixture();
    const shareCalls: Array<readonly [string, string, string]> = [];
    const runtime = createRuntimeSnapshot({
      defaultOrganizationId: "personal-org",
      organizationId: "personal-org",
    });
    setupDemoBootstrapMocks({
      actions: fixture.actions,
      getRuntime: () => runtime,
      shareWithUser: async (containerId, userId, accessLevel) => {
        shareCalls.push([containerId, userId, accessLevel]);
        return true;
      },
      side: "left",
    });

    render(<DemoPeerBootstrap />);
    await waitFor(() => {
      expect(shareCalls).toEqual([
        ["personal-org-root", "peer-user-2", "read"],
      ]);
    });
  });

  test("never shares Peer 2's root container with Peer 1", async () => {
    const fixture = settledRosterFixture();
    let infoLoads = 0;
    let shareCalls = 0;
    const runtime = createRuntimeSnapshot({
      defaultOrganizationId: "personal-org",
      organizationId: "personal-org",
    });
    setupDemoBootstrapMocks({
      actions: fixture.actions,
      getRuntime: () => runtime,
      loadContainerInfo: async () => {
        infoLoads += 1;
        return createRemoteRootInfo();
      },
      shareWithUser: async () => {
        shareCalls += 1;
        return true;
      },
      side: "right",
    });

    render(<DemoPeerBootstrap />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(infoLoads).toBe(0);
    expect(shareCalls).toBe(0);
  });

  test("aborts an in-flight root share before writing if Peer 1 switches to a custom org", async () => {
    const fixture = settledRosterFixture();
    let releaseInfo!: () => void;
    const infoGate = new Promise<void>((resolve) => {
      releaseInfo = resolve;
    });
    let infoStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      infoStarted = resolve;
    });
    let shareCalls = 0;
    let runtime = createRuntimeSnapshot({
      defaultOrganizationId: "personal-org",
      organizationId: "personal-org",
    });
    setupDemoBootstrapMocks({
      actions: fixture.actions,
      getRuntime: () => runtime,
      loadContainerInfo: async () => {
        infoStarted();
        await infoGate;
        return createRemoteRootInfo();
      },
      shareWithUser: async () => {
        shareCalls += 1;
        return true;
      },
      side: "left",
    });

    const view = render(<DemoPeerBootstrap />);
    await started;

    runtime = createRuntimeSnapshot({
      defaultOrganizationId: "personal-org",
      organizationId: "custom-org",
    });
    view.rerender(<DemoPeerBootstrap />);

    await act(async () => {
      releaseInfo();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(shareCalls).toBe(0);
  });

  test("does not downgrade an existing direct root grant for Peer 2", async () => {
    const fixture = settledRosterFixture();
    let infoLoads = 0;
    let shareCalls = 0;
    const runtime = createRuntimeSnapshot({
      defaultOrganizationId: "personal-org",
      organizationId: "personal-org",
    });
    setupDemoBootstrapMocks({
      actions: fixture.actions,
      getRuntime: () => runtime,
      loadContainerInfo: async () => {
        infoLoads += 1;
        return createRemoteRootInfo([
          {
            accessLevel: "write",
            subjectId: "peer-user-2",
            subjectType: "user",
          },
        ]);
      },
      shareWithUser: async () => {
        shareCalls += 1;
        return true;
      },
      side: "left",
    });

    render(<DemoPeerBootstrap />);
    await waitFor(() => {
      expect(infoLoads).toBe(1);
    });
    expect(shareCalls).toBe(0);
  });
});
