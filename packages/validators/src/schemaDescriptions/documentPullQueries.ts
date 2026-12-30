import { describeSchema } from "../jsonSchemaAnnotations";
import {
  DocumentPullQueryItemSchema,
  QueryDocumentPullsRequestSchema,
} from "../request";
import {
  DocumentPullBatchFailureSchema,
  DocumentPullBatchResultItemSchema,
  QueryDocumentPullsResponseSchema,
} from "../response";

describeSchema(
  DocumentPullQueryItemSchema,
  "One read-only paginated document pull inside a batched document-pull query.",
  {
    contentKeyEpoch: "Expected document content-key epoch.",
    documentId: "Document id to pull.",
    expectedLinkSetManifestHash: "Expected document link-set manifest hash.",
    expectedTargetHash: "Expected document KEK target hash.",
    includeCommittedFrontier:
      "When true, includes `pullPage.committedVersionVector` aggregated from committed update spans.",
    localVersionVector:
      "Encoded client Loro version vector, or null for a full pull.",
    maxPageUpdates: "Maximum updates to return in this pull page.",
    minLsn: "Minimum PostgreSQL commit LSN the replica must have reached.",
    processedThroughUpdateId:
      "Optional processed update cursor recorded under localVersionVector.",
    pullCursor: "Optional continuation cursor from the preceding pull page.",
    supportsPullPagination: "Confirms the caller supports paginated pulls.",
  },
);

describeSchema(
  QueryDocumentPullsRequestSchema,
  "Batch request for up to 32 pure read-only paginated document pulls.",
  {
    items: "Unique document pull requests evaluated in one shared snapshot.",
  },
);

describeSchema(
  DocumentPullBatchFailureSchema,
  "Per-document validation, billing, authorization, existence, or sync-state failure inside a batched document-pull response.",
);

describeSchema(
  DocumentPullBatchResultItemSchema,
  "Per-document pull page, deferral to a singular pull when the shared batch page budget is full or a per-item replica LSN lags, or typed failure.",
);

describeSchema(
  QueryDocumentPullsResponseSchema,
  "Batched read-only document pull responses in request order.",
  {
    results: "Per-document pull response or failure in request order.",
    transparencyProof:
      "Optional Gate 3 transparency proof envelope covering up to 1,024 prioritized historical content-key bundle leaves served across the batch when an active transparency log is configured.",
  },
);
