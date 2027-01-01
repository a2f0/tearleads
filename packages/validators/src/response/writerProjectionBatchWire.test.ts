import { expect, test } from "bun:test";
import {
  createAccessManifestBundle,
  createContainerWriterProjectionResponse,
  createDocumentWriterProjectionResponse,
  jsonRoundTrip,
} from "../operation/openapi/openApiTestFixtures";
import { toServedAccessManifestBundle } from "../util";
import {
  decodeContainerWriterProjectionBatch,
  decodeDocumentWriterProjectionBatch,
  encodeContainerWriterProjectionBatch,
  encodeDocumentWriterProjectionBatch,
} from "./writerProjectionBatchWire";
import { heldBundlesUsedBy } from "./writerProjectionWire";

const HELD = [
  "container-path",
  "document-history",
  "link-history",
  "link-path",
];

function bundle(manifestHash: string) {
  return { ...createAccessManifestBundle(), manifestHash };
}

/** A container and its document, where each list cites its own held manifest. */
function fixtures() {
  const { policyEvidence, ...container } =
    createContainerWriterProjectionResponse();
  const path = { ...container, path: [bundle("container-path")] };
  const {
    authorizingContainerPaths: _paths,
    policyEvidence: _evidence,
    ...fixture
  } = createDocumentWriterProjectionResponse();
  const document = {
    ...fixture,
    contentKeyBundleStale: true as const,
    documentContainerManifestHistory: [bundle("link-history")],
    documentManifestContainerPaths: [[bundle("link-path")]],
    documentManifestHistory: [bundle("document-history")],
  };
  const held = new Map(
    HELD.map((hash) => [hash, toServedAccessManifestBundle(bundle(hash))]),
  );
  return { document, held, path, policyEvidence };
}

function heldHashes(projection: object | undefined): string[] {
  return heldBundlesUsedBy(projection ?? {})
    .map(({ manifestHash }) => manifestHash)
    .sort();
}

test("a container's metadata document returns whole, with what it took from the caller", () => {
  const { document, held, path, policyEvidence } = fixtures();
  const failure = { error: "Document not found", status: 404 } as const;
  const encoded = encodeContainerWriterProjectionBatch({
    known: new Set(HELD),
    policyEvidenceByOrganization: { [path.organizationId]: policyEvidence },
    results: [
      {
        containerId: path.containerId,
        metadataDocument: document,
        projection: path,
      },
      {
        containerId: "other",
        metadataDocumentFailure: failure,
        projection: { ...path, containerId: "other" },
      },
    ],
  });
  const decoded = decodeContainerWriterProjectionBatch(
    jsonRoundTrip(encoded),
    held,
  );

  const metadataDocument = {
    ...document,
    authorizingContainerPaths: [path],
    policyEvidence,
  };
  expect(decoded).toEqual([
    {
      containerId: path.containerId,
      metadataDocument,
      projection: { ...path, policyEvidence },
    },
    {
      containerId: "other",
      metadataDocumentFailure: failure,
      projection: { ...path, containerId: "other", policyEvidence },
    },
  ]);
  const [first] = decoded ?? [];
  if (!first || "failure" in first) throw new Error("expected a projection");
  expect(heldHashes(first.metadataDocument)).toEqual(HELD);
  expect(heldHashes(first.projection)).toEqual(["container-path"]);

  // Changing the document's copy of the path leaves the container's alone.
  first.metadataDocument?.authorizingContainerPaths[0]?.path.pop();
  expect(first.projection.path).toEqual(path.path);
});

test("a document returns whole, with what it took from the caller", () => {
  const { document, held, path, policyEvidence } = fixtures();
  const encoded = encodeDocumentWriterProjectionBatch({
    known: new Set(HELD),
    policyEvidenceByOrganization: { [path.organizationId]: policyEvidence },
    results: [
      {
        documentId: document.documentId,
        organizationId: path.organizationId,
        projection: { ...document, authorizingContainerPaths: [path] },
      },
    ],
  });
  const decoded = decodeDocumentWriterProjectionBatch(
    jsonRoundTrip(encoded),
    held,
  );

  expect(decoded).toEqual([
    {
      documentId: document.documentId,
      projection: {
        ...document,
        authorizingContainerPaths: [path],
        policyEvidence,
      },
    },
  ]);
  const [first] = decoded ?? [];
  if (!first || "failure" in first) throw new Error("expected a projection");
  expect(heldHashes(first.projection)).toEqual(HELD);
});
