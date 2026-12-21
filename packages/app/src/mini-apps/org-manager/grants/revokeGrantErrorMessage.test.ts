import { expect, test } from "bun:test";
import {
  PendingPrincipalMutationError,
  PrincipalMutationOutcomeUnknownError,
  UnreadablePrincipalMutationError,
} from "@tearleads/client-sdk";
import {
  EngineLostError,
  EngineRemoteWorkflowError,
  WorkflowTimeoutError,
} from "@tearleads/client-sdk/engine-workflows";
import {
  makeDirectoryUser,
  makeGrant,
  makeGroup,
} from "./grantFixtures.testUtils";
import { formatRevokeGrantError } from "./revokeGrantErrorMessage";

test("names the user when revoking a user grant fails", () => {
  expect(
    formatRevokeGrantError(makeGrant(), {
      profileDisplayNamesByUserId: new Map([["user-bob", "Bob"]]),
    }),
  ).toBe("Bob still has access to this folder. Try again.");

  expect(
    formatRevokeGrantError(makeGrant({ userId: null, subjectId: "user-bob" }), {
      profileDisplayNamesByUserId: new Map([["user-bob", "  Bob  "]]),
    }),
  ).toBe("Bob still has access to this folder. Try again.");
});

test("falls back cleanly when a user grant has no display name", () => {
  expect(formatRevokeGrantError(makeGrant())).toBe(
    "This person still has access to this folder. Try again.",
  );
  expect(
    formatRevokeGrantError(makeGrant(), {
      profileDisplayNamesByUserId: new Map([["user-bob", "   "]]),
    }),
  ).toBe("This person still has access to this folder. Try again.");
});

test("uses grammatically correct copy for self grants without a profile name", () => {
  expect(
    formatRevokeGrantError(
      makeGrant({ subjectId: "user-self", userId: "user-self" }),
      { currentUserId: "user-self" },
    ),
  ).toBe("You still have access to this folder. Try again.");

  expect(
    formatRevokeGrantError(
      makeGrant({ subjectId: "user-self", userId: null }),
      {
        directory: {
          users: [makeDirectoryUser({ isSelf: true, userId: "user-self" })],
        },
      },
    ),
  ).toBe("You still have access to this folder. Try again.");

  expect(
    formatRevokeGrantError(
      makeGrant({ subjectId: "user-self", userId: "user-self" }),
      {
        currentUserId: "user-self",
        profileDisplayNamesByUserId: new Map([["user-self", "Alice"]]),
      },
    ),
  ).toBe("Alice still has access to this folder. Try again.");
});

test("names the group or falls back when revoking a group grant fails", () => {
  const groupGrant = makeGrant({
    groupId: "group-1",
    groupName: "Editors",
    subjectId: "group-1",
    subjectType: "group",
    userId: null,
  });

  expect(formatRevokeGrantError(groupGrant)).toBe(
    "Editors still has access to this folder. Try again.",
  );

  expect(
    formatRevokeGrantError(
      { ...groupGrant, groupId: null, groupName: "" },
      { groups: [makeGroup({ groupId: "group-1", name: "Design" })] },
    ),
  ).toBe("Design still has access to this folder. Try again.");

  expect(
    formatRevokeGrantError(groupGrant, {
      groups: [makeGroup({ groupId: "group-1", name: "Core Editors" })],
    }),
  ).toBe("Core Editors still has access to this folder. Try again.");

  expect(
    formatRevokeGrantError(groupGrant, {
      groups: [
        makeGroup({
          groupId: "group-1",
          name: "",
          nameUnreadable: true,
        }),
      ],
    }),
  ).toBe("This group still has access to this folder. Try again.");

  expect(formatRevokeGrantError({ ...groupGrant, groupName: null })).toBe(
    "This group still has access to this folder. Try again.",
  );

  expect(formatRevokeGrantError({ ...groupGrant, groupName: "   " })).toBe(
    "This group still has access to this folder. Try again.",
  );
});

for (const journalError of [
  new PendingPrincipalMutationError(),
  new PrincipalMutationOutcomeUnknownError(),
  new UnreadablePrincipalMutationError("record-1", "authentication"),
]) {
  test(`preserves ${journalError.name} message instead of contradicting pending policy recovery`, () => {
    const groupGrant = makeGrant({
      groupId: "group-1",
      groupName: "Editors",
      subjectId: "group-1",
      subjectType: "group",
      userId: null,
    });
    expect(formatRevokeGrantError(groupGrant, {}, journalError)).toBe(
      journalError.message,
    );
  });
}

test("uses uncertain copy when EngineRemoteWorkflowError indicates the server may have committed", () => {
  const ambiguous = new EngineRemoteWorkflowError("HTTP 503", {
    errorCode: "replay_diverged_outcome_unknown",
    operation: "revoke",
    serverMayHaveCommitted: true,
    status: 503,
  });
  const definiteRefusal = new EngineRemoteWorkflowError("HTTP 403", {
    operation: "revoke",
    serverMayHaveCommitted: false,
    status: 403,
  });
  const groupGrant = makeGrant({
    groupId: "group-1",
    groupName: "Editors",
    subjectId: "group-1",
    subjectType: "group",
    userId: null,
  });

  expect(
    formatRevokeGrantError(
      makeGrant(),
      { profileDisplayNamesByUserId: new Map([["user-bob", "Bob"]]) },
      definiteRefusal,
    ),
  ).toBe("Bob still has access to this folder. Try again.");

  expect(
    formatRevokeGrantError(
      makeGrant(),
      { profileDisplayNamesByUserId: new Map([["user-bob", "Bob"]]) },
      ambiguous,
    ),
  ).toBe(
    "Bob may still have access to this folder. Refresh to check, or try again.",
  );

  expect(
    formatRevokeGrantError(
      makeGrant({ subjectId: "user-self", userId: "user-self" }),
      { currentUserId: "user-self" },
      ambiguous,
    ),
  ).toBe(
    "You may still have access to this folder. Refresh to check, or try again.",
  );

  expect(formatRevokeGrantError(makeGrant(), {}, ambiguous)).toBe(
    "This person may still have access to this folder. Refresh to check, or try again.",
  );

  expect(formatRevokeGrantError(groupGrant, {}, ambiguous)).toBe(
    "Editors may still have access to this folder. Refresh to check, or try again.",
  );

  expect(
    formatRevokeGrantError({ ...groupGrant, groupName: null }, {}, ambiguous),
  ).toBe(
    "This group may still have access to this folder. Refresh to check, or try again.",
  );

  for (const droppedError of [
    new WorkflowTimeoutError("revoke", 30_000),
    new EngineLostError("The engine was replaced."),
  ]) {
    expect(
      formatRevokeGrantError(
        makeGrant(),
        { profileDisplayNamesByUserId: new Map([["user-bob", "Bob"]]) },
        droppedError,
      ),
    ).toBe(
      "Bob may still have access to this folder. Refresh to check, or try again.",
    );
  }
});
