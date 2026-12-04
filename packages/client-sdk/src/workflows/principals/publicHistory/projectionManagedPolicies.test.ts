import { expect, test } from "bun:test";
import {
  buildPrincipalStateSigningInput,
  type ContainerKekRecipientTarget,
  type ContainerKeyEpoch,
  computeContainerKekMaterialId,
  computeContainerKekRecipientTargetHash,
  computeContainerKeyEpochHash,
  computePrincipalStateHash,
  computeUserIdentityBundleFingerprint,
  deriveContainerKekWrappingPublicKey,
  derivePrincipalRecipientKeyEpochId,
  deriveUserRecipientKeyEpochId,
  generateKemSeedAndKeyPair,
  referencedUserDeviceHeadFromProgress,
  signPrincipalState,
  toFingerprint,
  wrapDekForRecipients,
} from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import { createTestExecSql, type TestExecSql } from "@tearleads/test-utils";
import type {
  ContainerWriterProjectionResponse,
  PrincipalPolicyBundleResponse,
} from "@tearleads/validators/response";
import {
  createContainerManifestFixture,
  createParentProjection,
  createParentProjectionUserKeyResolver,
  createUserContainerWrap,
  SIGNED_AT,
} from "../../../../test/helpers/data/containerFixtures";
import { createProjectionPolicyEvidence } from "../../../../test/helpers/data/projectionPolicyEvidence";
import { createFixtureUserIdentity } from "../../../../test/helpers/data/trustedUserIdentity";
import { projectionPolicyWarmer } from "../../../../test/helpers/workflows/projectionPolicyWarmer";
import { unwrapContainerKekPath } from "../../../data/documents/shared/containerKek/containerKekPath";
import { PrincipalPolicyBundleRepository } from "../../../data/persistence/principalPolicy/principalPolicyBundleRepository";

async function createGroupPrincipalPolicyBundle(input: {
  memberRecipientPublicKeys: Array<{
    userId: string;
    publicKey: Uint8Array;
    signingPublicKey: Uint8Array;
  }>;
  members: Array<{ userId: string }>;
  principalId: string;
  principalKem: {
    publicKey: Uint8Array;
    secretKey: Uint8Array;
  };
  signedAt: string;
  signer: {
    recipientPublicKey: Uint8Array;
    signerKeyFingerprint: string;
    signerPrivateKey: Uint8Array;
    signerUserId: string;
    signingPublicKey: Uint8Array;
  };
}): Promise<PrincipalPolicyBundleResponse> {
  const currentProjection = [
    {
      userId: input.signer.signerUserId,
      identityBundleFingerprint: await computeUserIdentityBundleFingerprint({
        identityTrustDomain: "https://api.example.test",
        userId: input.signer.signerUserId,
        signingPublicKey: input.signer.signingPublicKey,
        encapsulationPublicKey: input.signer.recipientPublicKey,
      }),
      role: "admin" as const,
    },
    ...(await Promise.all(
      input.members.map(async (member) => {
        const recipient = input.memberRecipientPublicKeys.find(
          (entry) => entry.userId === member.userId,
        );
        if (!recipient) throw new Error("Missing member recipient key");
        return {
          userId: member.userId,
          role: "member" as const,
          identityBundleFingerprint: await computeUserIdentityBundleFingerprint(
            {
              identityTrustDomain: "https://api.example.test",
              userId: member.userId,
              signingPublicKey: recipient.signingPublicKey,
              encapsulationPublicKey: recipient.publicKey,
            },
          ),
        };
      }),
    )),
  ];
  const payloadCiphertext = `${input.principalId}-payload`;
  const recipients = [
    {
      userId: input.signer.signerUserId,
      publicKey: input.signer.recipientPublicKey,
    },
    ...input.memberRecipientPublicKeys,
  ];
  const wrappedMembers = await wrapDekForRecipients(
    input.principalKem.secretKey,
    recipients.map((recipient) => recipient.publicKey),
  );
  const memberEnvelopes = recipients.map((recipient, index) => {
    const wrappedMember = wrappedMembers[index];
    if (!wrappedMember) {
      throw new Error("Expected wrapped principal member key");
    }

    return {
      userId: recipient.userId,
      userDeviceStateHash: "a".repeat(64),
      userKeyEpoch: 1,
      memberKeyFingerprint: wrappedMember.keyFingerprint,
      kemCipherText: bytesToBase64(wrappedMember.kemCipherText),
      wrappedKey: bytesToBase64(wrappedMember.wrappedKey),
    };
  });
  const signedState = await signPrincipalState(
    await buildPrincipalStateSigningInput({
      principalType: "group",
      principalId: input.principalId,
      version: 1,
      prevStateHash: null,
      keyEpoch: 1,
      encapsulationPublicKey: bytesToBase64(input.principalKem.publicKey),
      keyFingerprint: await toFingerprint(input.principalKem.publicKey),
      members: currentProjection.map((member) => ({ userId: member.userId })),
      memberEnvelopes,
      projection: currentProjection,
      grants: [],
      payloadCiphertext,
      externalAuthority: null,
      signedAt: input.signedAt,
      signerDeviceId: "root",
      signerUserId: input.signer.signerUserId,
      signerUserKeyFingerprint: input.signer.signerKeyFingerprint,
    }),
    input.signer.signerPrivateKey,
  );
  const stateHash = await computePrincipalStateHash(signedState);

  return {
    currentMemberEnvelopes: {
      principalType: "group",
      principalId: input.principalId,
      stateHash,
      epoch: 1,
      envelopes: memberEnvelopes,
    },
    currentPayload: {
      ciphertext: payloadCiphertext,
    },
    currentGrants: [],
    currentProjection,
    currentState: {
      ...signedState,
      createdAt: input.signedAt,
      stateHash,
    },
    previousStates: [],
  };
}

async function withProjectionDatabase<T>(
  name: string,
  run: (execSql: TestExecSql) => Promise<T>,
): Promise<T> {
  const { close, execSql } = await createTestExecSql(name);
  try {
    return await run(execSql);
  } finally {
    close();
  }
}

test("unwrapContainerKekPath verifies cached group policies before managed-principal unwrap", async () => {
  const parent = await createParentProjection();
  const groupKem = generateKemSeedAndKeyPair();
  const groupMemberKem = generateKemSeedAndKeyPair();
  const groupMemberUserId = "group-member-user";
  const groupMember = await createFixtureUserIdentity({
    userId: groupMemberUserId,
    encapsulationPublicKey: groupMemberKem.publicKey,
  });
  const groupBundle = await createGroupPrincipalPolicyBundle({
    memberRecipientPublicKeys: [
      {
        userId: groupMemberUserId,
        publicKey: groupMemberKem.publicKey,
        signingPublicKey: groupMember.identity.signingPublicKey,
      },
    ],
    members: [{ userId: groupMemberUserId }],
    principalId: "group-managed-container-access",
    principalKem: groupKem,
    signedAt: SIGNED_AT,
    signer: {
      ...parent.author,
      recipientPublicKey: parent.encapsulationPublicKey,
      signingPublicKey: parent.signingPublicKey,
    },
  });
  const groupHead = {
    principalType: "group" as const,
    principalId: groupBundle.currentState.principalId,
    version: groupBundle.currentState.version,
    keyEpoch: groupBundle.currentState.keyEpoch,
    stateHash: groupBundle.currentState.stateHash,
    keyFingerprint: groupBundle.currentState.keyFingerprint,
  };
  const containerId = "managed-group-container";
  const containerKek = crypto.getRandomValues(new Uint8Array(32));
  const containerKeyEpochId = await computeContainerKekMaterialId({
    containerId,
    keyEpoch: 1,
    keyMaterial: containerKek,
  });
  const ownerUserDeviceHead = referencedUserDeviceHeadFromProgress(
    parent.userDeviceProgress,
  );
  const manifest = await createContainerManifestFixture({
    containerKeyPublicKey: await deriveContainerKekWrappingPublicKey({
      containerId,
      keyMaterial: containerKek,
    }),
    author: parent.author,
    containerId,
    containerKeyEpochId,
    directGrants: [
      {
        subjectType: "group",
        subjectId: groupHead.principalId,
        accessLevel: "write",
      },
      {
        subjectType: "user",
        subjectId: parent.userId,
        accessLevel: "admin",
      },
    ],
    eventId: "managed-group-container-event-1",
    metadataDocumentId: "managed-group-container-metadata-document",
    organizationId: parent.projection.organizationId,
    referencedPrincipalHeads: [groupHead],
    referencedUserDeviceHeads: [ownerUserDeviceHead],
    signingPublicKey: parent.signingPublicKey,
  });
  const signerRecipientKeyEpochId =
    deriveUserRecipientKeyEpochId(ownerUserDeviceHead);
  const signerWrap = await createUserContainerWrap({
    containerKeyEpochId,
    containerKek,
    publicKey: parent.userEncryptionPublicKey,
    recipientKeyEpochId: signerRecipientKeyEpochId,
    userId: parent.userId,
    wrapManifestHash: manifest.manifestHash,
  });
  const [groupWrappedKek] = await wrapDekForRecipients(containerKek, [
    groupKem.publicKey,
  ]);
  if (!groupWrappedKek) {
    throw new Error("Expected wrapped group KEK");
  }
  const groupRecipientTarget: ContainerKekRecipientTarget = {
    recipientKind: "group",
    recipientId: groupHead.principalId,
    recipientKeyEpochId: derivePrincipalRecipientKeyEpochId(groupHead),
    recipientKeyFingerprint: groupWrappedKek.keyFingerprint,
  };
  const userRecipientTarget: ContainerKekRecipientTarget = {
    recipientKind: "user",
    recipientId: parent.userId,
    recipientKeyEpochId: signerRecipientKeyEpochId,
    recipientKeyFingerprint: signerWrap.recipientKeyFingerprint,
  };
  const recipientTargets = [groupRecipientTarget, userRecipientTarget];
  const keyEpoch: ContainerKeyEpoch = {
    id: containerKeyEpochId,
    containerId,
    keyEpoch: 1,
    accessManifestHash: manifest.manifestHash,
    parentContainerKeyEpochId: null,
    createdByEventHash: manifest.event.eventHash,
    createdByManifestHash: manifest.manifestHash,
  };
  const { policyEvidence, bundles } = await createProjectionPolicyEvidence({
    author: parent.author,
    group: groupBundle,
    signingPublicKey: parent.signingPublicKey,
    encapsulationKeyPair: {
      publicKey: parent.encapsulationPublicKey,
      secretKey: parent.secretKey,
    },
  });
  const projection: ContainerWriterProjectionResponse = {
    policyEvidence,
    containerId,
    organizationId: parent.projection.organizationId,
    path: [
      manifest as unknown as ContainerWriterProjectionResponse["path"][number],
    ],
    containerKeks: [
      {
        accessManifestHash: manifest.manifestHash,
        containerId,
        containerKeyEpoch: 1,
        containerKeyEpochId,
        keyEpoch: keyEpoch as unknown as Record<string, unknown>,
        keyEpochHash: await computeContainerKeyEpochHash(keyEpoch),
        keyTargetHash:
          await computeContainerKekRecipientTargetHash(recipientTargets),
        parentContainerKeyEpochId: null,
        containerManifestHistory: [],
        keyring: null,
        recipientTargets: recipientTargets as unknown as Record<
          string,
          unknown
        >[],
        wraps: [
          signerWrap,
          {
            containerKeyEpochId,
            recipientKind: "group",
            recipientId: groupHead.principalId,
            recipientKeyEpochId: groupRecipientTarget.recipientKeyEpochId,
            recipientKeyFingerprint: groupWrappedKek.keyFingerprint,
            kemCipherText: bytesToBase64(groupWrappedKek.kemCipherText),
            wrappedKey: bytesToBase64(groupWrappedKek.wrappedKey),
            wrapManifestHash: manifest.manifestHash,
          },
        ],
      },
    ],
  };
  const resolveParent = createParentProjectionUserKeyResolver(parent);
  const resolveProjectionUserKey = Object.assign(
    async (userId: string) =>
      userId === groupMemberUserId
        ? groupMember.identity
        : resolveParent(userId),
    {
      userDeviceChain: async (
        identity: Parameters<
          NonNullable<typeof resolveParent.userDeviceChain>
        >[0],
      ) =>
        identity.userId === groupMemberUserId
          ? null
          : (resolveParent.userDeviceChain?.(identity) ?? null),
    },
  );
  const { close, execSql } = await createTestExecSql(
    "managed-principal-projection-verification",
  );

  try {
    await new PrincipalPolicyBundleRepository(
      execSql,
    ).ensurePrincipalPolicyTables();
    await new PrincipalPolicyBundleRepository(
      execSql,
    ).savePrincipalPolicyBundle(groupBundle, parent.author.organizationId);

    const groupMemberKeks = await unwrapContainerKekPath({
      execSql,
      projection,
      resolveProjectionUserKey,
      secretKey: groupMemberKem.secretKey,
      warmReferencedPrincipalPolicies: projectionPolicyWarmer({
        execSql,
        bundles,
        resolveUserKey: resolveProjectionUserKey,
      }),
    });

    expect(Array.from(groupMemberKeks.get(containerKeyEpochId) ?? [])).toEqual(
      Array.from(containerKek),
    );
  } finally {
    close();
  }
});

test("unwrapContainerKekPath fails closed for managed-principal KEK projections", async () => {
  const parent = await createParentProjection();
  const groupHead = {
    principalType: "group" as const,
    principalId: "group-1",
    version: 1,
    keyEpoch: 1,
    stateHash: await toFingerprint(new TextEncoder().encode("group-state-1")),
    keyFingerprint: await toFingerprint(
      new TextEncoder().encode("group-key-1"),
    ),
  };
  const managedManifest = await createContainerManifestFixture({
    containerKeyPublicKey: await deriveContainerKekWrappingPublicKey({
      containerId: parent.parentKekState.containerId,
      keyMaterial: parent.parentContainerKek,
    }),
    author: parent.author,
    containerId: parent.parentKekState.containerId,
    containerKeyEpochId: parent.parentKekState.containerKeyEpochId,
    directGrants: [
      {
        subjectType: "user",
        subjectId: parent.userId,
        accessLevel: "admin",
      },
      {
        subjectType: "group",
        subjectId: groupHead.principalId,
        accessLevel: "write",
      },
    ],
    eventId: "managed-parent-container-event-1",
    metadataDocumentId: "parent-container-metadata-document",
    organizationId: parent.projection.organizationId,
    referencedPrincipalHeads: [groupHead],
    referencedUserDeviceHeads: [
      referencedUserDeviceHeadFromProgress(parent.userDeviceProgress),
    ],
    signingPublicKey: parent.signingPublicKey,
  });
  const managedProjection: ContainerWriterProjectionResponse = {
    ...parent.projection,
    path: [
      managedManifest as unknown as ContainerWriterProjectionResponse["path"][number],
    ],
  };

  await withProjectionDatabase(
    "projection-missing-group-policy",
    async (execSql) =>
      await expect(
        unwrapContainerKekPath({
          execSql,
          projection: managedProjection,
          resolveProjectionUserKey:
            createParentProjectionUserKeyResolver(parent),
          secretKey: parent.secretKey,
        }),
      ).rejects.toThrow("Projection omits required principal policy evidence"),
  );
});
