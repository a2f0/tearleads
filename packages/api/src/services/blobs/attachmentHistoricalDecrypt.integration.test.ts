import { expect, test } from "bun:test";
import {
  compareCanonicalStrings,
  readKeyingCanonicalJson,
} from "@tearleads/crypto";
import {
  bootstrapOrganizationUsers,
  expectDownloadedBlobSha256,
  withRouteApiClients,
} from "../../../test/helpers/blobs/integrationFixtures";
import {
  buildBindFromProjection,
  stageRouteBlob,
} from "../../../test/helpers/blobs/pureApiBlobOps";
import {
  createPureApiChild,
  fetchContainerProjection,
  sharePureApiContainer,
} from "../../../test/helpers/containers/pureApiContainerOps";
import { contentKeyEnvelopeFixture } from "../../../test/helpers/contentKeyEnvelope";
import {
  createPureApiDocument,
  fetchDocumentProjection,
  linkPureApiDocument,
} from "../../../test/helpers/documents/pureApiDocumentOps";

test("document projection preserves uncited bind-time ancestor head in documentContainerManifestHistory after relink", async () => {
  const {
    members: [firstReader, secondReader],
    organizationId,
    owner,
    root,
  } = await bootstrapOrganizationUsers(2);
  if (!firstReader || !secondReader) {
    throw new Error("Expected two organization readers");
  }

  await withRouteApiClients([owner], async ([apiClient]) => {
    if (!apiClient) throw new Error("Expected owner API client");

    // These rows outlive the test in a database every other file in the
    // process shares, so their ids are new on every run. They keep the lowest
    // prefix and their relative order, as the fixed ids they replace had.
    const [childSuffix, otherSuffix] = [
      crypto.randomUUID().slice(-12),
      crypto.randomUUID().slice(-12),
    ].sort(compareCanonicalStrings);
    const childId = await createPureApiChild(owner, root.kekState.containerId, {
      containerId: `00000000-0000-4000-8000-${childSuffix}`,
    });
    const otherId = await createPureApiChild(owner, root.kekState.containerId, {
      containerId: `00000000-0000-4000-8000-${otherSuffix}`,
    });
    const document = await createPureApiDocument({
      containerId: childId,
      owner,
    });

    // Advance root manifest before binding attachment (bind-time ancestor head).
    const bindAncestor = await sharePureApiContainer({
      accessLevel: "read",
      containerId: root.kekState.containerId,
      recipient: firstReader,
      signer: owner,
    });
    const bindAncestorManifestHash = bindAncestor.manifestHead.manifestHash;

    // Stage and bind attachment citing the bind-time ancestor head.
    const staged = await stageRouteBlob({
      apiClient,
      organizationId,
    });
    const bindProjection = await fetchDocumentProjection(
      owner,
      document.documentId,
    );
    const { request: bindRequest } = await buildBindFromProjection({
      blobId: staged.blobId,
      owner,
      projection: bindProjection,
      slotId: "preview",
      stagedBlob: staged,
    });
    const bound = await apiClient.bindBlobAttachment(
      staged.blobId,
      bindRequest,
    );
    if (!bound) throw new Error("Expected bound attachment");
    await expectDownloadedBlobSha256(apiClient, staged.blobId, staged.sha256);

    // Advance root manifest again after bind, then link document to `other`
    // carrying blobRewraps so neither document manifest cites `bindAncestor`.
    await sharePureApiContainer({
      accessLevel: "read",
      containerId: root.kekState.containerId,
      recipient: secondReader,
      signer: owner,
    });
    const otherProj = await fetchContainerProjection(owner, otherId);
    const originalTarget = bindRequest.contentKeyBundle.targets[0];
    if (!originalTarget) throw new Error("Expected original attachment target");

    await linkPureApiDocument({
      blobRewraps: [
        {
          blobId: staged.blobId,
          contentKeyEpoch: 1,
          targets: [
            {
              ...originalTarget,
              wrappingMetadata: readKeyingCanonicalJson(
                originalTarget.wrappingMetadata,
                "attachment wrap",
              ),
            },
            {
              ...originalTarget,
              containerId: otherId,
              containerKeyEpoch: otherProj.kekState.containerKeyEpoch,
              containerKeyEpochId: otherProj.kekState.containerKeyEpochId,
              containerManifestHash: otherProj.bundle.manifestHash,
              ...contentKeyEnvelopeFixture("Blob", `rewrap:${staged.blobId}`),
            },
          ],
        },
      ],
      documentId: document.documentId,
      owner,
      targetContainerId: otherId,
    });

    apiClient.clearWriterProjectionCaches();
    const projection = await apiClient.getDocumentWriterProjection(
      document.documentId,
    );
    if (!projection) throw new Error("Expected served document projection");
    expect(projection.documentManifest.manifestHash).not.toBe(
      bound.documentManifestHash,
    );
    // Neither document event cites the bind-time head. The served predecessor
    // walk must still include it in documentContainerManifestHistory.
    for (const bundle of [
      projection.documentManifest,
      ...projection.documentManifestHistory,
    ]) {
      expect(
        Reflect.get(bundle.event.event, "dependencyManifestHashes"),
      ).not.toContain(bindAncestorManifestHash);
    }
    expect(
      projection.documentContainerManifestHistory.map(
        (head) => head.manifestHash,
      ),
    ).toContain(bindAncestorManifestHash);
  });
}, 30_000);
