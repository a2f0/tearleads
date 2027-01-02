import { describe, expect, test } from "bun:test";
import { waitFor } from "@testing-library/react";
import { createDeferred } from "../../test/helpers/deferred";
import {
  emptyRosterFixture,
  renderDemoPeer,
  settleDemoPeer,
  settledRosterFixture,
} from "../../test/helpers/demo/renderDemoPeer";
import { undoAfterEach } from "../../test/helpers/undoAfterEach";

const restores = undoAfterEach();

describe("DemoPeerBootstrap", () => {
  test("never seeds the peer onto a non-personal organization roster", async () => {
    const fixture = emptyRosterFixture();
    let directoryLoads = 0;
    const baseLoad = fixture.actions.loadDirectoryAndGroups;
    const pane = renderDemoPeer(restores, {
      organizationId: "custom-org",
      actions: {
        ...fixture.actions,
        loadDirectoryAndGroups: async () => {
          directoryLoads += 1;
          return baseLoad();
        },
      },
    });

    await settleDemoPeer();
    expect(directoryLoads).toBe(0);
    expect(fixture.calls.addUserToGroup).toBe(0);

    // Switching back to the personal org permits seeding.
    pane.openOrganization("personal-org");
    await waitFor(() => {
      expect(directoryLoads).toBeGreaterThanOrEqual(1);
      expect(fixture.calls.addUserToGroup).toBe(1);
    });
  });

  test("aborts an in-flight personal-org seed before writing if the pane switches to a custom org", async () => {
    const fixture = emptyRosterFixture();
    const baseLoad = fixture.actions.loadDirectoryAndGroups;
    const started = createDeferred<void>();
    const gate = createDeferred<void>();
    const pane = renderDemoPeer(restores, {
      actions: {
        ...fixture.actions,
        loadDirectoryAndGroups: async () => {
          started.resolve();
          await gate.promise;
          return baseLoad();
        },
      },
    });

    await started.promise;

    // Switch to a custom org while loadDirectoryAndGroups is still in flight.
    pane.openOrganization("custom-org");

    gate.resolve();
    await settleDemoPeer();
    expect(fixture.calls.addUserToGroup).toBe(0);
    expect(fixture.calls.ensureRosterProfileDocument).toBe(0);
  });

  test("grants Peer 2 read-only access to Peer 1's personal root once roster seeding settles", async () => {
    const fixture = settledRosterFixture();
    const shareCalls: Array<readonly [string, string, string]> = [];
    renderDemoPeer(restores, {
      actions: fixture.actions,
      shareWithUser: async (containerId, userId, accessLevel) => {
        shareCalls.push([containerId, userId, accessLevel]);
        return true;
      },
    });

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
    renderDemoPeer(restores, {
      actions: fixture.actions,
      readGrants: async () => {
        infoLoads += 1;
        return [];
      },
      shareWithUser: async () => {
        shareCalls += 1;
        return true;
      },
      side: "right",
    });

    await settleDemoPeer();
    expect(infoLoads).toBe(0);
    expect(shareCalls).toBe(0);
  });

  test("aborts an in-flight root share before writing if Peer 1 switches to a custom org", async () => {
    const fixture = settledRosterFixture();
    const started = createDeferred<void>();
    const gate = createDeferred<void>();
    let shareCalls = 0;
    const pane = renderDemoPeer(restores, {
      actions: fixture.actions,
      readGrants: async () => {
        started.resolve();
        await gate.promise;
        return [];
      },
      shareWithUser: async () => {
        shareCalls += 1;
        return true;
      },
    });

    await started.promise;

    pane.openOrganization("custom-org");

    gate.resolve();
    await settleDemoPeer();
    expect(shareCalls).toBe(0);
  });

  test("does not downgrade an existing direct root grant for Peer 2", async () => {
    const fixture = settledRosterFixture();
    let infoLoads = 0;
    let shareCalls = 0;
    renderDemoPeer(restores, {
      actions: fixture.actions,
      readGrants: async () => {
        infoLoads += 1;
        return [
          {
            accessLevel: "write",
            subjectId: "peer-user-2",
            subjectType: "user",
          },
        ];
      },
      shareWithUser: async () => {
        shareCalls += 1;
        return true;
      },
    });

    await waitFor(() => {
      expect(infoLoads).toBe(1);
    });
    expect(shareCalls).toBe(0);
  });
});
