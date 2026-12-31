import { expect, test } from "bun:test";
import {
  createContainerWriterProjectionResponse,
  createDocumentWriterProjectionResponse,
  jsonRoundTrip,
} from "../operation/openapi/openApiTestFixtures";
import type { PrincipalStatePayloadResponse } from "./principalSnapshot";
import type { ProjectionPolicyEvidenceResponse } from "./projectionPolicyEvidence";
import {
  decodeContainerWriterProjectionBatch,
  decodeDocumentWriterProjectionBatch,
  encodeContainerWriterProjectionBatch,
  encodeDocumentWriterProjectionBatch,
} from "./writerProjectionBatchWire";
import {
  QueryContainerWriterProjectionsWireResponseSchema,
  QueryDocumentWriterProjectionsWireResponseSchema,
} from "./writerProjectionQuery";

const CURRENT = "c".repeat(64);
const OLDER = "d".repeat(64);
const UNKNOWN = "e".repeat(64);

function payload(stateHash: string): PrincipalStatePayloadResponse {
  return { ciphertext: `directory-${stateHash.slice(0, 4)}` };
}

function evidence(): ProjectionPolicyEvidenceResponse {
  const entry = (stateHash: string, version: number) => ({
    reference: {
      keyEpoch: 1,
      keyFingerprint: "fingerprint",
      principalId: "organization-1",
      principalType: "organization" as const,
      stateHash,
      version,
    },
    payload: payload(stateHash),
  });
  return {
    organization: null,
    organizationPayloads: [entry(CURRENT, 2), entry(OLDER, 1)],
    groups: [],
  };
}

test("a cited directory payload travels as null and refills from the cited bytes", () => {
  const projection = {
    ...createContainerWriterProjectionResponse(),
    policyEvidence: evidence(),
  };
  const { policyEvidence, ...path } = projection;
  const wire = QueryContainerWriterProjectionsWireResponseSchema.parse(
    jsonRoundTrip(
      encodeContainerWriterProjectionBatch({
        heldDirectories: new Set([CURRENT, UNKNOWN]),
        policyEvidenceByOrganization: {
          [path.organizationId]: policyEvidence,
        },
        results: [{ containerId: path.containerId, projection: path }],
      }),
    ),
  );
  // Only the cited state is omitted; an unknown hash changes nothing.
  expect(
    wire.policyEvidenceByOrganization[
      path.organizationId
    ]?.organizationPayloads.map(({ payload }) => payload),
  ).toEqual([null, payload(OLDER)]);
  const held = new Map([[CURRENT, payload(CURRENT)]]);
  const decoded = decodeContainerWriterProjectionBatch(
    wire,
    new Map(),
    new Map(),
    held,
  );
  const first = decoded?.[0];
  if (!first || "failure" in first) throw new Error("expected decoded item");
  expect(first.projection).toEqual(projection);
  // Each refill is its own copy of the cited bytes.
  expect(
    first.projection.policyEvidence.organizationPayloads[0]?.payload,
  ).not.toBe(held.get(CURRENT));
  // Without the cited bytes the response is unusable and the caller refetches
  // in full. Bytes held under the wrong state are caught by the reader, which
  // checks every payload against its state's signed payloadCiphertextHash.
  expect(decodeContainerWriterProjectionBatch(wire)).toBeNull();
  // Nothing cited: every payload travels.
  expect(
    QueryContainerWriterProjectionsWireResponseSchema.parse(
      jsonRoundTrip(
        encodeContainerWriterProjectionBatch({
          policyEvidenceByOrganization: {
            [path.organizationId]: policyEvidence,
          },
          results: [{ containerId: path.containerId, projection: path }],
        }),
      ),
    ).policyEvidenceByOrganization[path.organizationId],
  ).toEqual(projection.policyEvidence);
});

test("document projections omit and refill cited directory payloads", () => {
  const projection = {
    ...createDocumentWriterProjectionResponse(),
    policyEvidence: evidence(),
  };
  const { policyEvidence, ...compact } = projection;
  const organizationId =
    compact.authorizingContainerPaths[0]?.organizationId ?? "organization-1";
  const wire = QueryDocumentWriterProjectionsWireResponseSchema.parse(
    jsonRoundTrip(
      encodeDocumentWriterProjectionBatch({
        heldDirectories: new Set([OLDER]),
        policyEvidenceByOrganization: { [organizationId]: policyEvidence },
        results: [
          {
            documentId: compact.documentId,
            organizationId,
            projection: compact,
          },
        ],
      }),
    ),
  );
  expect(
    wire.policyEvidenceByOrganization[organizationId]?.organizationPayloads.map(
      ({ payload }) => payload,
    ),
  ).toEqual([payload(CURRENT), null]);
  const decoded = decodeDocumentWriterProjectionBatch(
    wire,
    new Map(),
    new Map(),
    new Map([[OLDER, payload(OLDER)]]),
  );
  const first = decoded?.[0];
  if (!first || "failure" in first) throw new Error("expected decoded item");
  expect(first.projection).toEqual(projection);
  expect(decodeDocumentWriterProjectionBatch(wire)).toBeNull();
});
