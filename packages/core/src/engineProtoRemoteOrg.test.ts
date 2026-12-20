import { describe, expect, test } from "bun:test";
import {
  assertRemoteRoundTrips,
  CONTAINER_ID,
  DSA_KEYS,
  type ExpectedRemoteOutcome,
  GROUP_COMMIT,
  GROUP_ID,
  HEAD,
  HEX64_A,
  HEX64_B,
  KEK_B64,
  KEM_PUB_B64,
  ORG_ID,
  openAuthedRemoteHost,
  SIG_PUB_B64,
  SIGNER,
  USER_ID,
} from "./engineProtoRemoteContainerOrg.testUtils";
import { buildRemoteOrgWorkflowRequest } from "./engineProtoRemoteOrgMappers";
import type {
  EngineRemoteGroupCommitChange,
  EngineRemoteOrgWorkflowInput,
} from "./engineRemoteOrgWorkflowTypes";
import { IdentityPinProvenance } from "./generated/tearleads/engine/v1/org_pb";
import { RemoteOrgWorkflowOperation } from "./generated/tearleads/engine/v1/remote_types_pb";

const OTHER_USER_ID = "66666666-6666-4666-8666-666666666666";

const GROUP_CHANGES: ReadonlyArray<EngineRemoteGroupCommitChange> = [
  {
    metadataProjection: { containerKeks: [] },
    name: "Family",
    operation: "createGroup",
  },
  { operation: "deleteGroup" },
  {
    identityBundleFingerprint: HEX64_A,
    operation: "addUserToGroup",
    userId: OTHER_USER_ID,
  },
  { operation: "removeUserFromGroup", userId: OTHER_USER_ID },
  {
    accessLevel: "write",
    containerId: CONTAINER_ID,
    operation: "setGrant",
  },
  { containerId: CONTAINER_ID, operation: "revokeGrant" },
];

const ADMINS_HEAD = { groupId: CONTAINER_ID, stateHash: HEX64_B };

const HISTORY_PAGE: EngineRemoteOrgWorkflowInput = {
  operation: "loadPolicyHistoryPage",
  organizationId: ORG_ID,
  pinnedStateHash: HEX64_A,
  principalId: GROUP_ID,
  principalType: "group",
  signers: [{ signingPublicKeyBase64: SIG_PUB_B64, userId: USER_ID }],
};

/** The request that starts reading a group's history up to `stateHash`. */
function firstHistoryRead(groupId: string, stateHash: string) {
  const path = `/principals/group/${groupId}/policy?stateHash=${stateHash}&afterVersion=0`;
  return { kind: "http", method: "GET", path } as const;
}

describe("Typed Protobuf RemoteOrgWorkflow mapper and round-trips", () => {
  test("preserves security-bearing fields across org operations", () => {
    const profileClear = buildRemoteOrgWorkflowRequest({
      operation: "updateOrgProfile",
      organizationId: ORG_ID,
      profileDocumentId: null,
    });
    expect(profileClear.request.operation).toBe(
      RemoteOrgWorkflowOperation.UPDATE_ORG_PROFILE,
    );
    expect(profileClear.request.clearProfileDocumentId).toBe(true);
    expect(profileClear.request.profileDocumentId).toBeUndefined();

    const finalize = buildRemoteOrgWorkflowRequest({
      finalizeReplacement: true,
      operation: "createOrganization",
      replacementSignerPublicKeyBase64: SIG_PUB_B64,
      replacesOrganizationId: ORG_ID,
      userId: USER_ID,
    });
    expect(finalize.request.finalizeReplacement).toBe(true);
    expect(finalize.request.replacesOrganizationId).toBe(ORG_ID);
    expect(finalize.request.replacementSignerPublicKey).toEqual(
      DSA_KEYS.publicKey,
    );

    const verifiedUser = buildRemoteOrgWorkflowRequest({
      expectedBundleFingerprint: HEX64_A,
      operation: "importVerifiedUser",
      pinOnly: true,
      provenance: "self",
      useCachedPin: true,
      userId: USER_ID,
    });
    expect(verifiedUser.request.provenance).toBe(IdentityPinProvenance.SELF);
    expect(verifiedUser.request.useCachedPin).toBe(true);
    expect(verifiedUser.request.pinOnly).toBe(true);
  });

  test("a history page names its cursor and the Admins it cites", () => {
    const { request } = buildRemoteOrgWorkflowRequest({
      ...HISTORY_PAGE,
      authority: ADMINS_HEAD,
      beforeVersion: 40,
    });
    expect(request).toMatchObject({
      authorityGroupId: ADMINS_HEAD.groupId,
      authorityStateHash: ADMINS_HEAD.stateHash,
      beforeVersion: 40n,
      operation: RemoteOrgWorkflowOperation.LOAD_POLICY_HISTORY_PAGE,
      pinnedStateHash: HEX64_A,
      principalId: GROUP_ID,
    });
    expect(request.policySigners).toHaveLength(1);
  });

  test("a group commit carries the change, the author and every key it needs", () => {
    const { request, secrets } = buildRemoteOrgWorkflowRequest({
      ...GROUP_COMMIT,
      callerKeys: { userSecretKeysByFingerprint: { [HEX64_A]: KEK_B64 } },
      identityBundleFingerprint: HEX64_B,
      operation: "addUserToGroup",
      signerPublicKeys: [
        {
          deviceId: "root",
          keyFingerprint: HEX64_A,
          publicKeyBase64: SIG_PUB_B64,
          userId: USER_ID,
        },
      ],
      userId: OTHER_USER_ID,
      userTargets: [
        {
          keyFingerprint: HEX64_B,
          publicKeyBase64: KEM_PUB_B64,
          userDeviceStateHash: HEX64_A,
          userId: OTHER_USER_ID,
          userKeyEpoch: 3,
        },
      ],
    });
    expect(request.operation).toBe(
      RemoteOrgWorkflowOperation.ADD_USER_TO_GROUP,
    );
    expect(request.groupCommit).toMatchObject({
      author: { organizationId: ORG_ID, signerUserId: USER_ID },
      groupId: GROUP_ID,
      identityBundleFingerprint: HEX64_B,
      organizationStateHash: HEX64_B,
      readModelCursor: "cur-1",
      scope: { organizationId: ORG_ID, userId: USER_ID },
      signerPublicKeys: [{ keyFingerprint: HEX64_A, userId: USER_ID }],
      userId: OTHER_USER_ID,
      userTargets: [{ userId: OTHER_USER_ID, userKeyEpoch: 3 }],
    });
    // The signing key and the one unwrap key are wiped once encoded.
    expect(secrets).toHaveLength(2);
  });

  test("each group commit sends only the fields its change names", () => {
    const changeFields = [
      "accessLevel",
      "containerId",
      "identityBundleFingerprint",
      "metadataProjectionJson",
      "name",
      "userId",
    ];
    for (const change of GROUP_CHANGES) {
      const { request } = buildRemoteOrgWorkflowRequest({
        ...GROUP_COMMIT,
        ...change,
      });
      const { operation, ...named } = change;
      const fields =
        operation === "createGroup"
          ? { metadataProjectionJson: '{"containerKeks":[]}', name: "Family" }
          : named;
      const sent = Object.entries(request.groupCommit ?? {}).filter(([field]) =>
        changeFields.includes(field),
      );
      expect(Object.fromEntries(sent)).toEqual(fields);
    }
  });

  test("all 23 RemoteOrgWorkflow operations + finalize/leave emit expected outcomes", () => {
    const host = openAuthedRemoteHost();
    try {
      const cases: ReadonlyArray<
        readonly [EngineRemoteOrgWorkflowInput, ExpectedRemoteOutcome]
      > = [
        [
          {
            operation: "syncReadModel",
            organizationId: ORG_ID,
            requesterUserId: USER_ID,
          },
          {
            kind: "http",
            method: "GET",
            path: `/organizations/${ORG_ID}/read-model`,
          },
        ],
        [
          {
            operation: "syncDataUsage",
            organizationId: ORG_ID,
            requesterUserId: USER_ID,
          },
          {
            kind: "http",
            method: "GET",
            path: `/organizations/${ORG_ID}/data-usage`,
          },
        ],
        [
          {
            cursor: "c-1",
            limit: 10,
            operation: "listPendingBlobDeletions",
            organizationId: ORG_ID,
          },
          {
            kind: "http",
            method: "GET",
            path: `/organizations/${ORG_ID}/blobs/pending-deletion?cursor=c-1&limit=10`,
          },
        ],
        [
          {
            operation: "policyJournalRecover",
            scope: GROUP_COMMIT.scope,
            signingPublicKeyBase64: SIG_PUB_B64,
          },
          { kind: "local", ok: true },
        ],
        [
          {
            operation: "createOrganization",
            organizationId: ORG_ID,
            requestBody: { name: "Acme" },
            rootContainerId: CONTAINER_ID,
            userId: USER_ID,
          },
          { errorIncludes: "provisioning_attempt", kind: "local", ok: false },
        ],
        [
          {
            finalizeReplacement: true,
            operation: "createOrganization",
            replacesOrganizationId: ORG_ID,
            userId: USER_ID,
          },
          {
            errorIncludes: "organization replacement attempt is unavailable",
            kind: "local",
            ok: false,
          },
        ],
        [
          {
            operation: "provisionOrganization",
            organizationProfileName: "Acme",
            userId: USER_ID,
          },
          {
            errorIncludes: "enrolled user device encryption key",
            kind: "local",
            ok: false,
          },
        ],
        [
          {
            operation: "leaveOrganization",
            organizationId: ORG_ID,
            withdraw: true,
          },
          {
            kind: "http",
            method: "DELETE",
            path: `/organization-memberships/${ORG_ID}/leave-request`,
          },
        ],
        [
          {
            leaveRequest: { reason: "done" },
            operation: "leaveOrganization",
            organizationId: ORG_ID,
          },
          {
            errorIncludes: "leave request missing membersHead",
            kind: "local",
            ok: false,
          },
        ],
        [
          {
            membersHead: HEAD,
            operation: "leaveOrganization",
            organizationId: ORG_ID,
            signer: SIGNER,
          },
          {
            bodyMatch: {
              membersHead: {
                keyEpoch: 1,
                keyFingerprint: HEX64_B,
                principalId: GROUP_ID,
              },
            },
            kind: "http",
            method: "PUT",
            path: `/organization-memberships/${ORG_ID}/leave-request`,
          },
        ],
        [
          {
            actor: { kind: "enrolledDevice" },
            membersHead: HEAD,
            operation: "leaveOrganization",
            organizationId: ORG_ID,
            userId: USER_ID,
          },
          {
            // This engine has no enrolled device, and nothing else signs for it.
            errorIncludes: "enrolled",
            kind: "local",
            ok: false,
          },
        ],
        [
          { operation: "listUserOrganizations" },
          { kind: "http", method: "GET", path: "/organization-memberships" },
        ],
        [
          {
            operation: "updateOrganizationMembership",
            organizationId: ORG_ID,
            syncPaused: true,
          },
          {
            bodyMatch: { syncPaused: true },
            kind: "http",
            method: "PUT",
            path: `/organization-memberships/${ORG_ID}`,
          },
        ],
        ...GROUP_CHANGES.map(
          (change) =>
            [
              { ...GROUP_COMMIT, ...change },
              {
                errorIncludes: "organization policy",
                kind: "local",
                ok: false,
              },
            ] as const,
        ),
        [
          {
            operation: "updateOrgProfile",
            organizationId: ORG_ID,
            profileDocumentId: null,
          },
          {
            bodyMatch: { profileDocumentId: null },
            kind: "http",
            method: "PUT",
            path: `/organizations/${ORG_ID}/profile`,
          },
        ],
        [
          {
            operation: "updateRosterEntry",
            organizationId: ORG_ID,
            profileDocumentId: CONTAINER_ID,
            userId: USER_ID,
          },
          {
            bodyMatch: { profileDocumentId: CONTAINER_ID },
            kind: "http",
            method: "PUT",
            path: `/organizations/${ORG_ID}/roster/${USER_ID}`,
          },
        ],
        [
          {
            operation: "setRosterTwoFactorRequired",
            organizationId: ORG_ID,
            required: true,
            userId: USER_ID,
          },
          {
            bodyMatch: { required: true },
            kind: "http",
            method: "PUT",
            path: `/organizations/${ORG_ID}/roster/${USER_ID}/two-factor`,
          },
        ],
        [
          {
            expectedReferences: [HEAD],
            operation: "loadPolicyHistory",
            organizationId: ORG_ID,
            principalId: GROUP_ID,
            principalType: "group",
            signers: [{ publicKeyBase64: SIG_PUB_B64, userId: USER_ID }],
          },
          {
            kind: "http",
            method: "GET",
            path: `/principals/group/${GROUP_ID}/policy`,
          },
        ],
        [
          { ...HISTORY_PAGE, beforeVersion: 40 },
          firstHistoryRead(GROUP_ID, HEX64_A),
        ],
        [
          { ...HISTORY_PAGE, authority: ADMINS_HEAD },
          firstHistoryRead(ADMINS_HEAD.groupId, ADMINS_HEAD.stateHash),
        ],
        [
          {
            operation: "importVerifiedUser",
            provenance: "observed",
            userId: USER_ID,
          },
          {
            kind: "http",
            method: "GET",
            path: `/auth/user-identity/${USER_ID}`,
          },
        ],
        [
          {
            operation: "verifyRosterRecipient",
            organizationId: ORG_ID,
            signers: [{ signingPublicKeyBase64: SIG_PUB_B64, userId: USER_ID }],
            userId: USER_ID,
          },
          {
            kind: "http",
            method: "GET",
            path: `/auth/user-identity/${USER_ID}`,
          },
        ],
        [
          {
            operation: "flushPersonalOrgRotation",
            organizationId: ORG_ID,
            rootRecoveryPublicKeyBase64: KEM_PUB_B64,
            rootSigningPublicKeyBase64: SIG_PUB_B64,
            userId: USER_ID,
          },
          {
            errorIncludes:
              "no active enrolled device for personal org rotation",
            kind: "local",
            ok: false,
          },
        ],
      ];
      expect(cases).toHaveLength(28);

      assertRemoteRoundTrips(host, "remoteOrgWorkflow", cases, (input) =>
        host.remoteOrgWorkflow(input),
      );
    } finally {
      host.close();
    }
  });
});
