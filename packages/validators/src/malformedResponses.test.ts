import { expect, test } from "bun:test";
import { z } from "zod";
import { brokenCopies, UNCOMPARABLE } from "./brokenCopies.testUtils";
import {
  TransparencyConsistencyProofQuerySchema,
  TransparencyInclusionProofQuerySchema,
} from "./operation";
import {
  createListContainerDocumentLanesRequest,
  createListContainerDocumentLanesResponse,
  createListContainerParentLanesRequest,
  createListContainerParentLanesResponse,
  createSyncRequest,
  createSyncResponse,
} from "./operation/openapi/openApiTestFixtures";
import {
  DocumentSyncRequestSchema,
  ListContainerDocumentLanesRequestSchema,
  ListContainerParentLanesRequestSchema,
} from "./request";
import * as responses from "./response";
import { ListContainerDocumentLanesResponseSchema } from "./response/containers/containerDocumentLanes";

const schemas = Object.entries(responses).flatMap(([name, schema]) =>
  schema instanceof z.ZodType ? [[name, schema] as const] : [],
);

const HASH = "a".repeat(64);

/** What a broken server could send in place of an answer, or of a part of it. */
const MALFORMED = [
  {},
  [],
  null,
  "",
  1,
  { entries: [null] },
  { epochs: [null] },
  { logs: [{ logId: "a" }] },
];

test.each(schemas)(
  "a malformed answer does not make %s throw",
  (_name, schema) => {
    for (const value of MALFORMED) {
      for (const answer of [value, { transparencyProof: value }]) {
        expect(() => schema.safeParse(answer)).not.toThrow();
      }
    }
  },
);

const LOG_ID = "transparency.tearleads.com/v1/prod";
const [documentLane] = createListContainerDocumentLanesRequest().lanes;
const [parentLane] = createListContainerParentLanesRequest().lanes;

test.each([
  [
    "document sync answer",
    responses.DocumentSyncResponseSchema,
    createSyncResponse(),
  ],
  [
    "inclusion proof",
    responses.TransparencyInclusionProofResponseSchema,
    { auditPath: [], leafHash: HASH, leafIndex: 0, logId: LOG_ID, treeSize: 1 },
  ],
  [
    "consistency proof",
    responses.TransparencyConsistencyProofResponseSchema,
    { firstTreeSize: 1, logId: LOG_ID, nodeHashes: [HASH], secondTreeSize: 2 },
  ],
  [
    "inclusion proof query",
    TransparencyInclusionProofQuerySchema,
    { leafIndex: 0, treeSize: 1 },
  ],
  [
    "consistency proof query",
    TransparencyConsistencyProofQuerySchema,
    { first: 1, second: 2 },
  ],
  [
    "document lanes request",
    ListContainerDocumentLanesRequestSchema,
    { lanes: [{ ...documentLane, limit: 1 }] },
  ],
  [
    "document lanes answer",
    ListContainerDocumentLanesResponseSchema,
    createListContainerDocumentLanesResponse(),
  ],
  [
    "parent lanes request",
    ListContainerParentLanesRequestSchema,
    { lanes: [{ ...parentLane, limit: 1 }] },
  ],
  [
    "parent lanes answer",
    responses.ListContainerParentLanesResponseSchema,
    createListContainerParentLanesResponse(),
  ],
] as const)(
  "a %s broken at any one place does not throw",
  (_name, schema, valid) => {
    expect(schema.safeParse(valid).success).toBe(true);
    for (const broken of brokenCopies(valid)) {
      expect(() => schema.safeParse(broken)).not.toThrow();
    }
  },
);

test("a document sync request with uncountable rekeys is refused", () => {
  const request = {
    ...createSyncRequest(),
    containerRekeys: { length: UNCOMPARABLE },
  };
  expect(DocumentSyncRequestSchema.safeParse(request).success).toBe(false);
});

test.each([
  ["container", responses.QueryContainerWriterProjectionsWireResponseSchema],
  ["document", responses.QueryDocumentWriterProjectionsWireResponseSchema],
] as const)(
  "%s projections with a malformed omitted bundle are refused",
  (_name, schema) => {
    const answer = {
      bundles: {},
      omittedBundles: [UNCOMPARABLE],
      policyEvidenceByOrganization: {},
      results: [null],
    };
    expect(schema.safeParse(answer).success).toBe(false);
  },
);

test("a billing status without its seats is refused", () => {
  const result = responses.OrganizationBillingResponseSchema.safeParse({});
  expect(result.success).toBe(false);
  expect(result.error?.issues.map(({ path }) => path.join("."))).toContain(
    "assignedUserIds",
  );
});
