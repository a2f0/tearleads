import { expect, test } from "bun:test";
import {
  createAccessManifestBundle,
  createContainerWriterProjectionResponse,
  createDocumentWriterProjectionResponse,
  jsonRoundTrip,
} from "../../operation/openapi/openApiTestFixtures";
import {
  MAX_CONTAINER_KEY_EPOCH,
  toServedAccessManifestBundle,
} from "../../util";
import {
  type DocumentWriterProjectionResponse,
  PublicContainerManifestPathResponseSchema,
} from "../documents/documentMutation";
import {
  decodeDocumentWriterProjectionBatch,
  encodeDocumentWriterProjectionBatch,
} from "../writerProjectionBatchWire";
import { PublicContainerManifestPathWireResponseSchema } from "../writerProjectionQuery";

function bundle(manifestHash: string) {
  return { ...createAccessManifestBundle(), manifestHash };
}

test("linkedContainerPublicPaths deduplicates bundles, tracks omissions, and rejects dangling citations", () => {
  const path = createContainerWriterProjectionResponse();
  const [kek] = path.containerKeks;
  if (!kek) throw new Error("fixture KEK missing");
  const basePath = {
    ...path,
    path: [bundle("root"), bundle("leaf")],
    containerKeks: [
      { ...kek, containerManifestHistory: [bundle("root-genesis")] },
      {
        ...kek,
        containerManifestHistory: [bundle("root"), bundle("leaf-genesis")],
      },
    ],
  };
  const projection: DocumentWriterProjectionResponse = {
    ...createDocumentWriterProjectionResponse(),
    authorizingContainerPaths: [basePath],
    documentContainerManifestHistory: [bundle("leaf-genesis")],
    documentManifest: bundle("document"),
    documentManifestContainerPaths: [[bundle("root"), bundle("leaf")]],
    documentManifestHistory: [bundle("document-genesis")],
    linkedContainerPublicPaths: [
      {
        containerId: "sibling-container",
        containerKeyEpoch: 2,
        path: [bundle("root"), bundle("sibling-leaf")],
      },
    ],
  };
  const { policyEvidence, ...compact } = projection;
  const wire = encodeDocumentWriterProjectionBatch({
    known: new Set(["sibling-leaf"]),
    policyEvidenceByOrganization: { [basePath.organizationId]: policyEvidence },
    results: [
      {
        documentId: compact.documentId,
        organizationId: basePath.organizationId,
        projection: compact,
      },
    ],
  });
  expect(wire.omittedBundles).toEqual(["sibling-leaf"]);
  expect(Object.keys(wire.bundles).sort()).toEqual([
    "document",
    "document-genesis",
    "leaf",
    "leaf-genesis",
    "root",
    "root-genesis",
  ]);
  const held = new Map([
    ["sibling-leaf", toServedAccessManifestBundle(bundle("sibling-leaf"))],
  ]);
  const decoded = decodeDocumentWriterProjectionBatch(
    jsonRoundTrip(wire),
    held,
  );
  const decodedFirst = decoded?.[0];
  if (!decodedFirst || "failure" in decodedFirst) {
    throw new Error("Expected decoded document projection");
  }
  expect(decodedFirst.projection).toEqual(projection);
  // Missing held bundle for cited public path fails decode.
  expect(decodeDocumentWriterProjectionBatch(jsonRoundTrip(wire))).toBeNull();
  // Dangling manifest reference inside linkedContainerPublicPaths fails decode.
  const wireFirst = wire.results[0];
  if (!wireFirst || "failure" in wireFirst) throw new Error("expected item");
  expect(
    decodeDocumentWriterProjectionBatch(
      jsonRoundTrip({
        ...wire,
        results: [
          {
            ...wireFirst,
            projection: {
              ...wireFirst.projection,
              linkedContainerPublicPaths: [
                {
                  containerId: "sibling-container",
                  containerKeyEpoch: 2,
                  path: ["root", "missing-sibling"],
                },
              ],
            },
          },
        ],
      }),
      held,
    ),
  ).toBeNull();
});

test("PublicContainerManifestPath schemas bound containerKeyEpoch to MAX_CONTAINER_KEY_EPOCH", () => {
  const wireBase = {
    containerId: "sibling-container",
    path: ["root", "sibling-leaf"],
  };
  const responseBase = {
    containerId: "sibling-container",
    path: [bundle("root"), bundle("sibling-leaf")],
  };

  for (const validEpoch of [1, MAX_CONTAINER_KEY_EPOCH]) {
    expect(
      PublicContainerManifestPathWireResponseSchema.safeParse({
        ...wireBase,
        containerKeyEpoch: validEpoch,
      }).success,
    ).toBe(true);
    expect(
      PublicContainerManifestPathResponseSchema.safeParse({
        ...responseBase,
        containerKeyEpoch: validEpoch,
      }).success,
    ).toBe(true);
  }

  for (const invalidEpoch of [0, -1, 1.5, MAX_CONTAINER_KEY_EPOCH + 1]) {
    expect(
      PublicContainerManifestPathWireResponseSchema.safeParse({
        ...wireBase,
        containerKeyEpoch: invalidEpoch,
      }).success,
    ).toBe(false);
    expect(
      PublicContainerManifestPathResponseSchema.safeParse({
        ...responseBase,
        containerKeyEpoch: invalidEpoch,
      }).success,
    ).toBe(false);
  }
});
