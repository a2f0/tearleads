import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { VerifyContainerAccessManifestInput } from "../access/accessManifestVerificationTypes";
import { resolveReferencedPrincipalMembersInCore } from "../principalPolicy/principalPolicyCrossingLookup";
import {
  containerAccessManifestEvidence,
  containerPathEvidence,
  resolveBodyMemberPrincipalsInCore,
} from "./containerAccessEvidence";
import {
  eventOf,
  GROUP,
  GROUP_ROOT,
  key1,
} from "./containerAccessManifestVectorScenes.testFixtures";
import { MAX_CONTAINER_RECITATION_EPOCH } from "./containerAccessReciteBody";
import {
  grant,
  groupHead,
  hash,
  ORGANIZATION,
  policyOf,
  rootState,
  userHead,
} from "./containerAccessVectors.testFixtures";

/*
 * How container access evidence and streamed principal policy lookups cross
 * into `@tearleads/core`, and the one limit the two hold in common.
 */

const rootBody = {
  eventType: "container.create",
  parentContainerId: null,
  parentManifestHash: null,
  metadataDocumentId: "document-new",
  systemSlot: null,
  ...key1,
  directGrants: [grant("user", "alice")],
  referencedPrincipalHeads: [],
  referencedUserDeviceHeads: [userHead("alice")],
};

const created = (body: Record<string, unknown>) => ({
  event: eventOf(body, {
    objectId: "container-new",
    previousManifestHash: null,
  }),
});

test("streamed core principal lookup resolves membership by the first policy holding the cited state", () => {
  const older = groupHead("group-1", { version: 2, stateHash: hash("a0") });
  const policy = policyOf(
    GROUP,
    ["bob"],
    [{ state: older, projection: [{ userId: "alice" }], grants: [] }],
  );
  const ask = (
    membershipAt: "current" | "referenced",
    userId: string,
    reference: unknown,
    policies: readonly unknown[] = [policy],
  ) =>
    resolveReferencedPrincipalMembersInCore([reference], {
      membershipAt,
      principalPolicies: policies as never,
      userId,
    })[0];
  expect(ask("current", "bob", GROUP)).toBe(true);
  expect(ask("current", "alice", GROUP)).toBe(false);
  // A cited older state reads the current members now, and its own then.
  expect(ask("current", "bob", older)).toBe(true);
  expect(ask("referenced", "bob", older)).toBe(false);
  expect(ask("referenced", "alice", older)).toBe(true);
  expect(ask("current", "bob", groupHead("group-2"))).toBe(false);
  expect(ask("current", "bob", { ...GROUP, keyFingerprint: hash("00") })).toBe(
    false,
  );
  // The first policy that holds the state decides, whatever a later one says.
  expect(
    ask("current", "alice", GROUP, [policy, policyOf(GROUP, ["alice"])]),
  ).toBe(false);

  expect(containerPathEvidence(undefined)).toBeUndefined();
  expect(containerPathEvidence([GROUP_ROOT] as never)).toEqual([
    {
      manifestHash: GROUP_ROOT.manifestHash,
      state: {
        containerId: rootState.containerId,
        organizationId: ORGANIZATION,
        parentContainerId: null,
        parentManifestHash: null,
        systemSlot: null,
        directGrants: GROUP_ROOT.state.directGrants,
      },
      principals: GROUP_ROOT.state.referencedPrincipalHeads,
    },
  ]);
});

test("containerAccessManifestEvidence carries stripped policies and streamed fallback resolves body members in core", () => {
  const body = {
    ...rootBody,
    referencedPrincipalHeads: [
      GROUP,
      groupHead("group-2"),
      null,
      { ...GROUP, version: "3" },
    ],
  };
  const policies = [
    policyOf(GROUP, ["alice"]),
    policyOf(groupHead("group-2"), ["bob"]),
  ];
  const evidence = containerAccessManifestEvidence({
    ...created(body),
    expectedManifestHash: hash("00"),
    principalPolicies: policies,
  } as unknown as VerifyContainerAccessManifestInput);
  expect(evidence.principalPolicies).toEqual({
    membershipAt: "current",
    policies: [
      { current: GROUP, currentMembers: ["alice"], history: [] },
      { current: groupHead("group-2"), currentMembers: ["bob"], history: [] },
    ],
  });
  expect(
    resolveBodyMemberPrincipalsInCore(body, {
      membershipAt: "current",
      principalPolicies: policies as never,
      userId: "alice",
    }),
  ).toEqual([{ principalType: "group", principalId: "group-1" }]);
  expect(evidence.previousManifest).toBeNull();
  expect(evidence.parentContainerPath).toBeUndefined();
});

test("the core holds a re-citation to this package's last epoch", () => {
  const source = readFileSync(
    resolve(
      import.meta.dir,
      "../../../../core/crates/tearleads-core/src/keying/container/grants/change.rs",
    ),
    "utf8",
  );
  const [, epoch] =
    /^pub const MAX_CONTAINER_RECITATION_EPOCH: u32 = ([0-9]+);$/m.exec(
      source,
    ) ?? [];
  expect(Number(epoch)).toBe(MAX_CONTAINER_RECITATION_EPOCH);
});
