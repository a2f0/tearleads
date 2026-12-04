import { expect, test } from "bun:test";
import {
  deriveUserRecipientKeyEpochId,
  generateKemSeedAndKeyPair,
} from "@tearleads/crypto";
import { createTestExecSql } from "@tearleads/test-utils";
import { deriveOrganizationMetadataContainerSystemSlot } from "@tearleads/validators/containerSystemSlot";
import {
  createParentProjection,
  createParentProjectionUserKeyResolver,
} from "../../../../test/helpers/data/containerFixtures";
import { createTestGroupMetadataProjection } from "../../../../test/helpers/data/groupMetadataProjection";
import { policyBundleFromInitialRequest } from "../../../../test/helpers/data/principalPolicyFixtures";
import { createTestTrustedUserIdentityResolver } from "../../../../test/helpers/data/trustedUserIdentity";
import { TEST_SYNTHETIC_USER_DEVICE_STATE_HASH } from "../../../../test/helpers/data/userEncryptionKeyFixtures";
import {
  ensureContainerTables,
  saveContainer,
} from "../../../data/persistence/container-contents/containerPersistence";
import { buildInitialGroupPolicyRequest } from "../../../data/principals/principalPolicyRequest";
import { buildMaterializedContainerRekeyPlan } from "../../containers/child/rekey";
import { containerWriterProjectionFromRekeyPlan } from "../../containers/child/rekey/rekeyProjection";
import {
  createGroupMetadataAccess,
  GroupMetadataUnreadableError,
} from "./groupMetadataAccess";
import { MetadataRootBehindDirectoryError } from "./groupMetadataErrors";

async function fixture() {
  const member = generateKemSeedAndKeyPair();
  const parent = await createParentProjection({
    existingUserRecipient: {
      accessLevel: "read",
      publicKey: member.publicKey,
      recipientKeyEpochId: deriveUserRecipientKeyEpochId({
        userId: "directory-member",
        userDeviceStateHash: TEST_SYNTHETIC_USER_DEVICE_STATE_HASH,
        userKeyEpoch: 1,
      }),
      userId: "directory-member",
    },
  });
  const ownerResolver = createParentProjectionUserKeyResolver(parent);
  const memberResolver = createTestTrustedUserIdentityResolver({
    userId: "directory-member",
    encapsulationPublicKey: member.publicKey,
    signingPublicKey: parent.signingPublicKey,
    signingKeyFingerprint: parent.author.signerKeyFingerprint,
  });
  const resolveProjectionUserKey = Object.assign(
    async (userId: string) =>
      userId === "directory-member"
        ? memberResolver(userId)
        : ownerResolver(userId),
    {
      userDeviceChain: async (
        identity: Parameters<
          NonNullable<typeof ownerResolver.userDeviceChain>
        >[0],
      ) =>
        identity.userId === "directory-member"
          ? (memberResolver.userDeviceChain?.(identity) ?? null)
          : (ownerResolver.userDeviceChain?.(identity) ?? null),
    },
  );
  const metadata = await createTestGroupMetadataProjection(parent);
  const request = await buildInitialGroupPolicyRequest({
    identityTrustDomain: "https://api.example.test",
    creatorEncapsulationKeyPair: generateKemSeedAndKeyPair(),
    groupId: "private-custom-group",
    name: "Confidential team",
    metadataKey: metadata.key,
    includeSignerAsAdmin: false,
    signerUserId: parent.userId,
    signingFingerprint: parent.author.signerKeyFingerprint,
    signingKeyPair: {
      signingPrivateKey: parent.author.signerPrivateKey,
      signingPublicKey: parent.signingPublicKey,
    },
  });
  return {
    parent,
    member,
    metadata,
    resolveProjectionUserKey,
    bundle: await policyBundleFromInitialRequest(request),
  };
}

test("organization metadata readers decrypt a group with no group membership or group key", async () => {
  const { close, execSql } = await createTestExecSql(
    "group-metadata-nonmember",
  );
  try {
    const { parent, member, metadata, resolveProjectionUserKey, bundle } =
      await fixture();
    expect(bundle.currentProjection).toEqual([]);
    expect(bundle.currentMemberEnvelopes.envelopes).toEqual([]);
    const access = (targetSecretKey: Uint8Array) =>
      createGroupMetadataAccess({
        verifyMetadataContainer: async () => {},
        apiClient: {
          evictContainerWriterProjection: () => {},
          getContainerWriterProjection: async () => metadata.projection,
        },
        execSql,
        organizationId: parent.author.organizationId,
        resolveProjectionUserKey,
        targetSecretKey,
      });
    await expect(access(member.secretKey).readName(bundle)).resolves.toBe(
      "Confidential team",
    );
    // A reader that cannot unwrap the keyring fails closed, not per group.
    const locked = access(generateKemSeedAndKeyPair().secretKey).readName(
      bundle,
    );
    await expect(locked).rejects.toThrow();
    await expect(locked).rejects.not.toBeInstanceOf(
      GroupMetadataUnreadableError,
    );
  } finally {
    close();
  }
});

test("a fresh reader recovers existing group names after metadata key rotation", async () => {
  const { close, execSql } = await createTestExecSql("group-metadata-keyring");
  try {
    const { parent, member, metadata, resolveProjectionUserKey, bundle } =
      await fixture();
    const materializedPlan = await buildMaterializedContainerRekeyPlan({
      author: parent.author,
      execSql,
      previousProjection: metadata.projection,
      resolveProjectionUserKey,
      targetSecretKey: parent.secretKey,
    });
    const rotated = await containerWriterProjectionFromRekeyPlan({
      materializedPlan,
      previousProjection: metadata.projection,
    });
    expect(rotated.containerKeks.at(-1)?.containerKeyEpochId).not.toBe(
      metadata.key.containerKeyEpochId,
    );
    const access = createGroupMetadataAccess({
      verifyMetadataContainer: async () => {},
      apiClient: {
        evictContainerWriterProjection: () => {},
        getContainerWriterProjection: async () => rotated,
      },
      execSql,
      organizationId: parent.author.organizationId,
      resolveProjectionUserKey,
      targetSecretKey: member.secretKey,
    });
    await expect(access.readName(bundle)).resolves.toBe("Confidential team");
  } finally {
    close();
  }
});

test("an unsigned projection change or a different signed system container cannot supply a name key", async () => {
  const { close, execSql } = await createTestExecSql(
    "group-metadata-substitution",
  );
  try {
    const { parent, metadata, resolveProjectionUserKey, bundle } =
      await fixture();
    const target = metadata.projection.path.at(-1);
    if (!target) throw new Error("Expected metadata manifest");
    const forged = {
      ...metadata.projection,
      path: [
        ...metadata.projection.path.slice(0, -1),
        { ...target, state: { ...target.state, systemSlot: "forged" } },
      ],
    };
    for (const projection of [forged, parent.projection]) {
      const access = createGroupMetadataAccess({
        verifyMetadataContainer: async () => {},
        apiClient: {
          evictContainerWriterProjection: () => {},
          getContainerWriterProjection: async () => projection,
        },
        execSql,
        organizationId: parent.author.organizationId,
        resolveProjectionUserKey,
        targetSecretKey: parent.secretKey,
      });
      await expect(access.readName(bundle)).rejects.toThrow();
    }
  } finally {
    close();
  }
});

test("group creation discovers and verifies the organization metadata key", async () => {
  const { close, execSql } = await createTestExecSql(
    "group-metadata-discovery",
  );
  try {
    const { parent, metadata, resolveProjectionUserKey } = await fixture();
    const organizationId = parent.author.organizationId;
    await ensureContainerTables(execSql);
    const access = createGroupMetadataAccess({
      verifyMetadataContainer: async () => {},
      apiClient: {
        evictContainerWriterProjection: () => {},
        getContainerWriterProjection: async () => metadata.projection,
      },
      execSql,
      organizationId,
      resolveProjectionUserKey,
      targetSecretKey: parent.secretKey,
    });
    await expect(access.loadEncryptionKey()).rejects.toThrow(
      "has not been discovered",
    );
    await saveContainer(execSql, {
      id: metadata.key.containerId,
      organizationId,
      parentId: null,
      metadataDocumentId: null,
      systemSlot: await deriveOrganizationMetadataContainerSystemSlot({
        organizationId,
      }),
      name: "Organization metadata",
      icon: null,
    });
    await expect(access.loadEncryptionKey()).resolves.toEqual(metadata.key);
  } finally {
    close();
  }
});

test("a metadata root behind the directory is evicted and reloaded once", async () => {
  const { close, execSql } = await createTestExecSql("group-metadata-reload");
  try {
    const { parent, member, metadata, resolveProjectionUserKey, bundle } =
      await fixture();
    const evicted: string[] = [];
    const access = (staleReads: number) => {
      let reads = 0;
      return createGroupMetadataAccess({
        verifyMetadataContainer: async () => {
          reads += 1;
          if (reads <= staleReads) throw new MetadataRootBehindDirectoryError();
        },
        apiClient: {
          evictContainerWriterProjection: (containerId) => {
            evicted.push(containerId);
          },
          getContainerWriterProjection: async () => metadata.projection,
        },
        execSql,
        organizationId: parent.author.organizationId,
        resolveProjectionUserKey,
        targetSecretKey: member.secretKey,
      });
    };
    await expect(access(1).readName(bundle)).resolves.toBe("Confidential team");
    expect(evicted).toEqual([metadata.key.containerId]);
    // Honest servers re-cite the reserved groups in the advancing commit, so
    // a root still behind after a fresh read is an incident.
    evicted.length = 0;
    await expect(access(2).readName(bundle)).rejects.toMatchObject({
      code: "object_mismatch",
    });
    expect(evicted).toEqual([metadata.key.containerId]);
  } finally {
    close();
  }
});

test("a name that does not open under its cited key is unreadable for that group alone", async () => {
  const { close, execSql } = await createTestExecSql(
    "group-metadata-unreadable",
  );
  try {
    const { parent, member, metadata, resolveProjectionUserKey } =
      await fixture();
    // A dishonest admin cites the real metadata epoch but seals the name under
    // other key material; the API can check the citation, never the ciphertext.
    const poisoned = await policyBundleFromInitialRequest(
      await buildInitialGroupPolicyRequest({
        identityTrustDomain: "https://api.example.test",
        creatorEncapsulationKeyPair: generateKemSeedAndKeyPair(),
        groupId: "poisoned-group",
        name: "Unopenable",
        metadataKey: { ...metadata.key, keyMaterial: new Uint8Array(32) },
        includeSignerAsAdmin: false,
        signerUserId: parent.userId,
        signingFingerprint: parent.author.signerKeyFingerprint,
        signingKeyPair: {
          signingPrivateKey: parent.author.signerPrivateKey,
          signingPublicKey: parent.signingPublicKey,
        },
      }),
    );
    const access = createGroupMetadataAccess({
      verifyMetadataContainer: async () => {},
      apiClient: {
        evictContainerWriterProjection: () => {},
        getContainerWriterProjection: async () => metadata.projection,
      },
      execSql,
      organizationId: parent.author.organizationId,
      resolveProjectionUserKey,
      targetSecretKey: member.secretKey,
    });
    await expect(access.readName(poisoned)).rejects.toBeInstanceOf(
      GroupMetadataUnreadableError,
    );
  } finally {
    close();
  }
});
