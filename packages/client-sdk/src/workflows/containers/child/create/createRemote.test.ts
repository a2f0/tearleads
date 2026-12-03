import { expect, test } from "bun:test";
import { createMockApiClient, createTestExecSql } from "@tearleads/test-utils";
import {
  type ContainerCreateWithMetadataDocumentRequest,
  isContainerMutationRequest,
} from "@tearleads/validators/request";
import {
  createAuthor,
  createMutationResponseFromRequest,
  createParentProjection,
  createParentProjectionUserKeyResolver,
  SIGNED_AT,
  tamperFirstProjectionEventSignature,
} from "../../../../../test/helpers/data/containerFixtures";
import { createResponseFromRequest } from "../../../../../test/helpers/data/documentResponseFixtures";
import { createContainerMutationServiceFixture } from "../../../../../test/helpers/workflows/containerMutationServiceFixture";
import { KeyingCheckpointRepository } from "../../../../data/persistence/keyingCheckpoints/keyingCheckpointRepository";

test("createRemoteContainer fetches the parent projection and submits the composite create", async () => {
  const parent = await createParentProjection();
  const { author } = await createAuthor({
    organizationId: parent.projection.organizationId,
    userId: parent.userId,
  });
  const submittedRequests: ContainerCreateWithMetadataDocumentRequest[] = [];
  const { close, execSql } = await createTestExecSql("remote-child-create");
  try {
    const result = await createContainerMutationServiceFixture({
      api: createMockApiClient({
        getContainerWriterProjection: async (containerId) =>
          containerId === parent.projection.containerId
            ? parent.projection
            : null,
        getCurrentPrincipalPolicy: async () => null,
        createContainerWithMetadataDocumentResult: async (request) => {
          submittedRequests.push(request);
          return {
            ok: true as const,
            data: {
              container: await createMutationResponseFromRequest(
                request.container,
              ),
              metadataDocument: await createResponseFromRequest(
                request.metadataDocument,
              ),
            },
          };
        },
      }),
      execSql,
      encapsulationSecretKey: parent.secretKey,
      reportSecurityIncident: async () => undefined,
      resolveTrustedUserIdentity: createParentProjectionUserKeyResolver(parent),
    }).createRemoteContainer({
      author,
      containerId: "remote-child-container",
      metadataDocumentId: "remote-child-container-metadata-document",
      parentContainerId: parent.projection.containerId,
      resolveProjectionUserKey: createParentProjectionUserKeyResolver(parent),
      signedAt: SIGNED_AT,
    });

    expect(result?.containerId).toBe("remote-child-container");
    expect(result?.metadataDocumentId).toBe(
      "remote-child-container-metadata-document",
    );
    expect(submittedRequests).toHaveLength(1);
    expect(submittedRequests[0]?.container.expectedManifestHash).toBe(
      result?.plan.manifestHash,
    );
    expect(isContainerMutationRequest(result?.plan.request)).toBe(true);
    if (!result) {
      throw new Error("Expected remote container create result");
    }
    const checkpoints = new KeyingCheckpointRepository(execSql);
    await expect(
      checkpoints.loadAccessManifestCheckpoint(
        "container",
        result.plan.manifest.organizationId,
        result.plan.containerId,
      ),
    ).resolves.toEqual({
      objectKind: "container",
      objectId: result.plan.containerId,
      organizationId: result.plan.manifest.organizationId,
      epoch: result.plan.manifest.epoch,
      manifestHash: result.plan.manifestHash,
    });
    await expect(
      checkpoints.loadAccessManifestCheckpoint(
        "document",
        result.plan.manifest.organizationId,
        result.metadataDocumentId,
      ),
    ).resolves.toMatchObject({
      objectKind: "document",
      objectId: result.metadataDocumentId,
      organizationId: result.plan.manifest.organizationId,
      epoch: 1,
    });
  } finally {
    close();
  }
});

test("createRemoteContainer rejects a mismatched container acknowledgement without pinning either head", async () => {
  const parent = await createParentProjection();
  const { author } = await createAuthor({
    organizationId: parent.projection.organizationId,
    userId: parent.userId,
  });
  const containerId = "remote-child-tampered-ack";
  const metadataDocumentId = "remote-child-tampered-ack-metadata";
  const { close, execSql } = await createTestExecSql(
    "remote-child-tampered-ack",
  );
  try {
    await expect(
      createContainerMutationServiceFixture({
        api: createMockApiClient({
          createContainerWithMetadataDocumentResult: async (request) => {
            const container = await createMutationResponseFromRequest(
              request.container,
            );
            return {
              ok: true as const,
              data: {
                container: {
                  ...container,
                  containerKek: {
                    ...container.containerKek,
                    keyTargetHash: "f".repeat(64),
                  },
                },
                metadataDocument: await createResponseFromRequest(
                  request.metadataDocument,
                ),
              },
            };
          },
          getContainerWriterProjection: async () => parent.projection,
          getCurrentPrincipalPolicy: async () => null,
        }),
        execSql,
        encapsulationSecretKey: parent.secretKey,
        reportSecurityIncident: async () => undefined,
        resolveTrustedUserIdentity:
          createParentProjectionUserKeyResolver(parent),
      }).createRemoteContainer({
        author,
        containerId,
        metadataDocumentId,
        parentContainerId: parent.projection.containerId,
        resolveProjectionUserKey: createParentProjectionUserKeyResolver(parent),
      }),
    ).rejects.toThrow("Container mutation response KEK commitment mismatch");
    const checkpoints = new KeyingCheckpointRepository(execSql);
    await expect(
      checkpoints.loadAccessManifestCheckpoint(
        "container",
        parent.projection.organizationId,
        containerId,
      ),
    ).resolves.toBeNull();
    await expect(
      checkpoints.loadAccessManifestCheckpoint(
        "document",
        parent.projection.organizationId,
        metadataDocumentId,
      ),
    ).resolves.toBeNull();
  } finally {
    close();
  }
});

test("createRemoteContainer rejects a tampered metadataDocument acknowledgement without pinning either head", async () => {
  const parent = await createParentProjection();
  const { author } = await createAuthor({
    organizationId: parent.projection.organizationId,
    userId: parent.userId,
  });
  const containerId = "remote-child-tampered-meta-ack";
  const metadataDocumentId = "remote-child-tampered-meta-doc";
  const { close, execSql } = await createTestExecSql(
    "remote-child-tampered-meta-ack",
  );
  try {
    await expect(
      createContainerMutationServiceFixture({
        api: createMockApiClient({
          createContainerWithMetadataDocumentResult: async (request) => {
            const metadataDocument = await createResponseFromRequest(
              request.metadataDocument,
            );
            return {
              ok: true as const,
              data: {
                container: await createMutationResponseFromRequest(
                  request.container,
                ),
                metadataDocument: {
                  ...metadataDocument,
                  targetHash: "e".repeat(64),
                },
              },
            };
          },
          getContainerWriterProjection: async () => parent.projection,
          getCurrentPrincipalPolicy: async () => null,
        }),
        execSql,
        encapsulationSecretKey: parent.secretKey,
        reportSecurityIncident: async () => undefined,
        resolveTrustedUserIdentity:
          createParentProjectionUserKeyResolver(parent),
      }).createRemoteContainer({
        author,
        containerId,
        metadataDocumentId,
        parentContainerId: parent.projection.containerId,
        resolveProjectionUserKey: createParentProjectionUserKeyResolver(parent),
      }),
    ).rejects.toThrow("Document create response target hash mismatch");
    const checkpoints = new KeyingCheckpointRepository(execSql);
    await expect(
      checkpoints.loadAccessManifestCheckpoint(
        "container",
        parent.projection.organizationId,
        containerId,
      ),
    ).resolves.toBeNull();
    await expect(
      checkpoints.loadAccessManifestCheckpoint(
        "document",
        parent.projection.organizationId,
        metadataDocumentId,
      ),
    ).resolves.toBeNull();
  } finally {
    close();
  }
});

test("createRemoteContainer rejects bad parent projection signatures before sending", async () => {
  const parent = await createParentProjection();
  const { author } = await createAuthor({
    organizationId: parent.projection.organizationId,
    userId: parent.userId,
  });
  const tamperedProjection = tamperFirstProjectionEventSignature(
    parent.projection,
  );
  let createCalled = false;
  const { close, execSql } = await createTestExecSql(
    "remote-child-create-bad-parent",
  );

  try {
    await expect(
      createContainerMutationServiceFixture({
        api: createMockApiClient({
          getContainerWriterProjection: async () => tamperedProjection,
          getCurrentPrincipalPolicy: async () => null,
          createContainerWithMetadataDocumentResult: async () => {
            createCalled = true;
            throw new Error("Unexpected create call");
          },
        }),
        execSql,
        encapsulationSecretKey: parent.secretKey,
        reportSecurityIncident: async () => undefined,
        resolveTrustedUserIdentity:
          createParentProjectionUserKeyResolver(parent),
      }).createRemoteContainer({
        author,
        containerId: "bad-parent-signature-child",
        parentContainerId: parent.projection.containerId,
        resolveProjectionUserKey: createParentProjectionUserKeyResolver(parent),
      }),
    ).rejects.toMatchObject({ code: "signature_mismatch" });
    expect(createCalled).toBe(false);
  } finally {
    close();
  }
});
