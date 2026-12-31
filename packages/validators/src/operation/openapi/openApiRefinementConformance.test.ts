import { expect, test } from "bun:test";
import Ajv2020 from "ajv/dist/2020";
import {
  documentSyncRequestPullRefinements,
  documentSyncResponseCommitLsnModeRefinement,
  documentSyncResponseCommitLsnSentinelRefinement,
  documentSyncResponseHistoricalBundlesRefinement,
  documentSyncResponsePullPageCountRefinement,
  documentSyncResponsePullPageRefinement,
} from "../../documentSyncRefinements";
import {
  DocumentSyncRequestSchema,
  KNOWN_TRANSPARENCY_CHECKPOINTS_HEADER_KEY,
  OptionalKnownTransparencyCheckpointsHeadersSchema,
} from "../../request";
import { DocumentSyncResponseSchema } from "../../response";
import {
  transparencyKnownCheckpointsHeaderRefinement,
  transparencyProofEnvelopeUniqueLogsRefinement,
} from "../../transparencyRefinements";
import { documentSyncOperation } from "../documentSync";
import { openApiDocument } from "./openApi";
import {
  createContentKeyBundleResponse,
  createSyncRequest,
  createSyncResponse,
  jsonRoundTrip,
  SYNC_PATH,
} from "./openApiTestFixtures";

type RuntimeRefinementId = NonNullable<
  typeof documentSyncOperation.runtimeRefinements
>[number]["id"];

interface RefinementWitness {
  readonly createInput: () => unknown;
  readonly expectedMessage: string;
  readonly kind: "header" | "request" | "response";
}

function firstOutgoingUpdate() {
  const update = createSyncRequest().outgoingUpdates[0];
  if (update === undefined) {
    throw new Error("Document sync request fixture needs an outgoing update");
  }
  return update;
}

const witnesses = {
  "request.inline-rekey-commit-marker": {
    createInput: () => ({
      ...createSyncRequest(),
      inlineRekeyCommitId: undefined,
    }),
    expectedMessage: "inline rekey commit id must accompany container rekeys",
    kind: "request",
  },
  "request.authorizing-paths-for-writes": {
    createInput: () => {
      const request = createSyncRequest();
      Reflect.deleteProperty(request, "authorizingContainerPathRefs");
      return request;
    },
    expectedMessage:
      "authorizing container paths are required for outgoing updates",
    kind: "request",
  },
  "request.container-rekeys-require-write": {
    createInput: () => ({ ...createSyncRequest(), outgoingUpdates: [] }),
    expectedMessage: "container rekeys require an outgoing update",
    kind: "request",
  },
  "request.unique-outgoing-update-ids": {
    createInput: () => ({
      ...createSyncRequest(),
      outgoingUpdates: [firstOutgoingUpdate(), firstOutgoingUpdate()],
    }),
    expectedMessage: "outgoing update ids must be unique",
    kind: "request",
  },
  [documentSyncRequestPullRefinements[0].id]: {
    createInput: () => ({
      ...createSyncRequest(),
      containerRekeys: undefined,
      contentKeyBundle: undefined,
      outgoingUpdates: [],
      pullCursor: "cursor",
    }),
    expectedMessage: "continued pulls must be read-only",
    kind: "request",
  },
  [documentSyncRequestPullRefinements[1].id]: {
    createInput: () => ({
      ...createSyncRequest(),
      localVersionVector: null,
      processedThroughUpdateId: "550e8400-e29b-41d4-a716-446655440000",
    }),
    expectedMessage:
      "a processed cursor needs the version vector it was recorded with",
    kind: "request",
  },
  [documentSyncResponseCommitLsnModeRefinement.id]: {
    createInput: () => ({
      ...createSyncResponse(),
      commitLsn: "0/1",
      commitLsnMode: "untracked",
    }),
    expectedMessage: "untracked commit LSN must use the 0/0 sentinel",
    kind: "response",
  },
  [documentSyncResponseCommitLsnSentinelRefinement.id]: {
    createInput: () => ({
      ...createSyncResponse(),
      commitLsn: "0/0",
      commitLsnMode: "tracked",
    }),
    expectedMessage: "0/0 commit LSN must be declared untracked",
    kind: "response",
  },
  [documentSyncResponsePullPageRefinement.id]: {
    createInput: () => ({
      ...createSyncResponse(),
      pullPage: {
        hasMore: true,
        nextCursor: null,
        throughUpdateCount: 0,
        throughUpdateId: null,
      },
    }),
    expectedMessage: "pull page continuation does not match hasMore",
    kind: "response",
  },
  [documentSyncResponsePullPageCountRefinement.id]: {
    createInput: () => ({
      ...createSyncResponse(),
      pullPage: {
        hasMore: false,
        nextCursor: null,
        throughUpdateCount: 1,
        throughUpdateId: null,
      },
    }),
    expectedMessage: "pull page update count does not match its upper bound",
    kind: "response",
  },
  [documentSyncResponseHistoricalBundlesRefinement.id]: {
    createInput: () => {
      const bundle = createContentKeyBundleResponse();
      return { ...createSyncResponse(), contentKeyBundles: [bundle, bundle] };
    },
    expectedMessage: "content-key bundles must be distinct epochs",
    kind: "response",
  },
  [transparencyKnownCheckpointsHeaderRefinement.id]: {
    createInput: () => "not-json",
    expectedMessage: "Invalid X-Tearleads-Known-Checkpoints header",
    kind: "header",
  },
  [transparencyProofEnvelopeUniqueLogsRefinement.id]: {
    createInput: () => {
      const logId = "transparency.tearleads.com/v1/prod";
      const checkpoint = {
        c2spNoteSignature: null,
        issuedAt: "2026-12-29T00:00:00.000Z",
        logId,
        logKeyFingerprint: "a".repeat(64),
        logRoot: "b".repeat(64),
        mapRoot: null,
        signature: "sig",
        treeSize: 1,
        version: 1,
        witnessCosignatures: [],
      };
      const bundle = {
        clientConsistencyProof: [],
        clientWitnessConsistencyProof: [],
        currentCheckpoint: checkpoint,
        inclusions: [],
        logId,
        witnessConsistencyProof: [],
        witnessedCheckpoint: checkpoint,
      };
      return {
        ...createSyncResponse(),
        transparencyProof: { logs: [bundle, bundle] },
      };
    },
    expectedMessage: "transparencyProof.logs must not duplicate logId",
    kind: "response",
  },
} satisfies Record<RuntimeRefinementId, RefinementWitness>;

const syncPost = openApiDocument.paths[SYNC_PATH]?.post;
const headerParam = syncPost?.parameters?.find(
  (parameter) =>
    Reflect.get(parameter, "in") === "header" &&
    Reflect.get(parameter, "name") ===
      KNOWN_TRANSPARENCY_CHECKPOINTS_HEADER_KEY,
);
const headerParamSchema =
  headerParam === undefined ? undefined : Reflect.get(headerParam, "schema");
const requestSchema =
  syncPost?.requestBody?.content["application/json"]?.schema;
const responseSchema =
  syncPost?.responses["200"]?.content?.["application/json"]?.schema;

if (
  headerParamSchema === undefined ||
  requestSchema === undefined ||
  responseSchema === undefined
) {
  throw new Error("Document sync OpenAPI schemas are missing");
}

const ajv = new Ajv2020({ allErrors: true, strict: true });
const validateHeaderParam = ajv.compile(headerParamSchema);
const validateRequest = ajv.compile(requestSchema);
const validateResponse = ajv.compile(responseSchema);

test("every declared runtime refinement has an executable witness", () => {
  const declaredIds = (documentSyncOperation.runtimeRefinements ?? [])
    .map((refinement) => refinement.id)
    .sort();
  expect(Object.keys(witnesses).sort()).toEqual(declaredIds);
});

for (const refinement of documentSyncOperation.runtimeRefinements ?? []) {
  test(`${refinement.id} remains an explicit projection gap`, () => {
    const witness = witnesses[refinement.id];
    const input = jsonRoundTrip(witness.createInput());
    if (witness.kind === "header") {
      expect(validateHeaderParam(input)).toBe(true);
      const runtimeResult =
        OptionalKnownTransparencyCheckpointsHeadersSchema.safeParse({
          [KNOWN_TRANSPARENCY_CHECKPOINTS_HEADER_KEY]: input,
        });
      expect(runtimeResult.success).toBe(false);
      if (!runtimeResult.success) {
        expect(
          runtimeResult.error.issues.map((issue) => issue.message),
        ).toContain(witness.expectedMessage);
      }
      return;
    }
    const validate =
      witness.kind === "request" ? validateRequest : validateResponse;
    const runtimeSchema =
      witness.kind === "request"
        ? DocumentSyncRequestSchema
        : DocumentSyncResponseSchema;
    const runtimeResult = runtimeSchema.safeParse(input);

    expect(validate(input)).toBe(true);
    expect(runtimeResult.success).toBe(false);
    if (!runtimeResult.success) {
      expect(
        runtimeResult.error.issues.map((issue) => issue.message),
      ).toContain(witness.expectedMessage);
    }
  });
}
