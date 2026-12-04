import { expect, test } from "bun:test";
import {
  type AnyVerifiedAccessManifest,
  generateKemSeedAndKeyPair,
} from "@tearleads/crypto";
import {
  createContainerWriterProjectionFixture,
  createMockApiClient,
  createTestExecSql,
} from "@tearleads/test-utils";
import { createAuthor } from "../../../../test/helpers/data/documentFixturePrimitives";
import { createResponseFromRequest } from "../../../../test/helpers/data/documentResponseFixtures";
import { createTestTrustedUserIdentityResolver } from "../../../../test/helpers/data/trustedUserIdentity";
import { createRemoteDocumentForTest as createRemoteDocument } from "../../../../test/helpers/workflows/remoteDocumentServiceFixture";
import { enforceAccessManifestCheckpoints } from "../../../data/keyingProjectionVerification/checkpoints/accessManifestCheckpointEnforcement";
import { KeyingCheckpointRepository } from "../../../data/persistence/keyingCheckpoints/keyingCheckpointRepository";
import type { ExecSql } from "../../../data/sqlite/sqlSchema";

test("document create guards projection verification after generation expiry", async () => {
  const { author, signingPublicKey } = await createAuthor();
  const keyPair = generateKemSeedAndKeyPair();
  const projection = await createContainerWriterProjectionFixture({
    containerId: "document-create-generation-container",
    encapsulationPublicKey: keyPair.publicKey,
    organizationId: author.organizationId,
    signerKeyFingerprint: author.signerKeyFingerprint,
    signerPrivateKey: author.signerPrivateKey,
    userId: author.signerUserId,
  });
  const resolveTrustedIdentity = createTestTrustedUserIdentityResolver({
    encapsulationPublicKey: keyPair.publicKey,
    signingKeyFingerprint: author.signerKeyFingerprint,
    signingPublicKey,
    userId: author.signerUserId,
  });
  const database = await createTestExecSql(
    "document-create-projection-generation",
  );
  let submitted = false;
  let current = true;
  let primed = false;

  try {
    const created = await createRemoteDocument({
      apiClient: createMockApiClient({
        createDocument: async (request) => {
          submitted = true;
          return createResponseFromRequest(request);
        },
        getContainerWriterProjection: async () => projection,
        primeDocumentWriterProjection: () => {
          primed = true;
        },
      }),
      author,
      containerId: projection.containerId,
      documentId: "document-create-expired-verification",
      execSql: database.execSql,
      resolveProjectionUserKey: Object.assign(
        async (userId: string) => {
          const identity = await resolveTrustedIdentity(userId);
          if (submitted) current = false;
          return identity;
        },
        resolveTrustedIdentity.userDeviceChain
          ? { userDeviceChain: resolveTrustedIdentity.userDeviceChain }
          : {},
      ),
      stillCurrent: () => current,
      targetSecretKey: keyPair.secretKey,
    });

    expect(created).toBeNull();
    expect(current).toBe(false);
    expect(primed).toBe(false);
  } finally {
    database.close();
  }
});

test("document create planning rolls back checkpoints after generation expiry", async () => {
  const { author, signingPublicKey } = await createAuthor();
  const keyPair = generateKemSeedAndKeyPair();
  const projection = await createContainerWriterProjectionFixture({
    containerId: "document-create-expired-planning-container",
    encapsulationPublicKey: keyPair.publicKey,
    organizationId: author.organizationId,
    signerKeyFingerprint: author.signerKeyFingerprint,
    signerPrivateKey: author.signerPrivateKey,
    userId: author.signerUserId,
  });
  const database = await createTestExecSql(
    "document-create-planning-generation",
  );
  let submitted = false;
  let transactionStarted = false;
  const guardedExecSql = (async (...args: Parameters<ExecSql>) => {
    const rows = await database.execSql(...args);
    if (args[0].trim().toUpperCase().startsWith("BEGIN")) {
      transactionStarted = true;
    }
    return rows;
  }) as ExecSql;

  try {
    const created = await createRemoteDocument({
      apiClient: createMockApiClient({
        createDocument: async () => {
          submitted = true;
          throw new Error("expired document create must not submit");
        },
        getContainerWriterProjection: async () => projection,
        primeDocumentWriterProjection: () => {},
      }),
      author,
      containerId: projection.containerId,
      documentId: "document-create-expired-planning",
      execSql: guardedExecSql,
      resolveProjectionUserKey: createTestTrustedUserIdentityResolver({
        encapsulationPublicKey: keyPair.publicKey,
        signingKeyFingerprint: author.signerKeyFingerprint,
        signingPublicKey,
        userId: author.signerUserId,
      }),
      stillCurrent: () => !transactionStarted,
      targetSecretKey: keyPair.secretKey,
    });

    expect(created).toBeNull();
    expect(transactionStarted).toBe(true);
    expect(submitted).toBe(false);
    await expect(
      new KeyingCheckpointRepository(
        database.execSql,
      ).loadAccessManifestCheckpoint(
        "container",
        projection.organizationId,
        projection.containerId,
      ),
    ).resolves.toBeNull();
  } finally {
    database.close();
  }
});

test("document create rejects a projection below the durable container pin", async () => {
  const { author, signingPublicKey } = await createAuthor();
  const keyPair = generateKemSeedAndKeyPair();
  const projection = await createContainerWriterProjectionFixture({
    containerId: "stale-required-pinned-container",
    encapsulationPublicKey: keyPair.publicKey,
    organizationId: author.organizationId,
    signerKeyFingerprint: author.signerKeyFingerprint,
    signerPrivateKey: author.signerPrivateKey,
    userId: author.signerUserId,
  });
  const database = await createTestExecSql("stale-required-newer-pin");
  const projectionHead = projection.path.at(-1);
  if (!projectionHead) throw new Error("Expected a container projection head");
  const newerManifestHash = "f".repeat(64);
  const newer = {
    checkpoint: {
      epoch: 2,
      manifestHash: newerManifestHash,
      objectId: projection.containerId,
      objectKind: "container",
      organizationId: projection.organizationId,
    },
    manifest: { previousManifestHash: projectionHead.manifestHash },
    manifestHash: newerManifestHash,
  } as unknown as AnyVerifiedAccessManifest;
  let submitted = false;

  try {
    await enforceAccessManifestCheckpoints({
      execSql: database.execSql,
      policies: [],
      verifiedHeads: [newer],
      verifiedManifests: [newer],
    });

    await expect(
      createRemoteDocument({
        apiClient: createMockApiClient({
          createDocument: async () => {
            submitted = true;
            throw new Error("stale projection must not be submitted");
          },
          getContainerWriterProjection: async () => projection,
          primeDocumentWriterProjection: () => undefined,
        }),
        author,
        containerId: projection.containerId,
        containerProjection: projection,
        documentId: "stale-required-pinned-document",
        execSql: database.execSql,
        resolveProjectionUserKey: createTestTrustedUserIdentityResolver({
          encapsulationPublicKey: keyPair.publicKey,
          signingKeyFingerprint: author.signerKeyFingerprint,
          signingPublicKey,
          userId: author.signerUserId,
        }),
        targetSecretKey: keyPair.secretKey,
      }),
    ).rejects.toMatchObject({ code: "rollback" });
    expect(submitted).toBe(false);
    await expect(
      new KeyingCheckpointRepository(
        database.execSql,
      ).loadAccessManifestCheckpoint(
        "container",
        projection.organizationId,
        projection.containerId,
      ),
    ).resolves.toMatchObject({
      epoch: 2,
      manifestHash: newerManifestHash,
    });
  } finally {
    database.close();
  }
});
