import { z } from "zod";
import { isPlainObject } from "../isPlainObject";
import {
  registerJsonSchemaRuntimeRefinements,
  registerJsonSchemaView,
} from "../jsonSchema";
import { MAX_WRITER_PROJECTION_BATCH_ITEMS } from "../request/writerProjectionQuery";
import {
  arraySchema,
  boundedNonEmptyArraySchema,
  boundedPositiveIntegerSchema,
  loosePlainObject,
  nonEmptyArraySchema,
  plainObjectSchema,
  plainRecordSchema,
  requiredUnknownSchema,
  whenWellFormed,
} from "../schema";
import { MAX_CONTAINER_KEY_EPOCH } from "../util/containerKekKeyringWire";
import {
  containerWriterProjectionQueryResponseUniqueIdsRefinement,
  documentWriterProjectionQueryResponseUniqueIdsRefinement,
  writerProjectionManifestBundlesRefinement,
} from "../writerProjectionRefinements";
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

export const ContainerWriterProjectionBatchFailureSchema = z.strictObject({
  code: z
    .literal([
      CONTAINER_NOT_FOUND_ERROR_CODE,
      CONTAINER_PROJECTION_STATE_INVALID_ERROR_CODE,
    ])
    .optional(),
  error: z.string().min(1),
  status: z.literal([403, 404, 409]),
});

export type ContainerWriterProjectionBatchFailure = z.infer<
  typeof ContainerWriterProjectionBatchFailureSchema
>;

export const DocumentWriterProjectionBatchFailureSchema = z.strictObject({
  code: z
    .union([
      DocumentProjectionErrorCodeSchema,
      z.literal(DOCUMENT_NOT_FOUND_ERROR_CODE),
    ])
    .optional(),
  error: z.string().min(1),
  status: z.literal([403, 404, 409]),
});

export type DocumentWriterProjectionBatchFailure = z.infer<
  typeof DocumentWriterProjectionBatchFailureSchema
>;

export const ContainerMetadataDocumentProjectionWireSchema = loosePlainObject({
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
});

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

const QueryContainerWriterProjectionsWireResponseViewSchema = z.strictObject({
  bundles: ManifestBundlesSchema,
  omittedBundles: OmittedManifestBundlesSchema,
  policyEvidenceByOrganization: plainRecordSchema(
    ProjectionPolicyEvidenceWireResponseSchema,
  ),
  results: boundedNonEmptyArraySchema(
    ContainerWriterProjectionBatchResultWireSchema,
    MAX_WRITER_PROJECTION_BATCH_ITEMS,
  ),
  transparencyProof: TransparencyProofEnvelopeSchema.optional(),
});

function inspectContainerBatchItem(
  item: Record<string, unknown>,
  containerId: unknown,
  references: unknown[],
  context: z.RefinementCtx,
): void {
  const projection = Reflect.get(item, "projection");
  if (isPlainObject(projection)) {
    if (Reflect.get(projection, "containerId") !== containerId) {
      context.addIssue({
        code: "custom",
        message: "projection.containerId must match result containerId",
        path: ["results"],
      });
    }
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
    context.addIssue({
      code: "custom",
      message:
        "result cannot carry both metadataDocument and metadataDocumentFailure",
      path: ["results"],
    });
  }
  references.push(...documentBodyReferences(metadataDoc));
}

function refineContainerBatchResults(
  response: {
    readonly bundles: unknown;
    readonly omittedBundles: unknown;
    readonly results: unknown;
  },
  context: z.RefinementCtx,
): void {
  const seen = new Set<string>();
  const references: unknown[] = [];
  for (const item of listed(response.results)) {
    if (!isPlainObject(item)) continue;
    const containerId = Reflect.get(item, "containerId");
    if (typeof containerId === "string") {
      if (seen.has(containerId)) {
        context.addIssue({
          code: "custom",
          message: "results must not repeat a containerId",
          path: ["results"],
        });
        break;
      }
      seen.add(containerId);
    }
    inspectContainerBatchItem(item, containerId, references, context);
  }
  refineManifestBundleReferences(response, references, context);
}

export const QueryContainerWriterProjectionsWireResponseSchema =
  registerJsonSchemaRuntimeRefinements(
    registerJsonSchemaView(
      QueryContainerWriterProjectionsWireResponseViewSchema.superRefine(
        refineContainerBatchResults,
        whenWellFormed,
      ),
      QueryContainerWriterProjectionsWireResponseViewSchema,
    ),
    [
      containerWriterProjectionQueryResponseUniqueIdsRefinement,
      writerProjectionManifestBundlesRefinement,
    ],
  );

export type QueryContainerWriterProjectionsWireResponse = z.infer<
  typeof QueryContainerWriterProjectionsWireResponseSchema
>;

export function isQueryContainerWriterProjectionsWireResponse(
  value: unknown,
): value is QueryContainerWriterProjectionsWireResponse {
  return QueryContainerWriterProjectionsWireResponseSchema.safeParse(value)
    .success;
}

const QueryDocumentWriterProjectionsWireResponseViewSchema = z.strictObject({
  bundles: ManifestBundlesSchema,
  omittedBundles: OmittedManifestBundlesSchema,
  policyEvidenceByOrganization: plainRecordSchema(
    ProjectionPolicyEvidenceWireResponseSchema,
  ),
  results: boundedNonEmptyArraySchema(
    DocumentWriterProjectionBatchResultWireSchema,
    MAX_WRITER_PROJECTION_BATCH_ITEMS,
  ),
  transparencyProof: TransparencyProofEnvelopeSchema.optional(),
});

function refineDocumentBatchResults(
  response: {
    readonly bundles: unknown;
    readonly omittedBundles: unknown;
    readonly results: unknown;
  },
  context: z.RefinementCtx,
): void {
  const items = listed(response.results);
  const seen = new Set<string>();
  const references: unknown[] = [];
  for (const item of items) {
    if (!isPlainObject(item)) continue;
    const documentId = Reflect.get(item, "documentId");
    if (typeof documentId === "string") {
      if (seen.has(documentId)) {
        context.addIssue({
          code: "custom",
          message: "results must not repeat a documentId",
          path: ["results"],
        });
        break;
      }
      seen.add(documentId);
    }
    const projection = Reflect.get(item, "projection");
    if (isPlainObject(projection)) {
      if (Reflect.get(projection, "documentId") !== documentId) {
        context.addIssue({
          code: "custom",
          message: "projection.documentId must match result documentId",
          path: ["results"],
        });
      }
      references.push(...documentBodyReferences(projection));
    }
  }
  refineManifestBundleReferences(response, references, context);
}

export const QueryDocumentWriterProjectionsWireResponseSchema =
  registerJsonSchemaRuntimeRefinements(
    registerJsonSchemaView(
      QueryDocumentWriterProjectionsWireResponseViewSchema.superRefine(
        refineDocumentBatchResults,
        whenWellFormed,
      ),
      QueryDocumentWriterProjectionsWireResponseViewSchema,
    ),
    [
      documentWriterProjectionQueryResponseUniqueIdsRefinement,
      writerProjectionManifestBundlesRefinement,
    ],
  );

export type QueryDocumentWriterProjectionsWireResponse = z.infer<
  typeof QueryDocumentWriterProjectionsWireResponseSchema
>;

export function isQueryDocumentWriterProjectionsWireResponse(
  value: unknown,
): value is QueryDocumentWriterProjectionsWireResponse {
  return QueryDocumentWriterProjectionsWireResponseSchema.safeParse(value)
    .success;
}
