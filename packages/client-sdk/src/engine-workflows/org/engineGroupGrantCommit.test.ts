import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { commitEngineGroupContainerGrant } from "./engineGroupGrantCommit";
import * as groupCommit from "./engineOrgGroupCommit";
import * as policyLoading from "./engineOrgPolicyLoading";
import * as orgSigner from "./engineOrgSigner";
import * as policyMetadata from "./enginePolicyMetadata";
import * as policyResolution from "./enginePolicyResolution";

afterEach(() => {
  mock.restore();
});

test("every group policy is loaded before the people of the folders are asked for", async () => {
  const order: string[] = [];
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
  spyOn(policyResolution, "loadEnginePrincipalPolicyBundle").mockResolvedValue(
    bundle,
  );
  spyOn(policyLoading, "loadRemainingGroupPolicies").mockImplementation(
    async () => {
      order.push("policies");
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
    groupId: "group-1",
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
  expect(order).toEqual(["policies", "user-alice", "user-bob"]);
});
