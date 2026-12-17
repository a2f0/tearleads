import { describe, expect, test } from "bun:test";
import {
  assertRemoteRoundTrips,
  BASE_CREDS,
  CONTAINER_ID,
  DSA_KEYS,
  ENVELOPE,
  type ExpectedRemoteOutcome,
  GROUP_ID,
  HEAD,
  HEX64_A,
  HEX64_B,
  JOURNAL,
  KEK_B64,
  KEM_PUB_B64,
  ORG_ID,
  openAuthedRemoteHost,
  SIG_PUB_B64,
  SIGNER,
  USER_ID,
} from "./engineProtoRemoteContainerOrg.testUtils";
import { buildRemoteOrgWorkflowRequest } from "./engineProtoRemoteOrgMappers";
import type { EngineRemoteOrgWorkflowInput } from "./engineRemoteOrgWorkflowTypes";
import { IdentityPinProvenance } from "./generated/tearleads/engine/v1/org_pb";
import { RemoteOrgWorkflowOperation } from "./generated/tearleads/engine/v1/remote_types_pb";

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

    const revoke = buildRemoteOrgWorkflowRequest({
      containerId: CONTAINER_ID,
      operation: "revokeGrant",
      request: { subjectId: GROUP_ID },
      retirementPin: {
        organizationId: ORG_ID,
        policyStateHash: HEX64_A,
        principalId: GROUP_ID,
      },
    });
    expect(revoke.request.retirementPin).toEqual({
      organizationId: ORG_ID,
      policyStateHash: HEX64_A,
      principalId: GROUP_ID,
    });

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

    const addMember = buildRemoteOrgWorkflowRequest({
      ...JOURNAL,
      containerMutations: [],
      currentMemberTargets: [
        {
          publicKeyBase64: KEM_PUB_B64,
          userDeviceStateHash: HEX64_A,
          userId: USER_ID,
          userKeyEpoch: 1,
        },
      ],
      operation: "addUserToGroup",
      rematerialize: { ...BASE_CREDS, groupKeyRotated: true },
      signer: SIGNER,
      signerEncryptionSecretKeyBase64: KEK_B64,
    });
    expect(addMember.request.hasContainerMutations).toBe(true);
    expect(addMember.secrets).toHaveLength(5);
  });

  test("all 22 RemoteOrgWorkflow operations + finalize/leave/retirementPin emit expected outcomes", () => {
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
            scope: JOURNAL.scope,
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
        [
          { ...JOURNAL, operation: "createGroup", request: { name: "G" } },
          {
            errorIncludes: "group_create: field 'groupId' is required",
            kind: "local",
            ok: false,
          },
        ],
        [
          { ...JOURNAL, operation: "deleteGroup", request: {} },
          {
            errorIncludes: "journal policy section missing",
            kind: "local",
            ok: false,
          },
        ],
        [
          { ...JOURNAL, operation: "addUserToGroup", request: {} },
          {
            errorIncludes: "journal policy section missing",
            kind: "local",
            ok: false,
          },
        ],
        [
          { ...JOURNAL, operation: "removeUserFromGroup", request: {} },
          {
            errorIncludes: "journal policy section missing",
            kind: "local",
            ok: false,
          },
        ],
        [
          {
            containerId: CONTAINER_ID,
            operation: "revokeGrant",
            request: { subjectId: GROUP_ID },
            retirementPin: {
              organizationId: ORG_ID,
              policyStateHash: HEX64_A,
              principalId: GROUP_ID,
            },
          },
          {
            bodyMatch: { subjectId: GROUP_ID },
            kind: "http",
            method: "POST",
            path: `/containers/${CONTAINER_ID}/revoke`,
          },
        ],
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
            currentMemberEnvelopes: [ENVELOPE],
            expectedEncapsulationPublicKey: KEM_PUB_B64,
            operation: "rewrapPrincipalMemberEnvelopes",
            targets: [
              {
                publicKeyBase64: KEM_PUB_B64,
                userDeviceStateHash: HEX64_A,
                userId: USER_ID,
                userKeyEpoch: 1,
              },
            ],
          },
          { kind: "local", ok: true },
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
      expect(cases).toHaveLength(25);

      assertRemoteRoundTrips(host, "remoteOrgWorkflow", cases, (input) =>
        host.remoteOrgWorkflow(input),
      );

      const proj = {
        identityBundleFingerprint: HEX64_B,
        role: "member",
        userId: USER_ID,
      } as const;
      const target = {
        publicKeyBase64: KEM_PUB_B64,
        userDeviceStateHash: HEX64_A,
        userId: USER_ID,
        userKeyEpoch: 1,
      } as const;
      const snap = {
        encapsulationPublicKey: KEM_PUB_B64,
        grants: [],
        head: HEAD,
        memberEnvelopes: [ENVELOPE],
        payloadCiphertext: "c",
        projection: [proj],
      } as const;
      const authorCases: ReadonlyArray<
        readonly [EngineRemoteOrgWorkflowInput, ExpectedRemoteOutcome]
      > = [
        [
          {
            ...JOURNAL,
            initialMemberTargets: [target],
            initialProjection: [proj],
            operation: "createGroup",
            payloadCiphertext: "c",
            signer: SIGNER,
          },
          {
            errorIncludes: "journal target or signer differs",
            kind: "local",
            ok: false,
          },
        ],
        [
          {
            ...JOURNAL,
            current: snap,
            currentMemberTargets: [target],
            operation: "addUserToGroup",
            rematerialize: { ...BASE_CREDS, groupKeyRotated: true },
            signer: SIGNER,
            targetEncryption: target,
            targetMember: proj,
          },
          {
            errorIncludes: "user is already a group member",
            kind: "local",
            ok: false,
          },
        ],
        [
          {
            ...JOURNAL,
            current: snap,
            operation: "removeUserFromGroup",
            remainingMemberTargets: [target],
            removedUserId: USER_ID,
            signer: SIGNER,
          },
          {
            errorIncludes: "must match principal projection users 1:1",
            kind: "local",
            ok: false,
          },
        ],
      ];
      assertRemoteRoundTrips(host, "remoteOrgWorkflow", authorCases, (input) =>
        host.remoteOrgWorkflow(input),
      );
    } finally {
      host.close();
    }
  });
});
