import { expect, test } from "bun:test";
import type { AccessEvent } from "@tearleads/crypto";
import { createMockApiClient, createTestExecSql } from "@tearleads/test-utils";
import type { DocumentLinkSetMutationRequest } from "@tearleads/validators/request";
import type { DocumentWriterProjectionResponse } from "@tearleads/validators/response";
import { createLinkSetResponseFromRequest } from "../../../../test/helpers/data/documentFixtures";
import {
  linkedWriterProjection,
  linkLegFixture,
} from "../../../../test/helpers/workflows/linkSetLegFixture";
import { createRemoteDocumentServiceFixture } from "../../../../test/helpers/workflows/remoteDocumentServiceFixture";
import {
  acknowledgedDocumentLinkSetMutation,
  persistedDocumentLinkSetMutationStateFromResponse,
} from "../../../data/documents/shared/responses";
import { KeyingCheckpointRepository } from "../../../data/persistence/keyingCheckpoints/keyingCheckpointRepository";
import type { ExecSql } from "../../../data/sqlite/sqlSchema";

test("relinkRemoteDocument submits a verified signed link-set mutation", async () => {
  const resourceOrganizationId = "shared-organization";
  const leg = await linkLegFixture("remote-link", resourceOrganizationId);
  const { projection, sibling: siblingProjection, writerProjection } = leg;
  const submittedRequests: DocumentLinkSetMutationRequest[] = [];
  let requestedOrganizationId: string | undefined;
  const primedProjections: Array<{
    documentId: string;
    projection: DocumentWriterProjectionResponse;
  }> = [];
  const { close, execSql } = await createTestExecSql("remote-document-link");

  const linked = await createRemoteDocumentServiceFixture({
    api: createMockApiClient({
      listDocumentAttachments: async () => [],
      getContainerWriterProjection: async (containerId) =>
        containerId === siblingProjection.containerId
          ? siblingProjection
          : null,
      getDocumentWriterProjection: async (documentId) =>
        documentId === writerProjection.documentId ? writerProjection : null,
      primeDocumentWriterProjection: (documentId, primed) => {
        primedProjections.push({ documentId, projection: primed });
      },
      linkDocument: async (documentId, request, options) => {
        requestedOrganizationId =
          options?.expectedPaymentRequiredOrganizationId;
        submittedRequests.push(request);
        return createLinkSetResponseFromRequest(
          documentId,
          request,
          writerProjection.contentKeyBundle,
        );
      },
      unlinkDocument: async () => {
        throw new Error("Unexpected unlink call");
      },
    }),
    encapsulationSecretKey: leg.keyPair.secretKey,
    execSql,
  }).relinkRemoteDocument({
    author: leg.author,
    documentId: writerProjection.documentId,
    operation: "link",
    resolveProjectionUserKey: leg.resolveProjectionUserKey,
    targetContainerId: siblingProjection.containerId,
  });

  expect(submittedRequests).toHaveLength(1);
  expect(requestedOrganizationId).toBe(resourceOrganizationId);
  expect(linked?.contentKeyRotated).toBe(false);
  expect(linked?.linkedContainerIds).toEqual(
    [projection.containerId, siblingProjection.containerId].sort(),
  );
  if (!linked) {
    throw new Error("Expected remote link result");
  }
  expect(
    persistedDocumentLinkSetMutationStateFromResponse(
      linked.plan,
      linked.response,
    ),
  ).toEqual(linked.persistedState);
  // The link response carries enough to seed a verifiable writer projection,
  // so the first read after link resolves locally instead of a cold GET.
  expect(primedProjections).toHaveLength(1);
  const primedProjection = primedProjections[0]?.projection;
  expect(primedProjections[0]?.documentId).toBe(linked.response.id);
  if (!primedProjection) {
    throw new Error("Expected primed projection");
  }
  expect(primedProjection.authorizingContainerPaths).toEqual([
    projection,
    siblingProjection,
  ]);
  const acknowledged = acknowledgedDocumentLinkSetMutation(
    linked.plan,
    linked.response,
  );
  expect(primedProjection.contentKeyBundle).toEqual(
    acknowledged.contentKeyBundle,
  );
  expect(primedProjection.documentId).toBe(linked.response.id);
  expect(primedProjection.documentKekTargets).toEqual(
    acknowledged.documentKekTargets,
  );
  expect(primedProjection.documentManifest).toEqual(
    acknowledged.accessManifest,
  );
  expect(
    primedProjection.documentManifestHistory?.map(
      (bundle) => bundle.manifestHash,
    ),
  ).toEqual([writerProjection.documentManifest.manifestHash]);
  const rootManifestHash = projection.path.at(-1)?.manifestHash;
  const siblingManifestHash = siblingProjection.path.at(-1)?.manifestHash;
  if (!rootManifestHash || !siblingManifestHash) {
    throw new Error("Expected container projection leaf manifests");
  }
  expect(
    primedProjection.documentManifestContainerPaths?.map(
      (path) => path.at(-1)?.manifestHash,
    ),
  ).toEqual([rootManifestHash, siblingManifestHash]);
  expect(
    primedProjection.documentContainerManifestHistory?.map(
      (bundle) => bundle.manifestHash,
    ),
  ).toEqual([rootManifestHash, siblingManifestHash]);
  close();
});

test("link planning rolls back checkpoints after generation expiry", async () => {
  const leg = await linkLegFixture("expired-link", "author");
  const { sibling: siblingProjection, writerProjection } = leg;
  const database = await createTestExecSql("expired-link-generation");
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
    const linked = await createRemoteDocumentServiceFixture({
      api: createMockApiClient({
        listDocumentAttachments: async () => [],
        getContainerWriterProjection: async () => siblingProjection,
        getDocumentWriterProjection: async () => writerProjection,
        linkDocument: async () => {
          submitted = true;
          throw new Error("expired link must not submit");
        },
        primeDocumentWriterProjection: () => {},
        unlinkDocument: async () => {
          throw new Error("unexpected unlink");
        },
      }),
      encapsulationSecretKey: leg.keyPair.secretKey,
      execSql: guardedExecSql,
    }).relinkRemoteDocument({
      author: leg.author,
      documentId: writerProjection.documentId,
      operation: "link",
      resolveProjectionUserKey: leg.resolveProjectionUserKey,
      stillCurrent: () => !transactionStarted,
      targetContainerId: siblingProjection.containerId,
    });

    expect(linked).toBeNull();
    expect(transactionStarted).toBe(true);
    expect(submitted).toBe(false);
    const checkpoints = new KeyingCheckpointRepository(database.execSql);
    await expect(
      checkpoints.loadAccessManifestCheckpoint(
        "document",
        siblingProjection.organizationId,
        writerProjection.documentId,
      ),
    ).resolves.toBeNull();
    await expect(
      checkpoints.loadAccessManifestCheckpoint(
        "container",
        siblingProjection.organizationId,
        siblingProjection.containerId,
      ),
    ).resolves.toBeNull();
  } finally {
    database.close();
  }
});

test("relinkRemoteDocument rejects bad unlink target container signatures before sending", async () => {
  const leg = await linkLegFixture("remote-unlink", "author");
  const { projection } = leg;
  const linkedProjection = await linkedWriterProjection(leg);
  const tamperedTargetProjection = structuredClone(projection);
  const signedEvent = tamperedTargetProjection.path[0]?.event
    ?.event as unknown as AccessEvent | undefined;
  const signature = signedEvent?.signature;
  if (!signedEvent || typeof signature !== "string" || signature.length === 0) {
    throw new Error("Expected signed target container event fixture");
  }
  signedEvent.signature = `${signature.slice(0, -1)}${
    signature.endsWith("A") ? "B" : "A"
  }`;
  let unlinkCalled = false;
  const { close, execSql } = await createTestExecSql(
    "bad-unlink-target-signature",
  );

  await expect(
    createRemoteDocumentServiceFixture({
      api: createMockApiClient({
        listDocumentAttachments: async () => [],
        getContainerWriterProjection: async (containerId) =>
          containerId === projection.containerId
            ? tamperedTargetProjection
            : null,
        getDocumentWriterProjection: async (documentId) =>
          documentId === linkedProjection.documentId ? linkedProjection : null,
        primeDocumentWriterProjection: () => {},
        linkDocument: async () => {
          throw new Error("Unexpected link call");
        },
        unlinkDocument: async () => {
          unlinkCalled = true;
          throw new Error("Unexpected unlink call");
        },
      }),
      encapsulationSecretKey: leg.keyPair.secretKey,
      execSql,
    }).relinkRemoteDocument({
      author: leg.author,
      documentId: linkedProjection.documentId,
      operation: "unlink",
      resolveProjectionUserKey: leg.resolveProjectionUserKey,
      targetContainerId: projection.containerId,
    }),
  ).rejects.toMatchObject({ code: "signature_mismatch" });
  expect(unlinkCalled).toBe(false);
  close();
});
