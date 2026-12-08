import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { defaultCoreTransport } from "@tearleads/core/wasm";
import type { VerifyContainerAccessManifestInput } from "../access/accessManifestVerificationTypes";
import { verifyContainerAccessManifest } from "../containerAccess/containerAccess";
import {
  EVENT_HASH,
  eventOf,
  expecting,
  GROUP,
  GROUP_ROOT,
  key1,
  type Scene,
} from "../containerAccess/containerAccessManifestVectorScenes.testFixtures";
import {
  grant,
  groupHead,
  hash,
  ORGANIZATION,
  policyOf,
  userHead,
} from "../containerAccess/containerAccessVectors.testFixtures";
import type { DeriveContainerKekRecipientTargetsInput } from "../containerKek/containerKekTypes";
import {
  childScene,
  GROUP as KEK_GROUP,
  GROUP_POLICY as KEK_GROUP_POLICY,
} from "../containerKek/containerKekVectors.testFixtures";
import { deriveContainerKekRecipientTargets } from "../containerKek/recipientTargets";
import { expectVerificationError } from "../core/verificationError.testFixtures";

/*
 * End-to-end tests proving principal policy reference matching and membership
 * run inside `@tearleads/core` both on the inline 1-RPC fast path and on the
 * streamed RPC fallback when policy histories or member projections exceed
 * one request's artifact bound.
 */

afterEach(() => {
  mock.restore();
});

const verifyContainer = (scene: Scene) =>
  verifyContainerAccessManifest(
    scene as unknown as VerifyContainerAccessManifestInput,
  );

const createBody = (directGrants: unknown[], heads: unknown[]) => ({
  eventType: "container.create",
  parentContainerId: null,
  parentManifestHash: null,
  metadataDocumentId: "document-new",
  systemSlot: null,
  ...key1,
  directGrants,
  referencedPrincipalHeads: heads,
  referencedUserDeviceHeads: [],
});

const createScene = async (
  body: Record<string, unknown>,
  principalPolicies: readonly unknown[],
  authorizationMembership?: "current" | "referenced",
) => {
  const { eventType: _, ...fields } = body;
  return expecting(
    {
      event: eventOf(body, {
        objectId: "container-new",
        previousManifestHash: null,
      }),
      principalPolicies,
      ...(authorizationMembership ? { authorizationMembership } : {}),
    },
    {
      version: 1,
      containerId: "container-new",
      organizationId: ORGANIZATION,
      epoch: 1,
      previousManifestHash: null,
      eventHash: EVENT_HASH,
      ...fields,
    },
  );
};

test("root container.create with group admin policy crosses in one core call", async () => {
  const body = createBody([grant("group", "group-1", "admin")], [GROUP]);
  const scene = await createScene(body, [policyOf(GROUP, ["alice"])]);
  const dispatch = spyOn(defaultCoreTransport, "dispatch");
  expect((await verifyContainer(scene)).ok).toBe(true);
  expect(dispatch).toHaveBeenCalledTimes(1);

  const nonMemberScene = await createScene(body, [policyOf(GROUP, ["bob"])]);
  dispatch.mockClear();
  const nonMemberResult = await verifyContainer(nonMemberScene);
  expectVerificationError(nonMemberResult, "unauthorized");
  if (!nonMemberResult.ok) {
    expect(nonMemberResult.error.message).toContain(
      "root container.create signer must grant themselves admin access",
    );
  }
  expect(dispatch).toHaveBeenCalledTimes(1);
});

test("oversized principal member projection verifies and refuses through streamed core RPCs", async () => {
  // ~40,000 members exceeds the 512 KiB single-artifact bound (~680 KiB JSON),
  // exercising the streamed ResolvePrincipalPolicyReferences + CheckPrincipalPolicyMember path.
  const largeMembers = Array.from(
    { length: 40_000 },
    (_, index) => `member-user-${String(index).padStart(6, "0")}`,
  );
  const body = createBody([grant("group", "group-1", "admin")], [GROUP]);
  const memberPolicy = policyOf(GROUP, [...largeMembers, "alice"]);
  const memberScene = await createScene(body, [memberPolicy]);
  const dispatch = spyOn(defaultCoreTransport, "dispatch");
  expect((await verifyContainer(memberScene)).ok).toBe(true);
  // Must have streamed through multiple core RPCs rather than failing oversize.
  expect(dispatch.mock.calls.length).toBeGreaterThan(2);

  // Removing alice must fail closed with unauthorized on the streamed path.
  const nonMemberPolicy = policyOf(GROUP, largeMembers);
  const nonMemberScene = await createScene(body, [nonMemberPolicy]);
  dispatch.mockClear();
  const oversizedNonMember = await verifyContainer(nonMemberScene);
  expectVerificationError(oversizedNonMember, "unauthorized");
  if (!oversizedNonMember.ok) {
    expect(oversizedNonMember.error.message).toContain(
      "root container.create signer must grant themselves admin access",
    );
  }
  expect(dispatch.mock.calls.length).toBeGreaterThan(2);
});

test("oversized referenced history verifies historical vs current membership via streamed core RPCs", async () => {
  const older = groupHead("group-1", { version: 2, stateHash: hash("a0") });
  const paddingMembers = Array.from(
    { length: 35_000 },
    (_, index) => `hist-user-${String(index).padStart(6, "0")}`,
  );
  const policy = policyOf(
    GROUP,
    ["bob"],
    [
      {
        state: older,
        projection: [...paddingMembers, "alice"].map((userId) => ({ userId })),
        grants: [],
      },
    ],
  );
  const childBody = {
    eventType: "container.create",
    parentContainerId: GROUP_ROOT.state.containerId,
    parentManifestHash: GROUP_ROOT.manifestHash,
    metadataDocumentId: "document-child",
    systemSlot: null,
    ...key1,
    directGrants: [grant("user", "alice", "admin")],
    referencedPrincipalHeads: [],
    referencedUserDeviceHeads: [userHead("alice")],
  };
  const olderRoot = {
    ...GROUP_ROOT,
    state: {
      ...GROUP_ROOT.state,
      directGrants: [grant("group", "group-1", "write")],
      referencedPrincipalHeads: [older],
    },
  };
  const { eventType: _, ...fields } = childBody;
  const makeChildScene = (authorizationMembership: "current" | "referenced") =>
    expecting(
      {
        event: eventOf(childBody, {
          objectId: "container-child",
          previousManifestHash: null,
        }),
        parentContainerPath: [olderRoot],
        principalPolicies: [policy],
        authorizationMembership,
      },
      {
        version: 1,
        containerId: "container-child",
        organizationId: ORGANIZATION,
        epoch: 1,
        previousManifestHash: null,
        eventHash: EVENT_HASH,
        ...fields,
      },
    );

  // In referenced mode, alice was a member of the oversized historical state -> accepted.
  const referencedResult = await verifyContainer(
    await makeChildScene("referenced"),
  );
  expect(referencedResult.ok).toBe(true);

  // In current mode, only bob is a current member -> refused unauthorized.
  const currentResult = await verifyContainer(await makeChildScene("current"));
  expectVerificationError(currentResult, "unauthorized");
  if (!currentResult.ok) {
    expect(currentResult.error.message).toContain(
      "container.create signer lacks write access",
    );
  }
});

test("container KEK recipient derivation streams oversized policy histories through core", () => {
  // 3,200 history heads (~650 KiB JSON) exceeds the inline artifact budget.
  const manyHistoryEntries = Array.from({ length: 3_200 }, (_, index) => ({
    state: {
      ...KEK_GROUP,
      version: index + 10,
      stateHash: index.toString(16).padStart(64, "0"),
    },
    projection: [],
    grants: [],
  }));
  const oversizedPolicy = {
    ...KEK_GROUP_POLICY,
    history: manyHistoryEntries,
  };
  const dispatch = spyOn(defaultCoreTransport, "dispatch");
  const matched = deriveContainerKekRecipientTargets({
    ...childScene,
    principalPolicies: [oversizedPolicy],
  } as unknown as DeriveContainerKekRecipientTargetsInput);
  expect(matched.ok).toBe(true);
  // Streamed ResolvePrincipalPolicyReferences + DeriveContainerKekRecipientTargets.
  expect(dispatch.mock.calls.length).toBeGreaterThan(1);

  // Policy whose current + 3,200 history entries do NOT match KEK_GROUP must fail closed.
  const unmatchedPolicy = {
    ...KEK_GROUP_POLICY,
    version: 9_999,
    stateHash: "f".repeat(64),
    state: {
      ...(KEK_GROUP_POLICY as { state: Record<string, unknown> }).state,
      version: 9_999,
      stateHash: "f".repeat(64),
    },
    history: manyHistoryEntries,
  };
  const missing = deriveContainerKekRecipientTargets({
    ...childScene,
    principalPolicies: [unmatchedPolicy],
  } as unknown as DeriveContainerKekRecipientTargetsInput);
  expectVerificationError(missing, "missing_dependency");
  if (!missing.ok) {
    expect(missing.error.message).toContain(
      "container KEK target derivation requires the verified principal policy",
    );
  }
});
