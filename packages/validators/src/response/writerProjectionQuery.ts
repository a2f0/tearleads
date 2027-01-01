import { z } from "zod";
import { isPlainObject } from "../isPlainObject";
import { refinedSchema } from "../jsonSchema";
import { MAX_WRITER_PROJECTION_BATCH_ITEMS } from "../request/writerProjectionQuery";
import {
  arraySchema,
  boundedNonEmptyArraySchema,
  boundedPositiveIntegerSchema,
  loosePlainObject,
  nonEmptyArraySchema,
  plainObjectSchema,
  plainRecordSchema,
  reportIssue,
  requiredUnknownSchema,
  schemaGuard,
  whenWellFormed,
} from "../schema";
import { MAX_CONTAINER_KEY_EPOCH } from "../util/containerKekKeyringWire";
import {
  containerWriterProjectionQueryResponseUniqueIdsRefinement,
  documentWriterProjectionQueryResponseUniqueIdsRefinement,
  writerProjectionManifestBundlesRefinement,
} from "../writerProjectionRefinements";
import { batchFailureSchema } from "./batchFailure";
import {
  CONTAINER_PROJECTION_STATE_INVALID_ERROR_CODE,
  ContainerKeyingPathWireResponseSchema,
} from "./containers/container";
import { CONTAINER_NOT_FOUND_ERROR_CODE } from "./containers/containerNotFoundError";
import {
  DOCUMENT_NOT_FOUND_ERROR_CODE,
  DocumentProjectionErrorCodeSchema,
} from "./documentSyncError";
import {
  DocumentContentKeyBundleResponseSchema,
  DocumentKekTargetsResponseSchema,
} from "./documents/documentMutation";
import {
  containerKeyingPathReferences,
  ManifestBundlesSchema,
  ManifestHashReferenceSchema,
  OmittedManifestBundlesSchema,
  refineManifestBundleReferences,
} from "./manifestBundleReferences";
import { ProjectionPolicyEvidenceWireResponseSchema } from "./projectionPolicyEvidence";
import { TransparencyProofEnvelopeSchema } from "./transparencyProofEnvelope";

function listed(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export const ContainerWriterProjectionBatchFailureSchema = batchFailureSchema(
  z.literal([
    CONTAINER_NOT_FOUND_ERROR_CODE,
    CONTAINER_PROJECTION_STATE_INVALID_ERROR_CODE,
  ]),
);

export type ContainerWriterProjectionBatchFailure = z.infer<
  typeof ContainerWriterProjectionBatchFailureSchema
>;

export const DocumentWriterProjectionBatchFailureSchema = batchFailureSchema(
  z.union([
    DocumentProjectionErrorCodeSchema,
    z.literal(DOCUMENT_NOT_FOUND_ERROR_CODE),
  ]),
);

export type DocumentWriterProjectionBatchFailure = z.infer<
  typeof DocumentWriterProjectionBatchFailureSchema
>;

/** A document's fields, with every manifest cited by hash. */
const documentWireShape = {
  contentKeyBundle: DocumentContentKeyBundleResponseSchema,
  contentKeyBundleStale: z.literal(true).optional(),
  documentContainerManifestHistory: arraySchema(ManifestHashReferenceSchema),
  documentId: z.string(),
  documentKekTargets: DocumentKekTargetsResponseSchema,
  documentManifest: ManifestHashReferenceSchema,
  documentManifestContainerPaths: arraySchema(
    arraySchema(ManifestHashReferenceSchema),
  ),
  documentManifestHistory: arraySchema(ManifestHashReferenceSchema),
};

export const ContainerMetadataDocumentProjectionWireSchema =
  loosePlainObject(documentWireShape);

export type ContainerMetadataDocumentProjectionWire = z.infer<
  typeof ContainerMetadataDocumentProjectionWireSchema
>;

export const ContainerDeletionProofWireSchema = loosePlainObject({
  body: requiredUnknownSchema,
  containerManifestHistory: arraySchema(ManifestHashReferenceSchema),
  event: plainObjectSchema,
  organizationId: z.string(),
  path: nonEmptyArraySchema(ManifestHashReferenceSchema),
});

export type ContainerDeletionProofWire = z.infer<
  typeof ContainerDeletionProofWireSchema
>;

const ContainerWriterProjectionBatchResultWireSchema = z.union([
  z.strictObject({
    containerId: z.string(),
    metadataDocument: ContainerMetadataDocumentProjectionWireSchema.optional(),
    metadataDocumentFailure:
      DocumentWriterProjectionBatchFailureSchema.optional(),
    projection: ContainerKeyingPathWireResponseSchema,
  }),
  z.strictObject({
    containerId: z.string(),
    deletion: ContainerDeletionProofWireSchema.optional(),
    failure: ContainerWriterProjectionBatchFailureSchema,
  }),
]);

export type ContainerWriterProjectionBatchResultWire = z.infer<
  typeof ContainerWriterProjectionBatchResultWireSchema
>;

export const PublicContainerManifestPathWireResponseSchema = loosePlainObject({
  containerId: z.string(),
  containerKeyEpoch: boundedPositiveIntegerSchema(MAX_CONTAINER_KEY_EPOCH),
  path: nonEmptyArraySchema(ManifestHashReferenceSchema),
});

export type PublicContainerManifestPathWireResponse = z.infer<
  typeof PublicContainerManifestPathWireResponseSchema
>;

export const DocumentWriterProjectionBatchItemWireSchema = loosePlainObject({
  authorizingContainerPaths: nonEmptyArraySchema(
    ContainerKeyingPathWireResponseSchema,
  ),
  ...documentWireShape,
  linkedContainerPublicPaths: arraySchema(
    PublicContainerManifestPathWireResponseSchema,
  ).optional(),
  organizationId: z.string(),
});

export type DocumentWriterProjectionBatchItemWire = z.infer<
  typeof DocumentWriterProjectionBatchItemWireSchema
>;

const DocumentWriterProjectionBatchResultWireSchema = z.union([
  z.strictObject({
    documentId: z.string(),
    projection: DocumentWriterProjectionBatchItemWireSchema,
  }),
  z.strictObject({
    documentId: z.string(),
    failure: DocumentWriterProjectionBatchFailureSchema,
  }),
]);

export type DocumentWriterProjectionBatchResultWire = z.infer<
  typeof DocumentWriterProjectionBatchResultWireSchema
>;

function publicContainerManifestPathReferences(entry: unknown): unknown[] {
  return isPlainObject(entry) ? listed(Reflect.get(entry, "path")) : [];
}

function documentBodyReferences(doc: unknown): unknown[] {
  if (!isPlainObject(doc)) return [];
  return [
    Reflect.get(doc, "documentManifest"),
    ...listed(Reflect.get(doc, "documentManifestHistory")),
    ...listed(Reflect.get(doc, "documentContainerManifestHistory")),
    ...listed(Reflect.get(doc, "documentManifestContainerPaths")).flatMap(
      listed,
    ),
    ...listed(Reflect.get(doc, "authorizingContainerPaths")).flatMap(
      containerKeyingPathReferences,
    ),
    ...listed(Reflect.get(doc, "linkedContainerPublicPaths")).flatMap(
      publicContainerManifestPathReferences,
    ),
  ];
}

/** One result per requested item, beside each manifest they cite once. */
function batchResponseSchema<Result extends z.ZodType>(result: Result) {
  return z.strictObject({
    bundles: ManifestBundlesSchema,
    omittedBundles: OmittedManifestBundlesSchema,
    policyEvidenceByOrganization: plainRecordSchema(
      ProjectionPolicyEvidenceWireResponseSchema,
    ),
    results: boundedNonEmptyArraySchema(
      result,
      MAX_WRITER_PROJECTION_BATCH_ITEMS,
    ),
    transparencyProof: TransparencyProofEnvelopeSchema.optional(),
  });
}

/** Refuses a projection of another item than the result names. */
function refineProjectionId(
  projection: Record<string, unknown>,
  idField: "containerId" | "documentId",
  id: unknown,
  context: z.RefinementCtx,
): void {
  if (Reflect.get(projection, idField) !== id) {
    reportIssue(
      context,
      `projection.${idField} must match result ${idField}`,
      "results",
    );
  }
}

/**
 * Checks each result once, up to the first repeated id, then that the bundles
 * are the ones `inspect` found cited.
 */
function refineBatchResults(
  idField: "containerId" | "documentId",
  inspect: (
    item: Record<string, unknown>,
    id: unknown,
    references: unknown[],
    context: z.RefinementCtx,
  ) => void,
) {
  return (
    response: {
      readonly bundles: unknown;
      readonly omittedBundles: unknown;
      readonly results: unknown;
    },
    context: z.RefinementCtx,
  ): void => {
    const seen = new Set<string>();
    const references: unknown[] = [];
    for (const item of listed(response.results)) {
      if (!isPlainObject(item)) continue;
      const id = Reflect.get(item, idField);
      if (typeof id === "string") {
        if (seen.has(id)) {
          reportIssue(
            context,
            `results must not repeat a ${idField}`,
            "results",
          );
          break;
        }
        seen.add(id);
      }
      inspect(item, id, references, context);
    }
    refineManifestBundleReferences(response, references, context);
  };
}

const QueryContainerWriterProjectionsWireResponseViewSchema =
  batchResponseSchema(ContainerWriterProjectionBatchResultWireSchema);

function inspectContainerBatchItem(
  item: Record<string, unknown>,
  containerId: unknown,
  references: unknown[],
  context: z.RefinementCtx,
): void {
  const projection = Reflect.get(item, "projection");
  if (isPlainObject(projection)) {
    refineProjectionId(projection, "containerId", containerId, context);
    references.push(...containerKeyingPathReferences(projection));
  }
  const deletion = Reflect.get(item, "deletion");
  if (isPlainObject(deletion)) {
    references.push(
      ...listed(Reflect.get(deletion, "path")),
      ...listed(Reflect.get(deletion, "containerManifestHistory")),
    );
  }
  const metadataDoc = Reflect.get(item, "metadataDocument");
  if (
    metadataDoc !== undefined &&
    Reflect.get(item, "metadataDocumentFailure") !== undefined
  ) {
    reportIssue(
      context,
      "result cannot carry both metadataDocument and metadataDocumentFailure",
      "results",
    );
  }
  references.push(...documentBodyReferences(metadataDoc));
}

export const QueryContainerWriterProjectionsWireResponseSchema = refinedSchema(
  QueryContainerWriterProjectionsWireResponseViewSchema,
  [
    containerWriterProjectionQueryResponseUniqueIdsRefinement,
    writerProjectionManifestBundlesRefinement,
  ],
  refineBatchResults("containerId", inspectContainerBatchItem),
  whenWellFormed,
);

export type QueryContainerWriterProjectionsWireResponse = z.infer<
  typeof QueryContainerWriterProjectionsWireResponseSchema
>;

export const isQueryContainerWriterProjectionsWireResponse = schemaGuard(
  QueryContainerWriterProjectionsWireResponseSchema,
);

const QueryDocumentWriterProjectionsWireResponseViewSchema =
  batchResponseSchema(DocumentWriterProjectionBatchResultWireSchema);

export const QueryDocumentWriterProjectionsWireResponseSchema = refinedSchema(
  QueryDocumentWriterProjectionsWireResponseViewSchema,
  [
    documentWriterProjectionQueryResponseUniqueIdsRefinement,
    writerProjectionManifestBundlesRefinement,
  ],
  refineBatchResults("documentId", (item, documentId, references, context) => {
    const projection = Reflect.get(item, "projection");
    if (!isPlainObject(projection)) return;
    refineProjectionId(projection, "documentId", documentId, context);
    references.push(...documentBodyReferences(projection));
  }),
  whenWellFormed,
);

export type QueryDocumentWriterProjectionsWireResponse = z.infer<
  typeof QueryDocumentWriterProjectionsWireResponseSchema
>;

export const isQueryDocumentWriterProjectionsWireResponse = schemaGuard(
  QueryDocumentWriterProjectionsWireResponseSchema,
);
