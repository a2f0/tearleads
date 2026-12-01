import { expect, test } from "bun:test";
import {
  QueryContainerWriterProjectionsRequestSchema,
  QueryDocumentWriterProjectionsRequestSchema,
} from "../request";
import {
  encodeContainerWriterProjectionBatch,
  QueryContainerWriterProjectionsWireResponseSchema,
} from "./index";

const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);

function validBatchFixture() {
  return encodeContainerWriterProjectionBatch({
    policyEvidenceByOrganization: {
      "org-1": {
        groups: [],
        organization: null,
        organizationPayloads: [],
      },
    },
    results: [
      {
        containerId: "container-1",
        projection: {
          containerId: "container-1",
          containerKeks: [
            {
              accessManifestHash: HASH_B,
              containerId: "container-1",
              containerKeyEpoch: 1,
              containerKeyEpochId: "kek-1",
              containerManifestHistory: [],
              keyEpoch: {
                containerId: "container-1",
                containerKeyEpochId: "kek-1",
              },
              keyEpochHash: HASH_A,
              keyTargetHash: HASH_A,
              keyring: null,
              parentContainerKeyEpochId: null,
              recipientTargets: [{ recipientKind: "user" }],
              wraps: [{ containerKeyEpochId: "kek-1" }],
            },
          ],
          organizationId: "org-1",
          path: [
            {
              event: {
                body: { eventType: "container.create" },
                event: { eventType: "container.create" },
                eventHash: HASH_A,
              },
              manifest: { objectId: "container-1", objectKind: "container" },
              manifestHash: HASH_B,
              state: { containerId: "container-1" },
            },
          ],
        },
      },
    ],
  });
}

test("QueryContainerWriterProjectionsWireResponseSchema rejects mismatched containerId, duplicate containerIds, and simultaneous metadataDocument + failure", () => {
  const valid = validBatchFixture();
  expect(
    QueryContainerWriterProjectionsWireResponseSchema.safeParse(valid).success,
  ).toBe(true);

  const firstItem = valid.results[0];
  if (!firstItem || !("projection" in firstItem)) {
    throw new Error("expected valid projection item");
  }

  const mismatched = {
    ...valid,
    results: [
      {
        ...firstItem,
        projection: { ...firstItem.projection, containerId: "other-container" },
      },
    ],
  };
  expect(
    QueryContainerWriterProjectionsWireResponseSchema.safeParse(mismatched)
      .success,
  ).toBe(false);

  const duplicate = {
    ...valid,
    results: [firstItem, firstItem],
  };
  expect(
    QueryContainerWriterProjectionsWireResponseSchema.safeParse(duplicate)
      .success,
  ).toBe(false);

  const bothMetaAndFailure = {
    ...valid,
    results: [
      {
        ...firstItem,
        metadataDocument: {
          contentKeyBundle: {
            contentKeyCommitment: HASH_A,
            contentKeyEpoch: 1,
            documentId: "doc-1",
            linkSetManifestHash: HASH_B,
            targetHash: HASH_A,
            targets: [
              {
                containerId: "container-1",
                containerKeyEpoch: 1,
                containerKeyEpochId: "kek-1",
                containerManifestHash: HASH_B,
                wrappedKey: "wk",
                wrappingMetadata: { alg: "test" },
              },
            ],
          },
          documentContainerManifestHistory: [],
          documentId: "doc-1",
          documentKekTargets: {
            documentId: "doc-1",
            documentKeyTargetHash: HASH_A,
            linkSetManifestHash: HASH_B,
            linkedContainerKeyEpochIds: ["kek-1"],
            linkedContainerManifestHashes: [HASH_B],
            targets: [
              {
                containerId: "container-1",
                containerKeyEpoch: 1,
                containerKeyEpochId: "kek-1",
                containerManifestHash: HASH_B,
              },
            ],
          },
          documentManifest: HASH_B,
          documentManifestContainerPaths: [],
          documentManifestHistory: [],
        },
        metadataDocumentFailure: {
          code: "document_not_found",
          error: "Document not found",
          status: 404,
        },
      },
    ],
  };
  expect(
    QueryContainerWriterProjectionsWireResponseSchema.safeParse(
      bothMetaAndFailure,
    ).success,
  ).toBe(false);

  // Request schemas enforce <= 32 unique IDs and <= 512 / <= 64 citation bounds.
  expect(
    QueryContainerWriterProjectionsRequestSchema.safeParse({
      containerIds: ["c-1", "c-1"],
    }).success,
  ).toBe(false);
  expect(
    QueryContainerWriterProjectionsRequestSchema.safeParse({
      containerIds: Array.from({ length: 33 }, (_, i) => `c-${i}`),
    }).success,
  ).toBe(false);
  expect(
    QueryDocumentWriterProjectionsRequestSchema.safeParse({
      documentIds: ["d-1", "d-1"],
    }).success,
  ).toBe(false);
  expect(
    QueryContainerWriterProjectionsRequestSchema.safeParse({
      containerIds: ["c-1"],
      knownCitations: {
        manifests: Array.from({ length: 513 }, () => HASH_A),
      },
    }).success,
  ).toBe(false);
  expect(
    QueryContainerWriterProjectionsRequestSchema.safeParse({
      containerIds: ["c-1"],
      knownCitations: {
        directories: Array.from({ length: 65 }, () => HASH_A),
      },
    }).success,
  ).toBe(false);
});
