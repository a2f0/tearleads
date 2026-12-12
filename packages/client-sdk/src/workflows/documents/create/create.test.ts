import { expect, test } from "bun:test";
import {
  deriveContainerKekWrappingPublicKey,
  generateKemSeedAndKeyPair,
  KeyingVerificationError,
} from "@tearleads/crypto";
import {
  createContainerWriterProjectionFixture,
  createMockApiClient,
  createTestExecSql,
} from "@tearleads/test-utils";
import type { DocumentCreateRequest } from "@tearleads/validators/request";
import type { DocumentCreateResponse } from "@tearleads/validators/response";
import {
  DOCUMENT_MUTATION_ERROR_CODES,
  type DocumentWriterProjectionResponse,
} from "@tearleads/validators/response";
import {
  createParentProjection,
  createParentProjectionUserKeyResolver,
  tamperFirstProjectionEventSignature,
} from "../../../../test/helpers/data/containerFixtures";
import {
  createAuthor,
  createResponseFromRequest,
} from "../../../../test/helpers/data/documentFixtures";
import { createTestTrustedUserIdentityResolver } from "../../../../test/helpers/data/trustedUserIdentity";
import { createRemoteDocumentForTest as createRemoteDocument } from "../../../../test/helpers/workflows/remoteDocumentServiceFixture";
import { acknowledgedDocumentCreate } from "../../../data/documents/shared/responses";
import { KeyingCheckpointRepository } from "../../../data/persistence/keyingCheckpoints/keyingCheckpointRepository";
import { documentWriterProjectionFromCreateResponse } from "./index";

test("createRemoteDocument submits the materialized request and persists the verified response", async () => {
  const { author, signingPublicKey } = await createAuthor();
  const keyPair = generateKemSeedAndKeyPair();
  const projection = await createContainerWriterProjectionFixture({
    containerId: "remote-container",
    encapsulationPublicKey: keyPair.publicKey,
    organizationId: author.organizationId,
    signerKeyFingerprint: author.signerKeyFingerprint,
    signerPrivateKey: author.signerPrivateKey,
    userId: author.signerUserId,
  });
  const submittedRequests: DocumentCreateRequest[] = [];
  const primedProjections: Array<{
    documentId: string;
    projection: DocumentWriterProjectionResponse;
  }> = [];
  const { close, execSql } = await createTestExecSql("remote-document-create");
  const created = await createRemoteDocument({
    apiClient: createMockApiClient({
      createDocument: async (request) => {
        submittedRequests.push(request);
        return createResponseFromRequest(request);
      },
      getContainerWriterProjection: async (containerId) =>
        containerId === projection.containerId ? projection : null,
      primeDocumentWriterProjection: (documentId, primed) => {
        primedProjections.push({ documentId, projection: primed });
      },
    }),
    author,
    containerId: projection.containerId,
    documentId: "document-remote",
    eventId: "event-remote",
    execSql,
    resolveProjectionUserKey: createTestTrustedUserIdentityResolver({
      encapsulationPublicKey: keyPair.publicKey,
      signingKeyFingerprint: author.signerKeyFingerprint,
      signingPublicKey,
      userId: author.signerUserId,
    }),
    signedAt: "2026-04-27T00:00:00.000Z",
    targetSecretKey: keyPair.secretKey,
  });
  expect(created?.documentId).toBe("document-remote");
  if (!created) {
    throw new Error("Expected remote document create result");
  }
  const { response } = created;
  if (!response) {
    throw new Error("Expected create response on a fresh create result");
  }
  if (!created.plan) {
    throw new Error("Expected create plan on a fresh create result");
  }
  expect(submittedRequests).toHaveLength(1);
  const acknowledged = acknowledgedDocumentCreate(created.plan, response);
  expect(created.persistedState).toEqual({
    documentId: "document-remote",
    contentKeyBundle: JSON.stringify(acknowledged.contentKeyBundle),
    documentKekTargets: JSON.stringify(acknowledged.documentKekTargets),
    documentManifestBundle: JSON.stringify(acknowledged.accessManifest),
  });
  expect(created.writerProjection).toEqual({
    policyEvidence: {
      organization: null,
      organizationPayloads: [],
      groups: [],
    },
    authorizingContainerPaths: [projection],
    contentKeyBundle: acknowledged.contentKeyBundle,
    documentContainerManifestHistory: [
      ...projection.path,
      ...projection.containerKeks.flatMap(
        (kek) => kek.containerManifestHistory,
      ),
    ],
    documentId: "document-remote",
    documentKekTargets: acknowledged.documentKekTargets,
    documentManifest: acknowledged.accessManifest,
    documentManifestContainerPaths: [[...projection.path]],
    documentManifestHistory: [],
  });
  // The create response carries enough to seed the projection cache, so the
  // first read after create resolves locally instead of a cold GET.
  expect(primedProjections).toEqual([
    { documentId: "document-remote", projection: created.writerProjection },
  ]);
  await expect(
    new KeyingCheckpointRepository(execSql).loadAccessManifestCheckpoint(
      "document",
      created.plan.manifest.organizationId,
      created.plan.documentId,
    ),
  ).resolves.toEqual({
    objectKind: "document",
    objectId: created.plan.documentId,
    organizationId: created.plan.manifest.organizationId,
    epoch: created.plan.manifest.epoch,
    manifestHash: created.plan.manifestHash,
  });
  close();
});

const createAcknowledgementTampers: readonly {
  readonly label: string;
  readonly message: string;
  readonly tamper: (response: DocumentCreateResponse) => DocumentCreateResponse;
}[] = [
  {
    label: "event hash",
    message: "Document create response manifest hash mismatch",
    tamper: (response) => ({ ...response, eventHash: "0".repeat(64) }),
  },
  {
    label: "manifest hash",
    message: "Document create response manifest hash mismatch",
    tamper: (response) => ({ ...response, manifestHash: "0".repeat(64) }),
  },
  {
    label: "target hash",
    message: "Document create response target hash mismatch",
    tamper: (response) => ({ ...response, targetHash: "0".repeat(64) }),
  },
  {
    label: "content-key epoch",
    message: "Document create response content-key epoch mismatch",
    tamper: (response) => ({
      ...response,
      contentKeyEpoch: response.contentKeyEpoch + 1,
    }),
  },
];

for (const { label, message, tamper } of createAcknowledgementTampers) {
  test(`createRemoteDocument rejects a tampered ${label} without pinning it`, async () => {
    const { author, signingPublicKey } = await createAuthor();
    const keyPair = generateKemSeedAndKeyPair();
    const documentId = "document-tampered-ack";
    const projection = await createContainerWriterProjectionFixture({
      containerId: "tampered-ack-container",
      encapsulationPublicKey: keyPair.publicKey,
      organizationId: author.organizationId,
      signerKeyFingerprint: author.signerKeyFingerprint,
      signerPrivateKey: author.signerPrivateKey,
      userId: author.signerUserId,
    });
    const { close, execSql } = await createTestExecSql(
      "remote-document-tampered-ack",
    );
    try {
      await expect(
        createRemoteDocument({
          apiClient: createMockApiClient({
            createDocument: async (request) =>
              tamper(await createResponseFromRequest(request)),
            getContainerWriterProjection: async () => projection,
            primeDocumentWriterProjection: () => undefined,
          }),
          author,
          containerId: projection.containerId,
          documentId,
          execSql,
          resolveProjectionUserKey: createTestTrustedUserIdentityResolver({
            encapsulationPublicKey: keyPair.publicKey,
            signingKeyFingerprint: author.signerKeyFingerprint,
            signingPublicKey,
            userId: author.signerUserId,
          }),
          targetSecretKey: keyPair.secretKey,
        }),
      ).rejects.toThrow(message);
      await expect(
        new KeyingCheckpointRepository(execSql).loadAccessManifestCheckpoint(
          "document",
          projection.organizationId,
          documentId,
        ),
      ).resolves.toBeNull();
    } finally {
      close();
    }
  });
}

test("createRemoteDocument adopts an existing remote document when a retry with a stable id conflicts", async () => {
  const { author, signingPublicKey } = await createAuthor();
  const keyPair = generateKemSeedAndKeyPair();
  const projection = await createContainerWriterProjectionFixture({
    containerId: "remote-container",
    encapsulationPublicKey: keyPair.publicKey,
    organizationId: author.organizationId,
    signerKeyFingerprint: author.signerKeyFingerprint,
    signerPrivateKey: author.signerPrivateKey,
    userId: author.signerUserId,
  });
  const resolveProjectionUserKey = createTestTrustedUserIdentityResolver({
    encapsulationPublicKey: keyPair.publicKey,
    signingKeyFingerprint: author.signerKeyFingerprint,
    signingPublicKey,
    userId: author.signerUserId,
  });
  // Simulate a lost create response followed by a stable-id 409 retry.
  const server: {
    commitCount: number;
    committed: { projection: DocumentWriterProjectionResponse } | null;
  } = { commitCount: 0, committed: null };
  const primedProjections: Array<{
    documentId: string;
    projection: DocumentWriterProjectionResponse;
  }> = [];
  const apiClient = createMockApiClient({
    createDocument: async () => null,
    createDocumentResult: async (
      request: DocumentCreateRequest,
      options?: { expectedPaymentRequiredOrganizationId?: string },
    ) => {
      expect(options?.expectedPaymentRequiredOrganizationId).toBe(
        author.organizationId,
      );
      if (server.committed) {
        return {
          kind: "http",
          method: "POST",
          path: "/documents",
          statusText: "Conflict",
          code: DOCUMENT_MUTATION_ERROR_CODES.manifestAlreadyExists,
          message: "POST /documents: 409 Conflict: already exists",
          ok: false as const,
          report: () => {},
          status: 409,
        };
      }
      const response = await createResponseFromRequest(request);
      server.committed = {
        projection: documentWriterProjectionFromCreateResponse({
          containerProjection: projection,
          response,
        }),
      };
      server.commitCount += 1;
      // The commit succeeded server-side, but the response never reached us.
      return {
        kind: "network",
        method: "POST",
        path: "/documents",
        statusText: "",
        message: "POST /documents: network error",
        ok: false as const,
        report: () => {},
        status: null,
      };
    },
    getContainerWriterProjection: async (containerId: string) =>
      containerId === projection.containerId ? projection : null,
    getDocumentWriterProjection: async (documentId: string) =>
      server.committed?.projection.documentId === documentId
        ? server.committed.projection
        : null,
    primeDocumentWriterProjection: (
      documentId: string,
      primed: DocumentWriterProjectionResponse,
    ) => {
      primedProjections.push({ documentId, projection: primed });
    },
  });
  const { close, execSql } = await createTestExecSql("adopt-remote-document");
  const knownContentKey = crypto.getRandomValues(new Uint8Array(32));
  // First attempt: commits server-side, but the response is lost, so the caller
  // sees a failure and no result.
  const firstAttempt = await createRemoteDocument({
    apiClient,
    author,
    containerId: projection.containerId,
    contentKey: knownContentKey,
    documentId: "document-stable",
    execSql,
    resolveProjectionUserKey,
    signedAt: "2026-04-27T00:00:00.000Z",
    targetSecretKey: keyPair.secretKey,
  });
  expect(firstAttempt).toBeNull();
  const committedProjection = server.committed?.projection;
  if (!committedProjection) {
    throw new Error("Expected the first attempt to commit a document");
  }
  // Retry with the same stable id: the server 409s, and the client adopts the
  // already-committed document instead of creating a duplicate.
  const adopted = await createRemoteDocument({
    apiClient,
    author,
    containerId: projection.containerId,
    documentId: "document-stable",
    execSql,
    resolveProjectionUserKey,
    signedAt: "2026-04-27T00:00:00.000Z",
    targetSecretKey: keyPair.secretKey,
  });
  if (!adopted) {
    throw new Error("Expected the retry to adopt the existing remote document");
  }
  // Exactly one document was created server-side.
  expect(server.commitCount).toBe(1);
  expect(adopted.documentId).toBe("document-stable");
  // Adopt has no fresh create response or matching plan.
  expect(adopted.response).toBeUndefined();
  expect(adopted.plan).toBeUndefined();
  // The recovered content key is the committed one, not the retry's fresh key.
  expect(Array.from(adopted.contentKey)).toEqual(Array.from(knownContentKey));
  expect(adopted.writerProjection).toEqual(committedProjection);
  expect(primedProjections).toContainEqual({
    documentId: "document-stable",
    projection: committedProjection,
  });
  close();
});

test("createRemoteDocument does not report a conflict when adoption fails transiently", async () => {
  const { author, signingPublicKey } = await createAuthor();
  const keyPair = generateKemSeedAndKeyPair();
  const projection = await createContainerWriterProjectionFixture({
    containerId: "remote-container",
    encapsulationPublicKey: keyPair.publicKey,
    organizationId: author.organizationId,
    signerKeyFingerprint: author.signerKeyFingerprint,
    signerPrivateKey: author.signerPrivateKey,
    userId: author.signerUserId,
  });
  let reported = false;
  let surfaced = false;
  const { close, execSql } = await createTestExecSql(
    "transient-document-adoption",
  );
  const adopted = await createRemoteDocument({
    apiClient: createMockApiClient({
      createDocument: async () => null,
      // Every submit 409s (the first attempt already committed remotely).
      createDocumentResult: async () => ({
        kind: "http",
        method: "POST",
        path: "/documents",
        statusText: "Conflict",
        code: DOCUMENT_MUTATION_ERROR_CODES.manifestAlreadyExists,
        message: "POST /documents: 409 Conflict: already exists",
        ok: false as const,
        report: () => {
          reported = true;
        },
        status: 409,
      }),
      getContainerWriterProjection: async (containerId: string) =>
        containerId === projection.containerId ? projection : null,
      // Adoption cannot complete: the writer-projection fetch fails transiently.
      getDocumentWriterProjection: async () => null,
      primeDocumentWriterProjection: () => {},
    }),
    author,
    containerId: projection.containerId,
    documentId: "document-stable",
    execSql,
    onTerminalSubmitFailure: () => {
      surfaced = true;
    },
    resolveProjectionUserKey: createTestTrustedUserIdentityResolver({
      encapsulationPublicKey: keyPair.publicKey,
      signingKeyFingerprint: author.signerKeyFingerprint,
      signingPublicKey,
      userId: author.signerUserId,
    }),
    signedAt: "2026-04-27T00:00:00.000Z",
    targetSecretKey: keyPair.secretKey,
  });
  // The conflict is expected during an idempotent retry; failing to adopt it yet
  // must not surface as a UI error — the sync engine retries on a later tick.
  // Only a refused read of the document is recorded (createAdoptionBirth).
  expect(adopted).toBeNull();
  expect(reported).toBe(false);
  expect(surfaced).toBe(false);
  close();
});

test("createRemoteDocument rejects substituted container wrapping public key before submitting", async () => {
  const parent = await createParentProjection();
  const leaf = parent.projection.path.at(-1);
  if (!leaf) throw new Error("Expected leaf manifest in parent projection");
  const substitutedPublicKey = await deriveContainerKekWrappingPublicKey({
    containerId: parent.projection.containerId,
    keyMaterial: crypto.getRandomValues(new Uint8Array(32)),
  });
  const tamperedProjection = {
    ...parent.projection,
    path: [
      ...parent.projection.path.slice(0, -1),
      {
        ...leaf,
        state: {
          ...leaf.state,
          containerKeyPublicKey: substitutedPublicKey,
        },
      },
    ],
  };
  let createCalled = false;
  const { close, execSql } = await createTestExecSql(
    "document-substituted-kek",
  );

  await expect(
    createRemoteDocument({
      apiClient: createMockApiClient({
        createDocument: async () => {
          createCalled = true;
          throw new Error("Unexpected document create");
        },
        getContainerWriterProjection: async (containerId) =>
          containerId === tamperedProjection.containerId
            ? tamperedProjection
            : null,
        primeDocumentWriterProjection: () => {},
      }),
      author: parent.author,
      containerId: tamperedProjection.containerId,
      documentId: "document-substituted-kek",
      execSql,
      resolveProjectionUserKey: createParentProjectionUserKeyResolver(parent),
      targetSecretKey: parent.secretKey,
    }),
  ).rejects.toBeInstanceOf(KeyingVerificationError);
  expect(createCalled).toBe(false);
  close();
});

test("createRemoteDocument rejects bad container projection signatures before submitting", async () => {
  const parent = await createParentProjection();
  const tamperedProjection = tamperFirstProjectionEventSignature(
    parent.projection,
  );
  let createCalled = false;
  const { close, execSql } = await createTestExecSql(
    "document-bad-container-signature",
  );

  await expect(
    createRemoteDocument({
      apiClient: createMockApiClient({
        createDocument: async () => {
          createCalled = true;
          throw new Error("Unexpected document create");
        },
        getContainerWriterProjection: async (containerId) =>
          containerId === tamperedProjection.containerId
            ? tamperedProjection
            : null,
        primeDocumentWriterProjection: () => {},
      }),
      author: parent.author,
      containerId: tamperedProjection.containerId,
      documentId: "document-bad-container-signature",
      execSql,
      resolveProjectionUserKey: createParentProjectionUserKeyResolver(parent),
      targetSecretKey: parent.secretKey,
    }),
  ).rejects.toMatchObject({ code: "signature_mismatch" });
  expect(createCalled).toBe(false);
  close();
});
