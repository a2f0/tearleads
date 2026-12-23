import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { commitEngineGroupContainerGrant } from "./engineGroupGrantCommit";
import * as groupCommit from "./engineOrgGroupCommit";
import * as mutationEnv from "./engineOrgMutationEnv";
import * as policyLoading from "./engineOrgPolicyLoading";
import * as orgSigner from "./engineOrgSigner";
import * as policyMetadata from "./enginePolicyMetadata";
import * as policyResolution from "./enginePolicyResolution";

afterEach(() => {
  mock.restore();
});

/** What a grant of a folder to `groupId` does, in order. */
async function grantFolder(hasSettledAnother: boolean, groupId = "group-1") {
  const order: string[] = [];
  spyOn(mutationEnv, "settleSavedGroupChange").mockImplementation(async () => {
    order.push("saved change");
    return hasSettledAnother;
  });
  const bundle = {
    currentPayload: { ciphertext: "" },
    currentProjection: [{ userId: "user-alice" }],
    currentState: { stateHash: "a".repeat(64) },
  } as unknown as Awaited<
    ReturnType<typeof policyResolution.loadEnginePrincipalPolicyBundle>
  >;
  spyOn(policyMetadata, "parseEngineOrgAuthorityDescriptor").mockReturnValue({
    adminGroupId: "group-admins",
    groupHeads: [],
    memberGroupId: "group-members",
    organizationId: "org-1",
    version: 2,
  });
  spyOn(orgSigner, "policyJournalScopeOf").mockReturnValue(
    {} as ReturnType<typeof orgSigner.policyJournalScopeOf>,
  );
  spyOn(policyResolution, "loadEnginePrincipalPolicyBundle").mockImplementation(
    async ({ principalId }) => {
      order.push(principalId);
      return bundle;
    },
  );
  spyOn(policyLoading, "loadRemainingGroupPolicies").mockImplementation(
    async (_env, _context, loaded) => {
      order.push(`all but ${loaded.join(" and ")}`);
    },
  );
  spyOn(
    policyResolution,
    "resolveEngineUserEncryptionTarget",
  ).mockImplementation(async ({ userId }) => {
    order.push(userId);
    return null;
  });
  spyOn(groupCommit, "submitEngineGroupCommit").mockResolvedValue({
    groupHead: null,
    readModelApplied: true,
    response: {},
  });

  const grant = {
    accessLevel: "read",
    apiBaseUrl: "https://api.example.test",
    callerUserId: "user-alice",
    client: {},
    containerId: "container-1",
    credentials: { author: {} },
    groupBundle: bundle,
    groupId,
    organizationId: "org-1",
    readModel: {
      directoryUsers: [],
      grants: [{ subjectId: "user-bob", subjectType: "user" }],
    },
    rootSigningKeyFingerprint: "fp-alice",
    signer: {},
    signerPublicKeys: [],
    signers: [],
  } as unknown as Parameters<typeof commitEngineGroupContainerGrant>[0];
  expect(await commitEngineGroupContainerGrant(grant)).toBe(true);
  return order;
}

test("every group policy is loaded before the people of the folders are asked for", async () => {
  expect(await grantFolder(false)).toEqual([
    "saved change",
    "org-1",
    "group-admins",
    "all but group-1 and group-admins",
    "user-alice",
    "user-bob",
  ]);
});

test("the page's copy of a group may be older than a saved change that was just settled", async () => {
  expect(await grantFolder(true)).toContain("all but group-admins");
  mock.restore();
  expect(await grantFolder(false, "group-admins")).not.toContain(
    "group-admins",
  );
  mock.restore();
  expect(await grantFolder(true, "group-admins")).toContain("group-admins");
});
