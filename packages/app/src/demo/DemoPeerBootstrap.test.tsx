import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import type { PropsWithChildren } from "react";
import * as CryptoSessionProvider from "../providers/crypto/CryptoSessionProvider";
import * as LogProvider from "../providers/logging/LogProvider";
import * as TearleadsProvider from "../providers/sdk/TearleadsProvider";
import * as DualPane from "../shell/pane/dual-pane";
import * as ContactsProvider from "../stores/contacts/ContactsProvider";
import * as OrgManagerProvider from "../stores/org-manager/OrgManagerProvider";
import {
  directoryAndGroups,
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
}) {
  return {
    auth: {
      defaultOrganizationId: input.defaultOrganizationId,
      isAuthenticated: true,
      organizationId: input.organizationId,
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
  } as unknown as ReturnType<typeof TearleadsProvider.useTearleadsRuntime>;
}

function setupDemoBootstrapMocks(input: {
  readonly actions: ReturnType<typeof fakeRosterSeedActions>["actions"];
  readonly getRuntime: () => ReturnType<
    typeof TearleadsProvider.useTearleadsRuntime
  >;
}) {
  activeSpies.push(
    spyOn(DualPane, "usePaneSide").mockReturnValue("left"),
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
    spyOn(TearleadsProvider, "useTearleadsRuntime").mockImplementation(
      input.getRuntime,
    ),
  );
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
});
