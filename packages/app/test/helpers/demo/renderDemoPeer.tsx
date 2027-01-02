import { spyOn } from "bun:test";
import type { ContainerContentsSnapshot } from "@tearleads/client-sdk";
import type { EngineFolderAccess } from "@tearleads/client-sdk/engine-workflows";
import { act, render } from "@testing-library/react";
import type { PropsWithChildren } from "react";
import { DemoPeerBootstrap } from "../../../src/demo/DemoPeerBootstrap";
import * as VerifiedPeerUserId from "../../../src/demo/useVerifiedPeerUserId";
import * as CryptoSessionProvider from "../../../src/providers/crypto/CryptoSessionProvider";
import * as UseIdentityEngineClient from "../../../src/providers/engine/useIdentityEngineClient";
import * as LogProvider from "../../../src/providers/logging/LogProvider";
import * as TearleadsProvider from "../../../src/providers/sdk/TearleadsProvider";
import * as DualPane from "../../../src/shell/pane/dual-pane";
import * as ContactsProvider from "../../../src/stores/contacts/ContactsProvider";
import * as DeviceFirstProvider from "../../../src/stores/device-first/DeviceFirstProvider";
import * as OrgManagerProvider from "../../../src/stores/org-manager/OrgManagerProvider";
import {
  directoryAndGroups,
  directoryUser,
  fakeRosterSeedActions,
  members,
} from "../../../src/stores/org-manager/rosterSeed.testUtils";
import {
  createIdleEngineSyncStatus,
  createMockEngineClient,
} from "../engine/mockEngineClient";
import type { RestoreList } from "../undoAfterEach";

type DemoOrganization = "custom-org" | "personal-org";

function runtimeIn(organizationId: DemoOrganization) {
  const rootContainerId = `${organizationId}-root`;
  return {
    auth: {
      defaultOrganizationId: "personal-org",
      isAuthenticated: true,
      organizationId,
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

const PERSONAL_ROOT: ContainerContentsSnapshot = {
  nodes: [
    {
      id: "personal-org-root",
      kind: "container",
      metadataDocumentId: "personal-org-root-meta",
      name: "/",
      organizationId: "personal-org",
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
  ready: true,
};

type RootGrant = Pick<
  Extract<EngineFolderAccess, { readonly status: "read" }>["grants"][number],
  "accessLevel" | "subjectId" | "subjectType"
>;

export interface DemoPeerOptions {
  readonly actions: ReturnType<typeof fakeRosterSeedActions>["actions"];
  readonly logError?: ((message: string, error?: unknown) => void) | undefined;
  /** The organization the pane starts in. */
  readonly organizationId?: DemoOrganization | undefined;
  /** What the engine answers when it is asked who can open the root. */
  readonly readGrants?: (() => Promise<ReadonlyArray<RootGrant>>) | undefined;
  readonly shareWithUser?:
    | ((
        containerId: string,
        userId: string,
        accessLevel: "read" | "write" | "admin",
      ) => Promise<boolean>)
    | undefined;
  readonly side?: "left" | "right" | undefined;
}

/** An engine that only says who can open the root. */
function rootAccessEngine(readGrants: DemoPeerOptions["readGrants"]) {
  // The client takes an answer with a number only once.
  let requestId = 0;
  return createMockEngineClient({
    dispatch: async (command) => {
      if (command.method !== "remoteContainerMutation") return undefined;
      requestId += 1;
      const grants = ((await readGrants?.()) ?? []).map((grant) => ({
        ...grant,
        inherited: false,
        sourceContainerId: "personal-org-root",
      }));
      return {
        kind: "syncStatus",
        status: createIdleEngineSyncStatus({
          lastWorkflowResult: {
            data: { grants, levels: [], status: "read" },
            kind: "remoteContainerMutation",
            ok: true,
            operation: "readFolderAccess",
            requestId,
          },
        }),
      };
    },
  }).client;
}

/** Renders the demo's seeders in a pane that has verified its peer. */
export function renderDemoPeer(restores: RestoreList, input: DemoPeerOptions) {
  let runtime = runtimeIn(input.organizationId ?? "personal-org");
  let { actions } = input;
  const containerStore = {
    getSnapshot: () => PERSONAL_ROOT,
    shareWithUser: input.shareWithUser ?? (async () => true),
    subscribe: () => () => undefined,
  };

  restores.push(
    spyOn(UseIdentityEngineClient, "useIdentityEngineClient").mockReturnValue(
      rootAccessEngine(input.readGrants),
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
      logError: input.logError ?? (() => undefined),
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
    spyOn(OrgManagerProvider, "useOrgManagerActions").mockImplementation(
      () =>
        actions as unknown as ReturnType<
          typeof OrgManagerProvider.useOrgManagerActions
        >,
    ),
    spyOn(TearleadsProvider, "useTearleads").mockReturnValue(
      {} as ReturnType<typeof TearleadsProvider.useTearleads>,
    ),
    spyOn(TearleadsProvider, "useTearleadsRuntime").mockImplementation(
      () => runtime,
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

  const view = render(<DemoPeerBootstrap />);
  return {
    openOrganization: (next: DemoOrganization) => {
      runtime = runtimeIn(next);
      view.rerender(<DemoPeerBootstrap />);
    },
    /** Gives the seeders new actions, as a changed store does. */
    replaceActions: (next: DemoPeerOptions["actions"]) => {
      actions = next;
      view.rerender(<DemoPeerBootstrap />);
    },
    unmount: view.unmount,
  };
}

/** Lets what is already resolved run. */
export async function settleDemoPeer() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

/** A roster that the peer is not on yet. */
export function emptyRosterFixture() {
  return fakeRosterSeedActions({
    directoryAndGroups: directoryAndGroups({
      memberGroupId: "member-group",
      users: [],
    }),
    members: members([]),
  });
}

/** A roster that the peer is on, which leaves nothing to seed. */
export function settledRosterFixture() {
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
