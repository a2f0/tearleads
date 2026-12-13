import { expect, test } from "bun:test";
import { UnreadablePrincipalMutationError } from "@tearleads/client-sdk";
import type { EngineOrgReadModelResult } from "@tearleads/core/engine-wasm";
import {
  createTestTearleads,
  createWorkflowTransportHarness,
  openWasmEngineClientForTest,
} from "../../../test/helpers/engineIntegrationHarness";
import { listEngineLocalOrganizations } from "../../providers/engine/engineLocalOrganizations";
import {
  listEngineOrgSyncPauses,
  setEngineOrgSyncPause,
  subscribeEngineOrgSyncPauses,
} from "../../providers/engine/engineOrgQueries";
import { projectEngineDirectoryAndGroups } from "../../providers/engine/engineOrgReadModelAdapter";
import { readRecordField } from "../../providers/engine/engineRemoteWorkflow";
import { createEngineOrgManagerActions } from "./engineOrgManagerActions";

const SAMPLE_READ_MODEL: EngineOrgReadModelResult = {
  appliedCursor: "cur-1",
  dataUsage: {
    blobByteLength: 1024,
    blobCount: 2,
    categoryBreakdownJson: JSON.stringify([
      { byteLength: 512, category: "user", documentCount: 3, updateCount: 7 },
    ]),
    documentByteLength: 512,
    documentCount: 3,
    documentUpdateCount: 7,
    projectionVersion: 1,
    refreshedAt: "2026-01-01T00:00:00Z",
    totalByteLength: 1536,
  },
  directoryUsers: [
    {
      encapsulationKeyFingerprint: "enc-fp-1",
      isPersonalOrganizationOwner: true,
      joinedAt: "2026-01-01T00:00:00Z",
      profileDocumentId: "doc-prof-1",
      signingKeyFingerprint: "sig-fp-1",
      sortOrder: 0,
      status: "active",
      twoFactorRequired: true,
      updatedAt: "2026-01-01T00:00:00Z",
      userId: "user-1",
    },
  ],
  grants: [
    {
      accessLevel: "admin",
      containerId: "c-root",
      depth: 0,
      isBuiltin: true,
      parentId: null,
      signingKeyFingerprint: null,
      subjectId: "grp-admins",
      subjectType: "group",
      updatedAt: "2026-01-01T00:00:00Z",
    },
  ],
  groupMembers: [
    {
      groupId: "grp-admins",
      role: "admin",
      sortOrder: 0,
      stateHash: "hash-g1",
      userId: "user-1",
    },
  ],
  groups: [
    {
      groupId: "grp-admins",
      isBuiltin: true,
      keyEpoch: 1,
      memberCount: 1,
      membersStateHash: "hash-gm1",
      name: "Admins",
      sortOrder: 0,
      stateHash: "hash-g1",
      stateVersion: 1,
    },
    {
      groupId: "grp-members",
      isBuiltin: true,
      keyEpoch: 2,
      memberCount: 1,
      membersStateHash: "hash-mm1",
      name: "Members",
      sortOrder: 1,
      stateHash: "hash-m1",
      stateVersion: 2,
    },
  ],
  organizationId: "org-1",
  paused: false,
  state: {
    cursor: "cur-1",
    memberGroupId: "grp-members",
    memberGroupStateHash: "hash-m1",
    organizationId: "org-1",
    organizationKeyEpoch: 1,
    organizationKeyFingerprint: "org-fp-1",
    organizationMemberCount: 1,
    organizationStateHash: "org-hash-1",
    organizationStateVersion: 1,
    profileDocumentId: "doc-org-prof",
    updatedAt: "2026-01-01T00:00:00Z",
  },
};

test("WASM Rust SQLite handles local organizations, org sync pauses, device data usage, and empty policy journal", async () => {
  const client = await openWasmEngineClientForTest({
    runtimePeerSeed: "wave7b-org-wasm-peer",
  });
  const tearleads = await createTestTearleads({
    authenticated: true,
    organizationId: "org-wasm-1",
    userId: "user-wasm-1",
  });
  try {
    await client.dispatch({
      method: "upsertContainer",
      params: {
        displayName: "Org Root",
        id: "c-org-root",
        organizationId: "org-wasm-1",
      },
    });
    const localOrgs = await listEngineLocalOrganizations(client, "user-wasm-1");
    expect(localOrgs.some((o) => o.organizationId === "org-wasm-1")).toBe(true);

    let pauseEvents = 0;
    const unsub = subscribeEngineOrgSyncPauses(client, () => {
      pauseEvents += 1;
    });
    const pauseRes = await setEngineOrgSyncPause(client, "org-wasm-1", true);
    expect(pauseRes.status).toBe("updated");
    expect(pauseEvents).toBe(1);
    expect((await listEngineOrgSyncPauses(client)).has("org-wasm-1")).toBe(
      true,
    );
    unsub();

    const actions = createEngineOrgManagerActions({
      apiBaseUrl: "https://api.example.test",
      client,
      tearleads,
    });
    const deviceUsage = await actions.loadDeviceDataUsage();
    expect(deviceUsage).not.toBeNull();
    expect(await actions.readPendingPolicyMutation("org-wasm-1")).toBeNull();
  } finally {
    await client.close();
    tearleads.dispose();
  }
});

test("org manager actions and policy journal workflows route through EngineClient", async () => {
  const tearleads = await createTestTearleads({
    authenticated: true,
    organizationId: "org-1",
    userId: "user-1",
  });
  let journalMode: "empty" | "unreadable" = "unreadable";

  const harness = createWorkflowTransportHarness({
    onCommand: (command) => {
      if (command.method === "getOrgReadModel") {
        return { kind: "orgReadModel", readModel: SAMPLE_READ_MODEL };
      }
      if (command.method === "listContainers") {
        return {
          containers: [
            {
              displayName: "Workspace",
              effectiveAccessLevel: "admin",
              id: "c-root",
              localUpdatedAt: "2026-01-01T00:00:00Z",
              organizationId: "org-1",
              parentId: null,
              rootLaneMember: true,
              systemSlot: null,
            },
          ],
          kind: "containers",
        };
      }
      if (command.method === "getPolicyJournalStatus") {
        return journalMode === "unreadable"
          ? {
              kind: "policyJournalStatus",
              status: {
                reason: "format",
                recordId: "rec-bad-1",
                status: "unreadable",
              },
            }
          : { kind: "policyJournalStatus", status: { status: "empty" } };
      }
      if (command.method === "abandonPolicyJournal") {
        return { abandoned: true, kind: "policyJournalAbandoned" };
      }
      if (command.method === "discardUnreadablePolicyJournal") {
        return { discarded: true, kind: "policyJournalDiscarded" };
      }
      return { kind: "closed" };
    },
    onWorkflow: (_kind, operation, input) => {
      if (operation === "syncReadModel" || operation === "syncDataUsage") {
        return { data: { outcome: "synced" }, ok: true };
      }
      if (operation === "updateOrgProfile") {
        return {
          data: { organizationId: "org-1", profileDocumentId: "doc-org-2" },
          ok: true,
        };
      }
      if (
        operation === "updateRosterEntry" ||
        operation === "setRosterTwoFactorRequired"
      ) {
        return {
          data: {
            rosterUser: {
              createdAt: "2026-01-01T00:00:00Z",
              disabledAt: null,
              disabledByUserId: null,
              encapsulationKeyFingerprint: "e".repeat(64),
              isPersonalOrganizationOwner: true,
              isSelf: true,
              joinedAt: "2026-01-01T00:00:00Z",
              leaveRequest: null,
              profileDocumentId: "doc-prof-2",
              signingKeyFingerprint: "a".repeat(64),
              status: "active",
              twoFactorRequired: true,
              updatedAt: "2026-01-02T00:00:00Z",
              userId: "user-1",
            },
          },
          ok: true,
        };
      }
      if (operation === "loadPolicyHistory") {
        return {
          data: {
            head: {
              keyEpoch: 1,
              keyFingerprint: "fp-1",
              principalId: String(
                readRecordField(input, "principalId") ?? "org-1",
              ),
              stateHash: "hash-1",
              version: 3,
            },
          },
          ok: true,
        };
      }
      if (operation === "policyJournalRecover") {
        return { data: { outcome: "recovered" }, ok: true };
      }
      return { data: {}, ok: true };
    },
  });

  try {
    const actions = createEngineOrgManagerActions({
      apiBaseUrl: "https://api.example.test",
      client: harness.client,
      tearleads,
    });
    const dir = await actions.loadDirectoryAndGroups();
    expect(dir?.directory.organizationId).toBe("org-1");
    expect(dir?.groups).toHaveLength(2);
    expect((await actions.loadGrants())?.grants[0]?.containerDisplayName).toBe(
      "Workspace",
    );
    expect(
      (await actions.loadGroupMembers("grp-admins"))?.members,
    ).toHaveLength(1);
    expect(
      (await actions.loadGroupContainers("grp-admins"))?.containers,
    ).toHaveLength(1);
    expect((await actions.loadUserDetail("user-1"))?.user.userId).toBe(
      "user-1",
    );
    expect((await actions.loadDataUsage())?.documents.documentCount).toBe(3);
    expect((await actions.updateProfile("doc-org-2"))?.profileDocumentId).toBe(
      "doc-org-2",
    );
    expect(
      (await actions.updateRosterEntry("user-1", "doc-prof-2"))?.userId,
    ).toBe("user-1");
    expect(
      (await actions.setRosterTwoFactorRequired("user-1", true))?.userId,
    ).toBe("user-1");
    // Policy history fails closed (null) rather than fabricating signer metadata.
    expect(await actions.loadPolicyHistory()).toBeNull();
    expect(
      (await actions.loadGroupPresentationDetails("grp-admins")).policyHistory,
    ).toBeNull();
    // Legacy policy/grant mutations fail closed when legacy SQLite is closed.
    await expect(actions.createGroup("Blocked")).rejects.toThrow(
      "rust-engine-only mode",
    );

    await expect(
      actions.readPendingPolicyMutation("org-1"),
    ).rejects.toBeInstanceOf(UnreadablePrincipalMutationError);
    expect(
      await actions.discardUnreadablePolicyMutation({
        acknowledgeUnknownOutcome: true,
        organizationId: "org-1",
        recordId: "rec-bad-1",
      }),
    ).toBe(true);
    journalMode = "empty";
    expect(await actions.readPendingPolicyMutation("org-1")).toBeNull();
    await actions.retryPendingPolicyMutation("org-1");

    // A non-Admins group admin must NOT be treated as an org admin.
    const baseUser = SAMPLE_READ_MODEL.directoryUsers[0];
    expect(baseUser).toBeDefined();
    if (baseUser) {
      const nonAdminProjection = projectEngineDirectoryAndGroups(
        {
          ...SAMPLE_READ_MODEL,
          directoryUsers: [
            {
              ...baseUser,
              isPersonalOrganizationOwner: false,
              userId: "user-team-lead",
            },
          ],
          groupMembers: [
            {
              groupId: "grp-team",
              role: "admin",
              sortOrder: 0,
              stateHash: "hash-t1",
              userId: "user-team-lead",
            },
          ],
          groups: [
            ...SAMPLE_READ_MODEL.groups,
            {
              groupId: "grp-team",
              isBuiltin: false,
              keyEpoch: 1,
              memberCount: 1,
              membersStateHash: "hash-tm1",
              name: "Team",
              sortOrder: 2,
              stateHash: "hash-t1",
              stateVersion: 1,
            },
          ],
        },
        "user-team-lead",
      );
      expect(nonAdminProjection?.directory.currentUser.isOrgAdmin).toBe(false);
    }
  } finally {
    await harness.client.close();
    tearleads.dispose();
  }
});
