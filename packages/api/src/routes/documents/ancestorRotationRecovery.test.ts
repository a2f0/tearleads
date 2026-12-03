import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { signWriteHeader, type WriteHeader } from "@tearleads/crypto";
import { createTestUser } from "@tearleads/test-utils";
import type { DocumentSyncRequest } from "@tearleads/validators/request";
import {
  DOCUMENT_SYNC_ERROR_CODES,
  isDocumentSyncResponse,
} from "@tearleads/validators/response";
import { authenticate } from "../../../test/helpers/authenticate";
import {
  bindForTest,
  buildBind,
  stageBlob,
} from "../../../test/helpers/blobAttachmentKit";
import { buildRootContainerRekeyMutation } from "../../../test/helpers/containerRekey";
import { createSignedDocumentSyncRequest } from "../../../test/helpers/documentUpdateRequests";
import { createChildContainer } from "../../../test/helpers/keyingWriterProjectionChild";
import {
  accessManifestFromContainerResponse,
  bootstrapRoot,
  createDocument,
  kekStateFromContainerResponse,
} from "../../../test/helpers/keyingWriterProjectionKit";
import { registerUser } from "../../../test/helpers/registerUser";
import {
  decodeServedContainerProjection,
  decodeServedDocumentProjection,
  queryContainerWriterProjectionRequest,
  queryDocumentWriterProjectionRequest,
} from "../../../test/helpers/servedWriterProjection";
import {
  prefetchBlobKekTargets,
  resolveCurrentBlobKekTargets,
} from "../../access/read/blobKekTargets";
import { routeApp } from "../../routeApp";

test("ancestor rotation keeps recovery projections and document reads available while writes fail closed", async () => {
  const owner = createTestUser();
  await registerUser(owner);
  await authenticate(owner);
  const root = await bootstrapRoot(owner);
  const child = await createChildContainer({ parent: root, signer: owner });
  const childFixture = {
    bundle: await accessManifestFromContainerResponse(child),
    kekState: await kekStateFromContainerResponse(child),
    principalPolicies: root.principalPolicies,
  };
  const created = await createDocument({
    owner,
    root: childFixture,
    containerPath: [root.bundle, childFixture.bundle],
  });
  const blobId = crypto.randomUUID();
  const attachment = await buildBind({
    blobId,
    document: created,
    owner,
    root: childFixture,
    containerPath: [root.bundle, childFixture.bundle],
    stagedBlob: await stageBlob(owner, blobId),
  });
  await bindForTest({ blobId, owner, request: attachment.request });
  const headers = {
    Authorization: `Bearer ${owner.token}`,
    "Content-Type": "application/json",
  };
  const postSync = (request: DocumentSyncRequest) =>
    routeApp.request(`/documents/${created.id}/sync`, {
      method: "POST",
      headers,
      body: JSON.stringify(request),
    });
  const createChildWrite = async () => {
    const result = await createSignedDocumentSyncRequest({
      created,
      owner,
      root: childFixture,
    });
    const path = [root, childFixture];
    result.request.authorizingContainerPathRefs = [
      path.map(({ bundle, kekState }) => ({
        containerId: kekState.containerId,
        manifestHash: bundle.manifestHash,
      })),
    ];
    for (const update of result.request.outgoingUpdates) {
      const { signature: _signature, ...header } =
        update.writeHeader as unknown as WriteHeader;
      update.writeHeader = {
        ...(await signWriteHeader(
          {
            ...header,
            dependencyManifestHashes: path
              .map(({ bundle }) => bundle.manifestHash)
              .sort(),
          },
          owner.signing.signingPrivateKey,
        )),
      };
    }
    return result;
  };
  const initialWrite = await createChildWrite();
  const initialResponse = await postSync(initialWrite.request);
  expect(await initialResponse.clone().json()).not.toHaveProperty("error");
  expect(initialResponse.status).toBe(200);
  const pendingWrite = await createChildWrite();
  const rotation = await buildRootContainerRekeyMutation({
    previous: root,
    signer: owner,
  });
  const rotated = await routeApp.request(
    `/containers/${root.kekState.containerId}/rekey`,
    { method: "POST", headers, body: JSON.stringify(rotation.request) },
  );
  expect(rotated.status).toBe(200);

  const historicalPrefetch = await prefetchBlobKekTargets([blobId], db, true);
  expect(historicalPrefetch.allowHistoricalParentEpochs).toBe(true);
  expect(historicalPrefetch.containerTargetById).not.toBeNull();
  const recoveredTargets = await resolveCurrentBlobKekTargets(
    blobId,
    db,
    true,
    historicalPrefetch,
  );
  expect(recoveredTargets.targets.map((target) => target.containerId)).toEqual([
    child.containerId,
  ]);
  const strictError = await resolveCurrentBlobKekTargets(
    blobId,
    db,
    false,
    historicalPrefetch,
  ).catch((error: unknown) => error);
  expect(strictError).toBeInstanceOf(Error);
  if (!(strictError instanceof Error))
    throw new Error("Expected strict target refusal");
  expect(strictError.message).toContain("parent edge is stale");

  const childProjection = await queryContainerWriterProjectionRequest(
    child.containerId,
    owner.token,
  );
  expect(childProjection.status).toBe(200);
  decodeServedContainerProjection(await childProjection.json());
  const documentProjection = await queryDocumentWriterProjectionRequest(
    created.id,
    owner.token,
  );
  expect(documentProjection.status).toBe(200);
  decodeServedDocumentProjection(await documentProjection.json());
  const attachments = await routeApp.request(
    `/documents/${created.id}/attachments`,
    { headers },
  );
  expect(attachments.status).toBe(200);
  expect(await attachments.json()).toMatchObject([
    {
      bindingId: attachment.binding.bindingId,
      blobId,
      contentKeyBundle: attachment.request.contentKeyBundle,
      blobKekTargets: {
        targets: [
          {
            containerId: child.containerId,
            containerKeyEpochId: child.containerKek.containerKeyEpochId,
          },
        ],
      },
    },
  ]);
  const read = await postSync({
    contentKeyEpoch: created.contentKeyEpoch,
    expectedLinkSetManifestHash: created.manifestHash,
    expectedTargetHash: created.targetHash,
    localVersionVector: null,
    outgoingUpdates: [],
    supportsPullPagination: true,
  });
  expect(read.status).toBe(200);
  const body = await read.json();
  expect(isDocumentSyncResponse(body)).toBe(true);
  if (!isDocumentSyncResponse(body)) throw new Error("Expected sync response");
  expect(body.updates.map(({ id }) => id)).toContain(initialWrite.updateId);

  const write = await postSync(pendingWrite.request);
  expect(write.status).toBe(409);
  // Coded stale: the writer refetches its projection and repairs the chain.
  expect(await write.json()).toMatchObject({
    code: DOCUMENT_SYNC_ERROR_CODES.stateStale,
    error: expect.stringContaining("parent edge is stale"),
  });
});
