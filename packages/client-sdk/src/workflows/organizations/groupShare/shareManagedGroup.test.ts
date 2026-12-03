import { expect, test } from "bun:test";
import {
  type ContainerGrantAccessEventBody,
  type ContainerKeyWrap,
  type ContainerUserRecipientKey,
  decryptGroupMetadata,
  generateKemSeedAndKeyPair,
  generateSigningSeedAndKeyPair,
  toFingerprint,
} from "@tearleads/crypto";
import type { ContainerMutationRequest } from "@tearleads/validators/request";
import {
  createAuthor,
  createMutationResponseFromRequest,
  createParentProjection,
  createParentProjectionUserKeyResolver,
  SIGNED_AT,
} from "../../../../test/helpers/data/containerFixtures";
import { buildInitialGroupPolicyRequest } from "../../../../test/helpers/data/groupMetadata";
import { createTestGroupMetadataProjection } from "../../../../test/helpers/data/groupMetadataProjection";
import {
  organizationPolicyBundleFromInitialRequest,
  policyBundleAfterMutation,
  policyBundleFromInitialRequest,
  policyReceiptFromBundle,
  principalPolicyHead,
} from "../../../../test/helpers/data/principalPolicyFixtures";
import {
  createTestTrustedUserIdentity,
  createTestTrustedUserIdentityLookupResolver,
} from "../../../../test/helpers/data/trustedUserIdentity";
import { createSyntheticUserEncryptionKeyTarget } from "../../../../test/helpers/data/userEncryptionKeyFixtures";
import { withTestExecSql } from "../../../../test/helpers/data/withTestExecSql";
import { buildInitialOrganizationPolicyRequest } from "../../../data/principals/organizationPolicyRequest";
import { shareRemoteContainerWithGroup } from "./shareWithGroup";

test("shareRemoteContainerWithGroup grants a managed principal with the selected access", async () => {
  const parent = await createParentProjection();
  const author = parent.author;
  const groupSigningKeyPair = {
    signingPrivateKey: author.signerPrivateKey,
    signingPublicKey: parent.signingPublicKey,
  };
  const groupEncapsulationKeyPair = {
    publicKey: parent.encapsulationPublicKey,
    secretKey: parent.secretKey,
  };
  const groupSignerUserId = author.signerUserId;
  const groupId = "group-1";
  const groupSigningFingerprint = author.signerKeyFingerprint;
  const groupPolicyRequest = await buildInitialGroupPolicyRequest({
    identityTrustDomain: "https://api.example.test",
    creatorEncapsulationKeyPair: groupEncapsulationKeyPair,
    groupId,
    name: "Admins",
    signerUserId: groupSignerUserId,
    signingFingerprint: groupSigningFingerprint,
    signingKeyPair: groupSigningKeyPair,
  });
  let groupPolicy = await policyBundleFromInitialRequest(groupPolicyRequest);
  let organizationPolicy = await organizationPolicyBundleFromInitialRequest(
    parent.projection.organizationId,
    await buildInitialOrganizationPolicyRequest({
      identityTrustDomain: "https://api.example.test",
      adminGroupId: groupId,
      encapsulationPublicKey: parent.encapsulationPublicKey,
      groupHeads: [
        principalPolicyHead(groupPolicy),
        principalPolicyHead(groupPolicy, "members-group"),
      ],
      memberGroupId: "members-group",
      organizationId: parent.projection.organizationId,
      signingKeyPair: groupSigningKeyPair,
      userEncryptionKey: await createSyntheticUserEncryptionKeyTarget({
        publicKey: parent.encapsulationPublicKey,
        userId: groupSignerUserId,
      }),
      userId: groupSignerUserId,
    }),
  );
  const submittedRequests: ContainerMutationRequest[] = [];

  const shared = await withTestExecSql("container-group-share", (execSql) =>
    shareRemoteContainerWithGroup({
      reportSecurityIncident: async () => {},
      accessLevel: "read",
      apiClient: {
        reciteContainer: async () => null,
        evictContainerWriterProjection: () => {},
        commitOrganizationGroupPolicy: async (
          _organizationId,
          _groupId,
          mutation,
        ) => {
          submittedRequests.push(
            ...(mutation.groupPolicy.containerMutations ?? []),
          );
          groupPolicy = await policyBundleAfterMutation({
            mutation: mutation.groupPolicy,
            previous: groupPolicy,
          });
          organizationPolicy = await policyBundleAfterMutation({
            mutation: mutation.organizationPolicy,
            previous: organizationPolicy,
          });
          return {
            groupPolicy: policyReceiptFromBundle({
              ...groupPolicy,
              containerMutations: await Promise.all(
                submittedRequests.map((request) =>
                  createMutationResponseFromRequest(request),
                ),
              ),
            }),
            organizationPolicy: policyReceiptFromBundle(organizationPolicy),
          };
        },
        getContainerWriterProjectionResult: async () => ({
          ok: true,
          data: parent.projection,
        }),
        getContainerWriterProjection: async () => parent.projection,
        getCurrentPrincipalPolicy: async (principalType, principalId) => {
          if (principalType === "organization") {
            return organizationPolicy;
          }
          expect(principalType).toBe("group");
          expect(principalId).toBe(groupId);
          return groupPolicy;
        },
        shareContainer: async () => {
          throw new Error("Compound group share must use the policy PUT");
        },
      },
      author,
      containerId: parent.projection.containerId,
      execSql,
      expectedGroupName: "Admins",
      recipientGroupId: groupId,
      resolveProjectionUserKey: createParentProjectionUserKeyResolver(parent),
      resolveTrustedUserIdentity: Object.assign(
        async (userId: string) => {
          if (userId === parent.userId) {
            return createParentProjectionUserKeyResolver(parent)(userId);
          }
          expect(userId).toBe(groupSignerUserId);
          return createTestTrustedUserIdentity({
            encapsulationPublicKey: parent.encapsulationPublicKey,
            signingKeyFingerprint: groupSigningFingerprint,
            signingPublicKey: groupSigningKeyPair.signingPublicKey,
            userId,
          });
        },
        {
          userDeviceChain: async (
            identity: Parameters<
              NonNullable<
                ReturnType<
                  typeof createParentProjectionUserKeyResolver
                >["userDeviceChain"]
              >
            >[0],
          ) => {
            const parentResolver =
              createParentProjectionUserKeyResolver(parent);
            if (identity.userId === parent.userId) {
              return parentResolver.userDeviceChain?.(identity) ?? null;
            }
            const groupResolver = createTestTrustedUserIdentityLookupResolver(
              () => identity,
            );
            return groupResolver.userDeviceChain?.(identity) ?? null;
          },
        },
      ),
      signedAt: SIGNED_AT,
      signingKeyPair: groupSigningKeyPair,
      targetSecretKey: parent.secretKey,
    }),
  );

  expect(shared).not.toBeNull();
  const submittedRequest = submittedRequests[0];
  if (!submittedRequest) {
    throw new Error("Expected submitted share request");
  }

  const body =
    submittedRequest.body as unknown as ContainerGrantAccessEventBody;
  expect(body.grant).toEqual({
    accessLevel: "read",
    subjectId: groupId,
    subjectType: "group",
  });
  expect(body.referencedPrincipalHead).toEqual({
    principalType: "group",
    principalId: groupId,
    version: groupPolicy.currentState.version,
    keyEpoch: groupPolicy.currentState.keyEpoch,
    stateHash: groupPolicy.currentState.stateHash,
    keyFingerprint: groupPolicy.currentState.keyFingerprint,
  });
  expect(
    submittedRequest.principalPolicyRefs.map((ref) => ref.principalId),
  ).toEqual([groupId]);
  expect(
    (submittedRequest.wraps as unknown as ContainerKeyWrap[]).some(
      (wrap) => wrap.recipientKind === "group" && wrap.recipientId === groupId,
    ),
  ).toBe(true);
  expect(
    (
      submittedRequest.userRecipientKeys as unknown as ContainerUserRecipientKey[]
    ).map((key) => key.userId),
  ).toEqual([parent.userId]);
});

test("shareRemoteContainerWithGroup accepts empty groups signed by an org admin", async () => {
  const parent = await createParentProjection();
  const metadata = await createTestGroupMetadataProjection(parent);
  const { author } = await createAuthor({
    organizationId: parent.projection.organizationId,
    userId: parent.userId,
  });
  const groupSigningKeyPair = generateSigningSeedAndKeyPair();
  const groupEncapsulationKeyPair = generateKemSeedAndKeyPair();
  const groupSignerUserId = "org-admin-signer";
  const groupId = "group-empty";
  const adminGroupId = "admins-group";
  const groupSigningFingerprint = await toFingerprint(
    groupSigningKeyPair.signingPublicKey,
  );
  const adminPolicy = await policyBundleFromInitialRequest(
    await buildInitialGroupPolicyRequest({
      identityTrustDomain: "https://api.example.test",
      creatorEncapsulationKeyPair: groupEncapsulationKeyPair,
      groupId: adminGroupId,
      name: "Admins",
      signerUserId: groupSignerUserId,
      signingFingerprint: groupSigningFingerprint,
      signingKeyPair: groupSigningKeyPair,
    }),
  );
  const groupPolicyRequest = await buildInitialGroupPolicyRequest({
    identityTrustDomain: "https://api.example.test",
    creatorEncapsulationKeyPair: groupEncapsulationKeyPair,
    externalAuthority: {
      principalType: "group",
      principalId: adminPolicy.currentState.principalId,
      version: adminPolicy.currentState.version,
      keyEpoch: adminPolicy.currentState.keyEpoch,
      stateHash: adminPolicy.currentState.stateHash,
      keyFingerprint: adminPolicy.currentState.keyFingerprint,
    },
    groupId,
    grants: [
      {
        accessLevel: "read",
        containerId: parent.projection.containerId,
      },
    ],
    includeSignerAsAdmin: false,
    metadataKey: metadata.key,
    name: "Operators",
    signerUserId: groupSignerUserId,
    signingFingerprint: groupSigningFingerprint,
    signingKeyPair: groupSigningKeyPair,
  });
  const groupPolicy = await policyBundleFromInitialRequest(groupPolicyRequest);
  const organizationPolicyRequest = await buildInitialOrganizationPolicyRequest(
    {
      identityTrustDomain: "https://api.example.test",
      adminGroupId,
      encapsulationPublicKey: groupEncapsulationKeyPair.publicKey,
      groupHeads: [
        principalPolicyHead(adminPolicy),
        principalPolicyHead(adminPolicy, "members-group"),
        principalPolicyHead(groupPolicy),
      ],
      memberGroupId: "members-group",
      organizationId: parent.projection.organizationId,
      signingKeyPair: groupSigningKeyPair,
      userEncryptionKey: await createSyntheticUserEncryptionKeyTarget({
        publicKey: parent.encapsulationPublicKey,
        userId: groupSignerUserId,
      }),
      userId: groupSignerUserId,
    },
  );
  const organizationPolicy = await organizationPolicyBundleFromInitialRequest(
    parent.projection.organizationId,
    organizationPolicyRequest,
  );
  const submittedRequests: ContainerMutationRequest[] = [];

  const shared = await withTestExecSql(
    "container-empty-group-share",
    (execSql) =>
      shareRemoteContainerWithGroup({
        reportSecurityIncident: async () => {},
        accessLevel: "read",
        apiClient: {
          reciteContainer: async () => null,
          evictContainerWriterProjection: () => {},
          commitOrganizationGroupPolicy: async () => null,
          getContainerWriterProjectionResult: async (id) => ({
            ok: true,
            data:
              id === metadata.projection.containerId
                ? metadata.projection
                : parent.projection,
          }),
          getContainerWriterProjection: async (id) =>
            id === metadata.projection.containerId
              ? metadata.projection
              : parent.projection,
          getCurrentPrincipalPolicy: async (principalType, principalId) => {
            if (principalType === "organization") {
              expect(principalId).toBe(parent.projection.organizationId);
              return organizationPolicy;
            }

            if (principalId === adminGroupId) {
              return adminPolicy;
            }
            expect(principalId).toBe(groupId);
            return groupPolicy;
          },
          shareContainer: async (_containerId, request) => {
            submittedRequests.push(request);
            return createMutationResponseFromRequest(request);
          },
        },
        author,
        containerId: parent.projection.containerId,
        execSql,
        expectedGroupName: "Operators",
        readEncryptedName: (bundle) =>
          decryptGroupMetadata({
            key: metadata.key,
            groupId,
            payload: bundle.currentPayload.ciphertext,
          }),
        recipientGroupId: groupId,
        resolveProjectionUserKey: createParentProjectionUserKeyResolver(parent),
        resolveTrustedUserIdentity: createTestTrustedUserIdentityLookupResolver(
          (userId) => {
            expect(userId).toBe(groupSignerUserId);
            return createTestTrustedUserIdentity({
              encapsulationPublicKey: groupEncapsulationKeyPair.publicKey,
              signingKeyFingerprint: groupSigningFingerprint,
              signingPublicKey: groupSigningKeyPair.signingPublicKey,
              userId,
            });
          },
        ),
        signedAt: SIGNED_AT,
        targetSecretKey: parent.secretKey,
      }),
  );

  expect(shared).not.toBeNull();
  expect(groupPolicy.currentProjection).toEqual([]);
  const submittedRequest = submittedRequests[0];
  if (!submittedRequest) throw new Error("Missing share request");
  expect(
    submittedRequest.principalPolicyRefs.map((ref) => ref.principalId),
  ).toEqual([groupId]);
});
