import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { signWriteHeader, type WriteHeader } from "@tearleads/crypto";
import type { DocumentSyncRequest } from "@tearleads/validators/request";
import {
  DOCUMENT_SYNC_ERROR_CODES,
  isDocumentSyncResponse,
} from "@tearleads/validators/response";
import { buildRootContainerRekeyMutation } from "../../../test/helpers/containers/containerRekey";
import { stageAndBindDocumentBlob } from "../../../test/helpers/documents/blobRewrapFixtures";
import { buildDocumentPullSyncRequest } from "../../../test/helpers/documents/pullQueryFixtures";
import {
  getAuthedRoute,
  postContainerRoute,
  postDocumentRoute,
} from "../../../test/helpers/documents/routeFixtures";
import { createSignedDocumentSyncRequest } from "../../../test/helpers/documentUpdateRequests";
import { createChildContainer } from "../../../test/helpers/keyingWriterProjectionChild";
import {
  accessManifestFromContainerResponse,
  createDocument,
  kekStateFromContainerResponse,
  registeredRoot,
} from "../../../test/helpers/keyingWriterProjectionKit";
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

test("ancestor rotation keeps recovery projections and document reads available while writes fail closed", async () => {
  const { owner, root } = await registeredRoot();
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
  const attachment = await stageAndBindDocumentBlob({
    containerPath: [root.bundle, childFixture.bundle],
    document: created,
    owner,
    root: childFixture,
  });
  const postSync = (request: DocumentSyncRequest) =>
    postDocumentRoute(owner.token, created.id, "sync", request);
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
  const rotated = await postContainerRoute(
    owner.token,
    root.kekState.containerId,
    "rekey",
    rotation.request,
  );
  expect(rotated.status).toBe(200);

  const historicalPrefetch = await prefetchBlobKekTargets(
    [attachment.blobId],
    db,
    true,
  );
  expect(historicalPrefetch.allowHistoricalParentEpochs).toBe(true);
  expect(historicalPrefetch.containerTargetById).not.toBeNull();
  const recoveredTargets = await resolveCurrentBlobKekTargets(
    attachment.blobId,
    db,
    true,
    historicalPrefetch,
  );
  expect(recoveredTargets.targets.map((target) => target.containerId)).toEqual([
    child.containerId,
  ]);
  const strictError = await resolveCurrentBlobKekTargets(
    attachment.blobId,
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
  const attachments = await getAuthedRoute(
    owner.token,
    `/documents/${created.id}/attachments`,
  );
  expect(attachments.status).toBe(200);
  expect(await attachments.json()).toMatchObject({
    attachments: [
      {
        bindingId: attachment.binding.bindingId,
        blobId: attachment.blobId,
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
    ],
  });
  const read = await postSync(buildDocumentPullSyncRequest(created));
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
