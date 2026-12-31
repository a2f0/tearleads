import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { signWriteHeader, type WriteHeader } from "@tearleads/crypto";
import { stageAndBindDocumentBlob } from "../../../test/helpers/documents/blobRewrapFixtures";
import { rootDocumentWithChild } from "../../../test/helpers/documents/documentLinkMutation";
import { postDocumentRoute } from "../../../test/helpers/documents/routeFixtures";
import { createSignedDocumentSyncRequest } from "../../../test/helpers/documentUpdateRequests";
import { registeredRootDocument } from "../../../test/helpers/keyingWriterProjectionKit";
import {
  decodeServedDocumentProjection,
  queryDocumentWriterProjectionRequest,
} from "../../../test/helpers/servedWriterProjection";
import { listDocumentContentWriteDependencyHashes } from "../../access/read/contentWriteDependencies";

test("the API requires exact signed write paths and retains their dependency bundles", async () => {
  const {
    child,
    createdDocument: created,
    owner,
    root,
  } = await rootDocumentWithChild();
  const { request } = await createSignedDocumentSyncRequest({
    created,
    owner,
    root,
  });
  const update = request.outgoingUpdates[0];
  if (!update) throw new Error("Expected outgoing update");
  const paths = [
    [
      {
        containerId: root.kekState.containerId,
        manifestHash: root.bundle.manifestHash,
      },
    ],
    [
      {
        containerId: root.kekState.containerId,
        manifestHash: root.bundle.manifestHash,
      },
      {
        containerId: child.containerId,
        manifestHash: child.accessManifest.manifestHash,
      },
    ],
  ];
  // An unsigned extra path fails exact citation coverage first.
  const extraPathRequest = { ...request, authorizingContainerPathRefs: paths };
  expect(
    (await postDocumentRoute(owner.token, created.id, "sync", extraPathRequest))
      .status,
  ).toBe(409);
  const { signature: _signature, ...unsigned } =
    update.writeHeader as unknown as WriteHeader;
  const hashes = [
    root.bundle.manifestHash,
    child.accessManifest.manifestHash,
  ].sort();
  const signed = await signWriteHeader(
    { ...unsigned, dependencyManifestHashes: hashes },
    owner.signing.signingPrivateKey,
  );
  // Signing an unlinked child does not bring it into this document scope.
  const unrelated = await postDocumentRoute(owner.token, created.id, "sync", {
    ...extraPathRequest,
    outgoingUpdates: [{ ...update, writeHeader: { ...signed } }],
  });
  expect(unrelated.status).toBe(400);
  expect(await unrelated.text()).toContain("outside the signed target scope");
  expect(
    (await postDocumentRoute(owner.token, created.id, "sync", request)).status,
  ).toBe(200);
  expect(
    await listDocumentContentWriteDependencyHashes(created.id, db),
  ).toEqual([root.bundle.manifestHash]);

  // The refused child citation must never enter the retained proof bundle.
  const projectionResponse = await queryDocumentWriterProjectionRequest(
    created.id,
    owner.token,
  );
  expect(projectionResponse.status).toBe(200);
  const material = decodeServedDocumentProjection(
    await projectionResponse.json(),
  );
  expect(
    material.documentManifestContainerPaths
      .flat()
      .map((bundle) => bundle.manifestHash),
  ).not.toContain(child.accessManifest.manifestHash);
});

test("a document retains the signed path dependencies of its attachment content", async () => {
  const { created: document, owner, root } = await registeredRootDocument();
  expect(
    await listDocumentContentWriteDependencyHashes(document.id, db),
  ).toEqual([]);
  await stageAndBindDocumentBlob({ document, owner, root });
  const documentWrite = await createSignedDocumentSyncRequest({
    created: document,
    owner,
    root,
  });
  expect(
    (
      await postDocumentRoute(
        owner.token,
        document.id,
        "sync",
        documentWrite.request,
      )
    ).status,
  ).toBe(200);
  // Document and blob headers cite the same root: the SQL union returns it once.
  expect(
    await listDocumentContentWriteDependencyHashes(document.id, db),
  ).toEqual([root.bundle.manifestHash]);
});
