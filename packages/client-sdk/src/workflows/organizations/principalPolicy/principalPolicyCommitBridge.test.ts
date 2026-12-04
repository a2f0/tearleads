import { expect, test } from "bun:test";
import {
  generateKemSeedAndKeyPair,
  generateSigningSeedAndKeyPair,
  type PrincipalPolicySignerPublicKey,
  type ReferencedPrincipalHead,
  toFingerprint,
} from "@tearleads/crypto";
import { createTestExecSql } from "@tearleads/test-utils";
import {
  buildInitialGroupPolicyRequest,
  readTestGroupName,
  testGroupMetadataKey,
} from "../../../../test/helpers/data/groupMetadata";
import {
  organizationPolicyBundleFromInitialRequest,
  policyBundleAfterMutation,
  policyBundleFromInitialRequest,
  policyReceiptFromBundle,
  principalPolicyHead,
} from "../../../../test/helpers/data/principalPolicyFixtures";
import {
  createFixtureUserIdentity,
  createTestTrustedUserIdentity,
  createTestTrustedUserIdentityLookupResolver,
} from "../../../../test/helpers/data/trustedUserIdentity";
import { createSyntheticUserEncryptionKeyTarget } from "../../../../test/helpers/data/userEncryptionKeyFixtures";
import { KeyingCheckpointRepository } from "../../../data/persistence/keyingCheckpoints/keyingCheckpointRepository";
import { PrincipalPolicyBundleRepository } from "../../../data/persistence/principalPolicy/principalPolicyBundleRepository";
import { buildInitialOrganizationPolicyRequest } from "../../../data/principals/organizationPolicyRequest";
import { buildAddGroupUserPolicyRequest } from "../groupPolicy/groupPolicyRequests";
import { addOrganizationGroupUser, removeOrganizationGroupUser } from "./index";

function signerPublicKeys(input: {
  signerUserId: string;
  signingFingerprint: string;
  signingKeyPair: ReturnType<typeof generateSigningSeedAndKeyPair>;
}): PrincipalPolicySignerPublicKey[] {
  return [
    {
      userId: input.signerUserId,
      signingKeyFingerprint: input.signingFingerprint,
      signingPublicKey: input.signingKeyPair.signingPublicKey,
    },
  ];
}

test("remove group user bridges committed policy writes before caching the rotation", async () => {
  const signingKeyPair = generateSigningSeedAndKeyPair();
  const remainingUserKem = generateKemSeedAndKeyPair();
  const signerUserId = crypto.randomUUID();
  const removedUserId = crypto.randomUUID();
  const { identity: removedUserIdentity } = await createFixtureUserIdentity({
    userId: removedUserId,
  });
  const organizationId = crypto.randomUUID();
  const groupId = crypto.randomUUID();
  const adminGroupId = crypto.randomUUID();
  const memberGroupId = crypto.randomUUID();
  const signingFingerprint = await toFingerprint(
    signingKeyPair.signingPublicKey,
  );
  const initialRequest = await buildInitialGroupPolicyRequest({
    identityTrustDomain: "https://api.example.test",
    metadataKey: testGroupMetadataKey(organizationId),
    creatorEncapsulationKeyPair: remainingUserKem,
    groupId,
    name: "Operators",
    signerUserId,
    signingFingerprint,
    signingKeyPair,
  });
  const initialPolicy = await policyBundleFromInitialRequest(initialRequest);
  const adminPolicy = await policyBundleFromInitialRequest(
    await buildInitialGroupPolicyRequest({
      identityTrustDomain: "https://api.example.test",
      metadataKey: testGroupMetadataKey(organizationId),
      creatorEncapsulationKeyPair: remainingUserKem,
      groupId: adminGroupId,
      name: "Admins",
      signerUserId,
      signingFingerprint,
      signingKeyPair,
    }),
  );
  const addedMutation = await buildAddGroupUserPolicyRequest({
    currentPolicy: initialPolicy,
    currentPolicySignerPublicKeys: signerPublicKeys({
      signerUserId,
      signingFingerprint,
      signingKeyPair,
    }),
    currentUsers: [],
    currentUserEncryptionKeys: [],
    currentUserSecretKey: remainingUserKem.secretKey,
    localPolicyCheckpoint: null,
    signerUserId,
    signingFingerprint,
    signingKeyPair,
    targetUser: removedUserIdentity,
    targetUserEncryptionKey: await createSyntheticUserEncryptionKeyTarget({
      publicKey: removedUserIdentity.encapsulationPublicKey,
      userId: removedUserIdentity.userId,
    }),
  });
  const previousPolicy = await policyBundleAfterMutation({
    mutation: addedMutation,
    previous: initialPolicy,
  });
  let organizationPolicy = await organizationPolicyBundleFromInitialRequest(
    organizationId,
    await buildInitialOrganizationPolicyRequest({
      identityTrustDomain: "https://api.example.test",
      adminGroupId,
      encapsulationPublicKey: remainingUserKem.publicKey,
      groupHeads: [
        principalPolicyHead(adminPolicy),
        principalPolicyHead(adminPolicy, memberGroupId),
        principalPolicyHead(previousPolicy),
      ],
      memberGroupId,
      organizationId,
      signingKeyPair,
      userEncryptionKey: await createSyntheticUserEncryptionKeyTarget({
        publicKey: remainingUserKem.publicKey,
        userId: signerUserId,
      }),
      userId: signerUserId,
    }),
  );
  const { close, execSql } = await createTestExecSql(
    "organization-principal-policy-commit-bridge",
  );
  const calls: string[] = [];
  let policyReadCount = 0;
  let boundHead: ReferencedPrincipalHead | null = null;
  let currentPolicy = previousPolicy;
  const remainingUserIdentity = createTestTrustedUserIdentity({
    encapsulationKeyFingerprint: await toFingerprint(
      remainingUserKem.publicKey,
    ),
    encapsulationPublicKey: remainingUserKem.publicKey,
    signingKeyFingerprint: signingFingerprint,
    signingPublicKey: signingKeyPair.signingPublicKey,
    userId: signerUserId,
  });
  const identities = new Map<string, typeof remainingUserIdentity>([
    [signerUserId, remainingUserIdentity],
    [removedUserId, removedUserIdentity],
  ]);
  const resolveTrustedUserIdentity =
    createTestTrustedUserIdentityLookupResolver(
      (userId) => identities.get(userId) ?? null,
    );
  const apiClient: Parameters<
    typeof removeOrganizationGroupUser
  >[0]["apiClient"] = {
    getCurrentPrincipalPolicy: async (principalType, principalId) => {
      if (principalType === "organization") {
        expect(principalId).toBe(organizationId);
        return organizationPolicy;
      }
      if (principalId === adminGroupId) {
        return adminPolicy;
      }
      expect(principalId).toBe(groupId);
      policyReadCount += 1;
      calls.push(policyReadCount === 1 ? "read-previous" : "read-current");
      return currentPolicy;
    },
    commitOrganizationGroupPolicy: async (
      _organizationId,
      principalId,
      input,
    ) => {
      expect(principalId).toBe(groupId);
      calls.push("put-policy");
      const previousPolicy = currentPolicy;
      currentPolicy = await policyBundleAfterMutation({
        mutation: input.groupPolicy,
        previous: previousPolicy,
      });
      organizationPolicy = await policyBundleAfterMutation({
        mutation: input.organizationPolicy,
        previous: organizationPolicy,
      });
      return {
        groupPolicy: policyReceiptFromBundle({
          ...currentPolicy,
          containerMutations: [],
        }),
        organizationPolicy: policyReceiptFromBundle({
          ...organizationPolicy,
          containerMutations: [],
        }),
      };
    },
  };

  try {
    await new PrincipalPolicyBundleRepository(
      execSql,
    ).savePrincipalPolicyBundle(previousPolicy, organizationId);

    const directoryBefore = organizationPolicy.currentState;
    const returnedPolicy = await removeOrganizationGroupUser({
      currentUserSecretKey: remainingUserKem.secretKey,
      readEncryptedName: readTestGroupName,
      expectedGroupName: "Operators",
      afterPolicyCommitBeforeCache: async () => {
        calls.push("bridge");
        expect(calls).toEqual([
          "read-previous",
          "bind-head",
          "prepare-containers",
          "put-policy",
          "bridge",
        ]);
        expect(currentPolicy.currentState.keyEpoch).toBe(2);
        expect(boundHead).toEqual({
          principalType: "group",
          principalId: groupId,
          version: currentPolicy.currentState.version,
          keyEpoch: currentPolicy.currentState.keyEpoch,
          stateHash: currentPolicy.currentState.stateHash,
          keyFingerprint: currentPolicy.currentState.keyFingerprint,
        });
        const cachedDuringBridge = await new PrincipalPolicyBundleRepository(
          execSql,
        ).loadPrincipalPolicyBundle("group", groupId);
        expect(cachedDuringBridge?.currentState.stateHash).toBe(
          previousPolicy.currentState.stateHash,
        );
        expect(cachedDuringBridge?.currentState.keyEpoch).toBe(1);
        const checkpointDuringBridge = await new KeyingCheckpointRepository(
          execSql,
        ).loadPrincipalPolicyCheckpoint("group", groupId);
        expect(checkpointDuringBridge).toEqual({
          principalType: "group",
          principalId: groupId,
          version: currentPolicy.currentState.version,
          stateHash: currentPolicy.currentState.stateHash,
        });
        expect(
          (
            await new PrincipalPolicyBundleRepository(
              execSql,
            ).loadAllPrincipalPolicyBundles()
          ).map((bundle) => bundle.currentState.stateHash),
        ).toEqual(
          expect.arrayContaining([
            previousPolicy.currentState.stateHash,
            currentPolicy.currentState.stateHash,
          ]),
        );
        const retained = (
          await new PrincipalPolicyBundleRepository(
            execSql,
          ).loadAllPrincipalPolicyBundles()
        ).find(
          (bundle) =>
            bundle.currentState.stateHash ===
            currentPolicy.currentState.stateHash,
        );
        expect(retained?.previousStates).toEqual(currentPolicy.previousStates);
      },
      apiClient,
      beforePolicyCommit: (head) => {
        calls.push("bind-head");
        boundHead = head;
        expect(head).toEqual({
          principalType: "group",
          principalId: groupId,
          version: currentPolicy.currentState.version + 1,
          keyEpoch: currentPolicy.currentState.keyEpoch + 1,
          stateHash: expect.any(String),
          keyFingerprint: expect.any(String),
        });
      },
      execSql,
      groupId,
      organizationId,
      prepareContainerMutations: async ({ nextPolicy }) => {
        calls.push("prepare-containers");
        if (!boundHead) {
          throw new Error("Expected the policy head before container planning");
        }
        expect(nextPolicy.stateHash).toBe(boundHead.stateHash);
        expect(nextPolicy.keyEpoch).toBe(
          previousPolicy.currentState.keyEpoch + 1,
        );
        expect(calls).toEqual([
          "read-previous",
          "bind-head",
          "prepare-containers",
        ]);
        return [];
      },
      removedUserId,
      resolveTrustedUserIdentity,
      signerUserId,
      signingFingerprint,
      signingKeyPair,
    });

    expect(calls).toEqual([
      "read-previous",
      "bind-head",
      "prepare-containers",
      "put-policy",
      "bridge",
      "read-current",
    ]);
    expect(returnedPolicy.currentState.stateHash).toBe(
      currentPolicy.currentState.stateHash,
    );
    const cachedAfterBridge = await new PrincipalPolicyBundleRepository(
      execSql,
    ).loadPrincipalPolicyBundle("group", groupId);
    expect(cachedAfterBridge?.currentState.stateHash).toBe(
      currentPolicy.currentState.stateHash,
    );
    expect(cachedAfterBridge?.currentState.keyEpoch).toBe(2);
    // Admins are unchanged and the signer's secret opens the directory key,
    // so the directory successor keeps it.
    expect(organizationPolicy.currentState.version).toBe(
      directoryBefore.version + 1,
    );
    expect(organizationPolicy.currentState.keyEpoch).toBe(
      directoryBefore.keyEpoch,
    );
    expect(organizationPolicy.currentState.keyFingerprint).toBe(
      directoryBefore.keyFingerprint,
    );

    const concurrentUserId = crypto.randomUUID();
    const { identity: concurrentIdentity } = await createFixtureUserIdentity({
      userId: concurrentUserId,
    });
    identities.set(concurrentUserId, concurrentIdentity);
    const expectedAddHead: { current: ReferencedPrincipalHead | null } = {
      current: null,
    };
    await expect(
      addOrganizationGroupUser({
        readEncryptedName: readTestGroupName,
        afterPolicyCommitBeforeCache: async () => {
          await new PrincipalPolicyBundleRepository(
            execSql,
          ).savePrincipalPolicyBundle(currentPolicy, organizationId);
          const concurrentMutation = await buildAddGroupUserPolicyRequest({
            currentPolicy,
            currentPolicySignerPublicKeys: signerPublicKeys({
              signerUserId,
              signingFingerprint,
              signingKeyPair,
            }),
            currentUsers: [],
            currentUserEncryptionKeys: [],
            currentUserSecretKey: remainingUserKem.secretKey,
            localPolicyCheckpoint: null,
            signerUserId,
            signingFingerprint,
            signingKeyPair,
            targetUser: concurrentIdentity,
            targetUserEncryptionKey:
              await createSyntheticUserEncryptionKeyTarget({
                publicKey: concurrentIdentity.encapsulationPublicKey,
                userId: concurrentIdentity.userId,
              }),
          });
          currentPolicy = await policyBundleAfterMutation({
            mutation: concurrentMutation,
            previous: currentPolicy,
          });
        },
        apiClient,
        beforePolicyCommit: (head) => {
          expectedAddHead.current = head;
        },
        currentUserSecretKey: remainingUserKem.secretKey,
        execSql,
        groupId,
        organizationId,
        resolveTrustedUserIdentity,
        signerUserId,
        signingFingerprint,
        signingKeyPair,
        targetUserId: removedUserId,
        expectedGroupName: "Operators",
      }),
    ).rejects.toThrow("Updated group policy advanced during root re-wrap");

    const cachedAfterConcurrentAdvance =
      await new PrincipalPolicyBundleRepository(
        execSql,
      ).loadPrincipalPolicyBundle("group", groupId);
    const boundAddHead = expectedAddHead.current;
    expect(boundAddHead).not.toBeNull();
    if (!boundAddHead) {
      throw new Error("Expected the added policy head to be bound");
    }
    expect(cachedAfterConcurrentAdvance?.currentState.stateHash).toBe(
      boundAddHead.stateHash,
    );
    expect(cachedAfterConcurrentAdvance?.currentState.stateHash).not.toBe(
      currentPolicy.currentState.stateHash,
    );
  } finally {
    close();
  }
});
