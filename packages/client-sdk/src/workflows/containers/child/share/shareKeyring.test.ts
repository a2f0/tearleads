import { expect, test } from "bun:test";
import {
  computeContainerKekKeyringHash,
  generateKemSeedAndKeyPair,
} from "@tearleads/crypto";
import {
  createTestExecSql,
  registerContainerManifestBundles,
} from "@tearleads/test-utils";
import {
  createAuthor,
  createMutationResponseFromRequest,
  createParentProjection,
  createParentProjectionUserKeyResolver,
  createRecipientIdentityResolver,
  SIGNED_AT,
} from "../../../../../test/helpers/data/containerFixtures";
import { createContainerMutationServiceFixture } from "../../../../../test/helpers/workflows/containerMutationServiceFixture";
import { buildMaterializedContainerRekeyPlan } from "../rekey";

test("shareRemoteContainer rejects a response that drops the unchanged keyring", async () => {
  const parent = await createParentProjection();
  const { author } = parent;
  const recipientKeyPair = generateKemSeedAndKeyPair();
  const resolveProjectionUserKey =
    createParentProjectionUserKeyResolver(parent);
  const prepDatabase = await createTestExecSql(
    "container-share-keyring-tamper-prep",
  );
  const rekeyed = await buildMaterializedContainerRekeyPlan({
    author,
    execSql: prepDatabase.execSql,
    previousProjection: parent.projection,
    resolveProjectionUserKey,
    signedAt: SIGNED_AT,
    targetSecretKey: parent.secretKey,
  });
  prepDatabase.close();
  registerContainerManifestBundles(rekeyed.writerProjection.path);
  const database = await createTestExecSql("container-share-keyring-tamper");

  // A share keeps its epoch, so the response must name that exact keyring.
  // A server that drops it is rewriting immutable state.
  await expect(
    createContainerMutationServiceFixture({
      reportSecurityIncident: async () => {},
      api: {
        reciteContainer: async () => null,
        getContainerWriterProjection: async () => rekeyed.writerProjection,
        shareContainer: async (_containerId, request) => {
          const response = await createMutationResponseFromRequest(request);
          return {
            ...response,
            containerKek: { ...response.containerKek, keyringHash: null },
          };
        },
      },
      execSql: database.execSql,
      resolveTrustedUserIdentity: createRecipientIdentityResolver({
        encapsulationPublicKey: recipientKeyPair.publicKey,
        signingKeyFingerprint: author.signerKeyFingerprint,
        signingPublicKey: parent.signingPublicKey,
      }),
      encapsulationSecretKey: parent.secretKey,
    }).shareRemoteContainer({
      accessLevel: "read",
      author,
      containerId: rekeyed.writerProjection.containerId,
      recipientUserId: "user-2",
      resolveProjectionUserKey,
      signedAt: SIGNED_AT,
    }),
  ).rejects.toThrow("dropped its unchanged keyring");
  database.close();
});

test("shareRemoteContainer rejects a keyring injected into an epoch that had none", async () => {
  const parent = await createParentProjection();
  const { author } = await createAuthor({
    organizationId: parent.projection.organizationId,
    userId: parent.userId,
  });
  const recipientKeyPair = generateKemSeedAndKeyPair();
  const database = await createTestExecSql("container-share-keyring-inject");

  // The epoch has no keyring (epoch 1). A response that invents one would
  // become the next writer projection's history, so it must be refused.
  const injected = {
    version: 1,
    sealingSuite: "tearleads.container-kek-keyring.aes-256-gcm-current-kek",
    containerId: parent.projection.containerId,
    containerKeyEpochId:
      parent.projection.containerKeks.at(-1)?.containerKeyEpochId ?? "",
    iv: "A".repeat(16),
    sealed: "A".repeat(120),
  };

  await expect(
    createContainerMutationServiceFixture({
      reportSecurityIncident: async () => {},
      api: {
        reciteContainer: async () => null,
        getContainerWriterProjection: async () => parent.projection,
        shareContainer: async (_containerId, request) => {
          const response = await createMutationResponseFromRequest(request);
          return {
            ...response,
            containerKek: {
              ...response.containerKek,
              // Any keyring at all: the epoch had none to name.
              keyringHash: injected.iv.toLowerCase().repeat(4),
            },
          };
        },
      },
      execSql: database.execSql,
      resolveTrustedUserIdentity: createRecipientIdentityResolver({
        encapsulationPublicKey: recipientKeyPair.publicKey,
        signingKeyFingerprint: author.signerKeyFingerprint,
        signingPublicKey: parent.signingPublicKey,
      }),
      encapsulationSecretKey: parent.secretKey,
    }).shareRemoteContainer({
      accessLevel: "read",
      author,
      containerId: parent.projection.containerId,
      recipientUserId: "user-2",
      resolveProjectionUserKey: createParentProjectionUserKeyResolver(parent),
      signedAt: SIGNED_AT,
    }),
  ).rejects.toThrow("added a keyring to an unchanged epoch");
  database.close();
});

test.each(["stripped-epoch-2", "forged-epoch-2", "injected-epoch-1"] as const)(
  "shareRemoteContainer refuses a projection with %s keyring, reports an incident, and does not cache the KEK level",
  async (tamperMode) => {
    const parent = await createParentProjection();
    const { author } = parent;
    const recipientKeyPair = generateKemSeedAndKeyPair();
    const resolveProjectionUserKey =
      createParentProjectionUserKeyResolver(parent);
    const prepDatabase = await createTestExecSql(
      `container-share-keyring-${tamperMode}-prep`,
    );
    const rekeyed = await buildMaterializedContainerRekeyPlan({
      author,
      execSql: prepDatabase.execSql,
      previousProjection: parent.projection,
      resolveProjectionUserKey,
      signedAt: SIGNED_AT,
      targetSecretKey: parent.secretKey,
    });
    prepDatabase.close();
    registerContainerManifestBundles(rekeyed.writerProjection.path);

    const flippedSealed =
      (rekeyed.plan.keyring.sealed[0] === "A" ? "B" : "A") +
      rekeyed.plan.keyring.sealed.slice(1);
    const forgedKeyring = { ...rekeyed.plan.keyring, sealed: flippedSealed };
    const injectedKeyring = {
      ...rekeyed.plan.keyring,
      containerId: parent.projection.containerId,
      containerKeyEpochId:
        parent.projection.containerKeks.at(-1)?.containerKeyEpochId ?? "",
    };
    const baseProjection =
      tamperMode === "injected-epoch-1"
        ? parent.projection
        : rekeyed.writerProjection;
    const tamperedKeyring =
      tamperMode === "stripped-epoch-2"
        ? null
        : tamperMode === "forged-epoch-2"
          ? forgedKeyring
          : injectedKeyring;
    const tamperedProjection = {
      ...baseProjection,
      containerKeks: baseProjection.containerKeks.map((kek, index, all) =>
        index === all.length - 1 ? { ...kek, keyring: tamperedKeyring } : kek,
      ),
    };
    const expectedCode =
      tamperMode === "forged-epoch-2" ? "hash_mismatch" : "object_mismatch";
    const expectedAckKeyringHash =
      tamperedKeyring === null
        ? null
        : await computeContainerKekKeyringHash(tamperedKeyring);

    const database = await createTestExecSql(
      `container-share-keyring-${tamperMode}`,
    );
    const incidents: Array<{ error: unknown; context: unknown }> = [];
    let shareCalled = false;
    try {
      await expect(
        createContainerMutationServiceFixture({
          reportSecurityIncident: async (error, context) => {
            incidents.push({ context, error });
          },
          api: {
            reciteContainer: async () => null,
            getContainerWriterProjection: async () => tamperedProjection,
            shareContainer: async (_containerId, request) => {
              shareCalled = true;
              const response = await createMutationResponseFromRequest(request);
              return {
                ...response,
                containerKek: {
                  ...response.containerKek,
                  keyringHash: expectedAckKeyringHash,
                },
              };
            },
          },
          execSql: database.execSql,
          resolveTrustedUserIdentity: createRecipientIdentityResolver({
            encapsulationPublicKey: recipientKeyPair.publicKey,
            signingKeyFingerprint: author.signerKeyFingerprint,
            signingPublicKey: parent.signingPublicKey,
          }),
          encapsulationSecretKey: parent.secretKey,
        }).shareRemoteContainer({
          accessLevel: "read",
          author,
          containerId: baseProjection.containerId,
          recipientUserId: "user-2",
          resolveProjectionUserKey,
          signedAt: SIGNED_AT,
        }),
      ).rejects.toMatchObject({
        code: expectedCode,
        name: "KeyingVerificationError",
      });

      expect(shareCalled).toBe(false);
      expect(incidents).toHaveLength(1);
      expect(incidents[0]?.context).toMatchObject({
        objectId: baseProjection.containerId,
        objectKind: "container",
        operation: "container.share",
      });
      const cachedLevels = await database.execSql(
        "SELECT manifest_hash FROM verified_access_manifest_bundles WHERE object_kind = 'container-kek-level'",
      );
      expect(cachedLevels).toEqual([]);
    } finally {
      database.close();
    }
  },
);
