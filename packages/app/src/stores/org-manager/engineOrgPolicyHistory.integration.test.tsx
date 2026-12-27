import { expect, test } from "bun:test";
import type {
  OrganizationGroupPolicyHistory,
  OrganizationPolicyGroupChange,
} from "@tearleads/client-sdk";
import { createEngineOrgManagerActions } from "@tearleads/client-sdk/engine-workflows";
import type { EngineOrgReadModelResult } from "@tearleads/core/engine-wasm";
import {
  createTestTearleads,
  createWorkflowTransportHarness,
  makeBaseSyncStatus,
  makeOrgReadModelStateFixture,
  makeOrgReadModelUserFixture,
} from "../../../test/helpers/engineIntegrationHarness";

type WorkflowInput = Readonly<Record<string, unknown>>;

function group(groupId: string, name: string, isBuiltin: boolean) {
  return {
    createdAt: "2026-01-01T00:00:00Z",
    groupId,
    isBuiltin,
    keyEpoch: 1,
    keyFingerprint: null,
    memberCount: 1,
    membersStateHash: `members-of-${groupId}`,
    name,
    nameUnreadable: false,
    stateHash: `head-of-${groupId}`,
    stateVersion: 1,
  };
}

const READ_MODEL: EngineOrgReadModelResult = {
  appliedCursor: "cur-1",
  dataUsage: null,
  directoryUsers: [makeOrgReadModelUserFixture()],
  grants: [],
  groupMembers: [
    {
      groupId: "grp-team",
      role: "admin",
      stateHash: "head-of-grp-team",
      userId: "user-1",
    },
  ],
  groups: [
    group("grp-admins", "Admins", true),
    group("grp-members", "Members", true),
    group("grp-team", "Team", false),
  ],
  organizationId: "org-1",
  paused: false,
  requesterIsAdmin: false,
  state: makeOrgReadModelStateFixture(),
};

type GroupEntry = OrganizationGroupPolicyHistory["entries"][number];

const JOINED: GroupEntry["changes"][number] = {
  changeType: "added",
  nextRole: "admin",
  previousRole: null,
  userId: "user-1",
};

const ENTRY: GroupEntry = {
  changes: [JOINED],
  createdAt: "2026-01-01T00:00:01Z",
  keyEpoch: 1,
  memberCount: 1,
  signedAt: "2026-01-01T00:00:00Z",
  signerUserId: "user-1",
  signerUserKeyFingerprint: "sig-fp-1",
  stateHash: "state-1",
  version: 1,
};

const GROUP_CREATED: OrganizationPolicyGroupChange = {
  changes: [JOINED],
  changeType: "created",
  grantChanges: [
    { containerId: "c-root", nextAccess: "admin", previousAccess: null },
  ],
  groupId: "grp-admins",
  keyEpoch: 1,
  previousKeyEpoch: null,
  previousVersion: null,
  version: 1,
};

/** Runs `use` with the history pages that `answer` gives. */
async function withHistory(
  answer: (input: WorkflowInput) => WorkflowInput | Error,
  use: (
    actions: ReturnType<typeof createEngineOrgManagerActions>,
    asked: WorkflowInput[],
  ) => Promise<void>,
  {
    hasReadModel = true,
    hasSession = true,
  }: { readonly hasReadModel?: boolean; readonly hasSession?: boolean } = {},
): Promise<void> {
  const tearleads = await createTestTearleads({
    authenticated: true,
    organizationId: "org-1",
    userId: "user-1",
  });
  const asked: WorkflowInput[] = [];
  const { client } = createWorkflowTransportHarness({
    onCommand: (command) => {
      if (command.method === "getOrgReadModel") {
        return {
          kind: "orgReadModel",
          readModel: hasReadModel ? READ_MODEL : { ...READ_MODEL, state: null },
        };
      }
      if (command.method === "getLocalPolicyHistoryPage") {
        return {
          kind: "localPolicyHistoryPage",
          page: null,
        };
      }
      return command.method === "syncStatus"
        ? {
            kind: "syncStatus",
            status: makeBaseSyncStatus({ authenticated: hasSession }),
          }
        : { kind: "closed" };
    },
    onWorkflow: (_kind, operation, input) => {
      if (operation !== "loadPolicyHistoryPage") {
        // Without a read model there is also no server to sync one from.
        return hasReadModel
          ? { data: {}, ok: true }
          : { error: "connection lost", ok: false };
      }
      asked.push(input);
      const page = answer(input);
      return page instanceof Error
        ? { error: page.message, ok: false }
        : { data: page, ok: true };
    },
  });
  try {
    const actions = createEngineOrgManagerActions({
      apiBaseUrl: "https://api.example.test",
      client,
      tearleads,
    });
    await use(actions, asked);
  } finally {
    await client.close();
    tearleads.dispose();
  }
}

const UNAVAILABLE = "Older policy history is unavailable";

/** Null would say that the history ends there. */
async function expectOlderPagesToFail(
  actions: ReturnType<typeof createEngineOrgManagerActions>,
): Promise<void> {
  await expect(actions.loadPolicyHistory(2)).rejects.toThrow(UNAVAILABLE);
  await expect(
    actions.loadGroupPresentationDetails("grp-team", 2),
  ).rejects.toThrow(UNAVAILABLE);
}

test("the organization's history is read at its newest head", () =>
  withHistory(
    () => ({
      entries: [{ ...ENTRY, groupChanges: [GROUP_CREATED] }],
      nextBeforeVersion: 4,
    }),
    async (actions, asked) => {
      expect(await actions.loadPolicyHistory()).toEqual({
        entries: [{ ...ENTRY, groupChanges: [GROUP_CREATED] }],
        nextBeforeVersion: 4,
        organizationId: "org-1",
        principalId: "org-1",
        principalType: "organization",
      });
      await actions.loadPolicyHistory(4);
      expect(asked).toHaveLength(2);
      expect(asked[0]).toMatchObject({
        organizationId: "org-1",
        pinnedStateHash: "org-hash-1",
        principalId: "org-1",
        principalType: "organization",
      });
      expect(asked[0]).not.toHaveProperty("beforeVersion");
      expect(asked[1]).toMatchObject({ beforeVersion: 4 });
    },
  ));

test("a group's history is read up to its listed state", () =>
  withHistory(
    () => ({ entries: [ENTRY], nextBeforeVersion: null }),
    async (actions, asked) => {
      const team = await actions.loadGroupPresentationDetails("grp-team");
      expect(team.members?.members).toHaveLength(1);
      expect(team.policyHistory).toEqual({
        entries: [ENTRY],
        groupId: "grp-team",
        nextBeforeVersion: null,
        organizationId: "org-1",
        principalId: "grp-team",
        principalType: "group",
      });
      expect(asked[0]).toMatchObject({ pinnedStateHash: "head-of-grp-team" });
      // Which group is Admins is not for the server's list to say.
      expect(JSON.stringify(asked[0])).not.toContain("grp-admins");

      const older = await actions.loadGroupPresentationDetails("grp-team", 2);
      expect(older.members).toBeNull();
      expect(asked[1]).toMatchObject({ beforeVersion: 2 });
    },
  ));

test("a history the server did not answer for leaves the members on screen", () =>
  withHistory(
    () => ({ entries: null, nextBeforeVersion: null }),
    async (actions) => {
      expect(await actions.loadPolicyHistory()).toBeNull();
      const team = await actions.loadGroupPresentationDetails("grp-team");
      expect(team.members?.members).toHaveLength(1);
      expect(team.policyHistory).toBeNull();
    },
  ));

test.each([
  ["session", { hasSession: false }, 1],
  ["read model", { hasReadModel: false }, undefined],
] as const)(
  "without a %s the newest page is absent, an older one fails, and the server is not asked",
  (_missing, without, members) =>
    withHistory(
      () => new Error("the server was asked"),
      async (actions, asked) => {
        expect(await actions.loadPolicyHistory()).toBeNull();
        const team = await actions.loadGroupPresentationDetails("grp-team");
        // What the read model says of the group stays on screen.
        expect(team.members?.members.length).toBe(members);
        expect(team.policyHistory).toBeNull();
        expect(team.policyHistoryError).toBeUndefined();
        await expectOlderPagesToFail(actions);
        expect(asked).toEqual([]);
      },
      without,
    ),
);

test("an older page of a group that is gone fails", () =>
  withHistory(
    () => new Error("nothing says which head to ask for"),
    async (actions, asked) => {
      const gone = await actions.loadGroupPresentationDetails("grp-gone");
      expect(gone.policyHistory).toBeNull();
      await expect(
        actions.loadGroupPresentationDetails("grp-gone", 2),
      ).rejects.toThrow(UNAVAILABLE);
      expect(asked).toEqual([]);
    },
  ));

test("a deleted group without details keeps what the directory says of it", () => {
  const withheld = { ...GROUP_CREATED, changes: null, grantChanges: null };
  return withHistory(
    () => ({
      entries: [{ ...ENTRY, groupChanges: [withheld, GROUP_CREATED] }],
      nextBeforeVersion: null,
    }),
    async (actions) => {
      const history = await actions.loadPolicyHistory();
      expect(history?.entries[0]?.groupChanges).toEqual([
        withheld,
        GROUP_CREATED,
      ]);
    },
  );
});

test("a group's details are withheld as a whole or not at all", async () => {
  for (const half of [{ changes: null }, { grantChanges: null }]) {
    await withHistory(
      () => ({
        entries: [{ ...ENTRY, groupChanges: [{ ...GROUP_CREATED, ...half }] }],
        nextBeforeVersion: null,
      }),
      async (actions) => {
        await expect(actions.loadPolicyHistory()).rejects.toThrow(
          "grantChanges",
        );
      },
    );
  }
});

test("a refused history is an error, not an absent one", () =>
  withHistory(
    () => new Error("keying verification refused"),
    async (actions) => {
      const refused = "keying verification refused";
      await expect(actions.loadPolicyHistory()).rejects.toThrow(refused);
      const team = await actions.loadGroupPresentationDetails("grp-team");
      expect(team.members?.members).toHaveLength(1);
      expect(team.policyHistory).toBeNull();
      expect(team.policyHistoryError).toBe(refused);
      await expect(
        actions.loadGroupPresentationDetails("grp-team", 2),
      ).rejects.toThrow(refused);
    },
  ));

test("a page the app could not show is refused", () =>
  withHistory(
    () => ({
      entries: [{ ...ENTRY, changes: [{ ...JOINED, nextRole: "owner" }] }],
      nextBeforeVersion: null,
    }),
    async (actions) => {
      await expect(actions.loadPolicyHistory()).rejects.toThrow("nextRole");
    },
  ));

test("groupDetailsStatus is validated and preserved on organization policy history", async () => {
  const ready = { ...GROUP_CREATED, groupDetailsStatus: "ready" as const };
  const pending = {
    ...GROUP_CREATED,
    changes: null,
    grantChanges: null,
    groupDetailsStatus: "pending" as const,
  };
  const unavailable = {
    ...GROUP_CREATED,
    changes: null,
    grantChanges: null,
    groupDetailsStatus: "unavailable" as const,
  };
  await withHistory(
    () => ({
      entries: [{ ...ENTRY, groupChanges: [ready, pending, unavailable] }],
      nextBeforeVersion: null,
    }),
    async (actions) => {
      const history = await actions.loadPolicyHistory();
      expect(history?.entries[0]?.groupChanges).toEqual([
        ready,
        pending,
        unavailable,
      ]);
    },
  );
  await withHistory(
    () => ({
      entries: [
        {
          ...ENTRY,
          groupChanges: [{ ...GROUP_CREATED, groupDetailsStatus: "pending" }],
        },
      ],
      nextBeforeVersion: null,
    }),
    async (actions) => {
      await expect(actions.loadPolicyHistory()).rejects.toThrow(
        "groupDetailsStatus",
      );
    },
  );
});

test("loadLocalPolicyHistory reads local verified snapshots offline without a session", async () => {
  const tearleads = await createTestTearleads({
    authenticated: true,
    organizationId: "org-1",
    userId: "user-1",
  });
  let localCalls = 0;
  let remoteCalls = 0;
  const { client } = createWorkflowTransportHarness({
    onCommand: (command) => {
      if (command.method === "getOrgReadModel") {
        return { kind: "orgReadModel", readModel: READ_MODEL };
      }
      if (command.method === "getLocalPolicyHistoryPage") {
        localCalls += 1;
        return {
          kind: "localPolicyHistoryPage",
          page: {
            entries: [
              {
                ...ENTRY,
                groupChanges: [
                  {
                    ...GROUP_CREATED,
                    changes: null,
                    grantChanges: null,
                    groupDetailsStatus: "pending",
                  },
                ],
              },
            ],
            isComplete: false,
            nextBeforeVersion: null,
            principalId: "org-1",
            principalType: "organization",
          },
        };
      }
      return {
        kind: "syncStatus",
        status: makeBaseSyncStatus({ authenticated: false }),
      };
    },
    onWorkflow: () => {
      remoteCalls += 1;
      return { error: "should not call server", ok: false };
    },
  });
  try {
    const actions = createEngineOrgManagerActions({
      apiBaseUrl: "https://api.example.test",
      client,
      tearleads,
    });
    const local = await actions.loadLocalPolicyHistory();
    expect(localCalls).toBe(1);
    expect(remoteCalls).toBe(0);
    expect(local?.isComplete).toBe(false);
    expect(local?.entries[0]?.groupChanges?.[0]).toMatchObject({
      changes: null,
      grantChanges: null,
      groupDetailsStatus: "pending",
      groupId: "grp-admins",
    });
  } finally {
    await client.close();
    tearleads.dispose();
  }
});
