import { z } from "zod";
import {
  registerJsonSchemaFragment,
  registerJsonSchemaRuntimeRefinements,
  registerJsonSchemaView,
} from "../jsonSchema";
import {
  isTransparencyConsistencyProofResponse,
  isTransparencyInclusionProofResponse,
  isTransparencyLogCheckpointResponse,
  isTransparencyMonitorEntriesResponse,
  isTransparencyTileResponse,
  isValidTransparencyLogId,
  MAX_TRANSPARENCY_ENTRIES_LIMIT,
  MAX_TRANSPARENCY_LOG_ID_LENGTH,
  MAX_TRANSPARENCY_TILE_LEVEL,
  MAX_TRANSPARENCY_TILE_WIDTH,
  TransparencyConsistencyProofResponseSchema,
  TransparencyInclusionProofResponseSchema,
  TransparencyLogCheckpointResponseSchema,
  TransparencyMonitorEntriesResponseSchema,
  TransparencyTileResponseSchema,
} from "../response/transparency";
import {
  loosePlainObject,
  sha256HexStringSchema,
  whenWellFormed,
} from "../schema";
import {
  transparencyCheckpointInvariantsRefinement,
  transparencyConsistencyProofOrderRefinement,
  transparencyConsistencyQueryOrderRefinement,
  transparencyInclusionProofBoundsRefinement,
  transparencyInclusionQuerySelectorRefinement,
  transparencyMonitorEntriesContiguousRefinement,
  transparencyTileWidthHashesRefinement,
} from "../transparencyRefinements";
import { defineJsonOperation, operationFailures } from "./definition";

const NON_NEGATIVE_CANONICAL_DIGITS = /^(?:0|[1-9]\d*)$/u;
const POSITIVE_CANONICAL_DIGITS = /^[1-9]\d*$/u;

function parseBoundedIntInput(
  value: number | string,
  min: number,
  max: number,
): number | null {
  if (typeof value === "string") {
    const pattern =
      min >= 1 ? POSITIVE_CANONICAL_DIGITS : NON_NEGATIVE_CANONICAL_DIGITS;
    if (!pattern.test(value)) {
      return null;
    }
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) && parsed >= min && parsed <= max
      ? parsed
      : null;
  }
  return Number.isSafeInteger(value) && value >= min && value <= max
    ? value
    : null;
}

function transparencyBoundedIntParamSchema(
  min: number,
  max: number,
  label: string,
) {
  return registerJsonSchemaFragment(
    z
      .union([z.number(), z.string()])
      .refine(
        (value) => parseBoundedIntInput(value, min, max) !== null,
        `Invalid ${label}`,
      ),
    {
      maximum: max,
      minimum: min,
      type: "integer",
    },
  );
}

const transparencyLogIdParamSchema = registerJsonSchemaFragment(
  z.string().refine(isValidTransparencyLogId, "Invalid transparency log id"),
  {
    maxLength: MAX_TRANSPARENCY_LOG_ID_LENGTH,
    minLength: 1,
    type: "string",
  },
);

export const TransparencyLogPathParamsSchema = z.strictObject({
  logId: transparencyLogIdParamSchema,
});

export type TransparencyLogPathParams = z.infer<
  typeof TransparencyLogPathParamsSchema
>;

export const TransparencyTilePathParamsSchema = z.strictObject({
  logId: transparencyLogIdParamSchema,
  tileIndex: transparencyBoundedIntParamSchema(
    0,
    Number.MAX_SAFE_INTEGER,
    "tile index",
  ),
  tileLevel: transparencyBoundedIntParamSchema(
    0,
    MAX_TRANSPARENCY_TILE_LEVEL,
    "tile level",
  ),
});

export type TransparencyTilePathParams = z.infer<
  typeof TransparencyTilePathParamsSchema
>;

export const TransparencyTileQuerySchema = loosePlainObject({
  width: transparencyBoundedIntParamSchema(
    1,
    MAX_TRANSPARENCY_TILE_WIDTH,
    "tile width",
  ).optional(),
});

export type TransparencyTileQuery = z.infer<typeof TransparencyTileQuerySchema>;

const TransparencyInclusionProofQueryViewSchema = loosePlainObject({
  leafHash: sha256HexStringSchema.optional(),
  leafIndex: transparencyBoundedIntParamSchema(
    0,
    Number.MAX_SAFE_INTEGER,
    "leaf index",
  ).optional(),
  treeSize: transparencyBoundedIntParamSchema(
    1,
    Number.MAX_SAFE_INTEGER,
    "tree size",
  ),
});

export const TransparencyInclusionProofQuerySchema =
  registerJsonSchemaRuntimeRefinements(
    registerJsonSchemaView(
      TransparencyInclusionProofQueryViewSchema.superRefine(
        (value, context) => {
          const hasIndex = value.leafIndex !== undefined;
          const hasHash = value.leafHash !== undefined;
          if (hasIndex === hasHash) {
            context.addIssue({
              code: "custom",
              message: "Provide exactly one of leafIndex or leafHash",
              path: ["leafIndex"],
            });
            return;
          }
          if (hasIndex && value.leafIndex !== undefined) {
            const leafIndex = Number(value.leafIndex);
            const treeSize = Number(value.treeSize);
            if (leafIndex >= treeSize) {
              context.addIssue({
                code: "custom",
                message: "leafIndex must be strictly less than treeSize",
                path: ["leafIndex"],
              });
            }
          }
        },
        whenWellFormed,
      ),
      TransparencyInclusionProofQueryViewSchema,
    ),
    [transparencyInclusionQuerySelectorRefinement],
  );

export type TransparencyInclusionProofQuery = z.infer<
  typeof TransparencyInclusionProofQuerySchema
>;

const TransparencyConsistencyProofQueryViewSchema = loosePlainObject({
  first: transparencyBoundedIntParamSchema(
    0,
    Number.MAX_SAFE_INTEGER,
    "first tree size",
  ),
  second: transparencyBoundedIntParamSchema(
    0,
    Number.MAX_SAFE_INTEGER,
    "second tree size",
  ),
});

export const TransparencyConsistencyProofQuerySchema =
  registerJsonSchemaRuntimeRefinements(
    registerJsonSchemaView(
      TransparencyConsistencyProofQueryViewSchema.superRefine(
        (value, context) => {
          if (Number(value.first) > Number(value.second)) {
            context.addIssue({
              code: "custom",
              message: "first must not exceed second",
              path: ["first"],
            });
          }
        },
        whenWellFormed,
      ),
      TransparencyConsistencyProofQueryViewSchema,
    ),
    [transparencyConsistencyQueryOrderRefinement],
  );

export type TransparencyConsistencyProofQuery = z.infer<
  typeof TransparencyConsistencyProofQuerySchema
>;

export const TransparencyMonitorEntriesQuerySchema = loosePlainObject({
  limit: transparencyBoundedIntParamSchema(
    1,
    MAX_TRANSPARENCY_ENTRIES_LIMIT,
    "entries limit",
  ).optional(),
  start: transparencyBoundedIntParamSchema(
    0,
    Number.MAX_SAFE_INTEGER,
    "entries start index",
  ).optional(),
});

export type TransparencyMonitorEntriesQuery = z.infer<
  typeof TransparencyMonitorEntriesQuerySchema
>;

export const getTransparencyCheckpointOperation = defineJsonOperation({
  auth: "none",
  ...operationFailures([400, 404, 500]),
  id: "transparency.checkpoint.get",
  summary: "Read the latest transparency log checkpoint",
  description:
    "Returns the latest log-signed and witness-cosigned checkpoints together with frontier tree sizes and genesis metadata for a published transparency log. Draft and aborted logs are refused with 404, and no session is required.",
  method: "GET",
  params: TransparencyLogPathParamsSchema,
  path: "/transparency/logs/{logId}/checkpoint",
  responses: {
    200: TransparencyLogCheckpointResponseSchema,
  },
  runtimeRefinements: [transparencyCheckpointInvariantsRefinement],
});

export const getTransparencyTileOperation = defineJsonOperation({
  auth: "none",
  ...operationFailures([400, 404, 500]),
  id: "transparency.tiles.get",
  summary: "Read an opaque RFC 6962 transparency Merkle tile",
  description:
    "Returns one opaque height-8 RFC 6962 subtree tile (levels 0 through 7, width 1 through 256) bounded by the log's signed tree size, exposing zero tenant metadata. An optional width query returns a shorter prefix of a grown tile.",
  method: "GET",
  params: TransparencyTilePathParamsSchema,
  path: "/transparency/logs/{logId}/tiles/{tileLevel}/{tileIndex}",
  query: TransparencyTileQuerySchema,
  responses: {
    200: TransparencyTileResponseSchema,
  },
  runtimeRefinements: [transparencyTileWidthHashesRefinement],
});

export const getTransparencyInclusionProofOperation = defineJsonOperation({
  auth: "none",
  ...operationFailures([400, 404, 500]),
  id: "transparency.proofs.inclusion.get",
  summary: "Read an RFC 9162 inclusion proof for a transparency leaf",
  description:
    "Builds an RFC 9162 Merkle inclusion proof for one leaf identified by either leafIndex or leafHash against a committed treeSize at or below the log's signed tree size, using stored height-8 tiles.",
  method: "GET",
  params: TransparencyLogPathParamsSchema,
  path: "/transparency/logs/{logId}/proofs/inclusion",
  query: TransparencyInclusionProofQuerySchema,
  responses: {
    200: TransparencyInclusionProofResponseSchema,
  },
  runtimeRefinements: [
    transparencyInclusionQuerySelectorRefinement,
    transparencyInclusionProofBoundsRefinement,
  ],
});

export const getTransparencyConsistencyProofOperation = defineJsonOperation({
  auth: "none",
  ...operationFailures([400, 404, 500]),
  id: "transparency.proofs.consistency.get",
  summary: "Read an RFC 9162 consistency proof between two tree sizes",
  description:
    "Builds an RFC 9162 Merkle consistency proof showing that the transparency log at first is an exact append-only prefix of the log at second, both bounded by the log's signed tree size.",
  method: "GET",
  params: TransparencyLogPathParamsSchema,
  path: "/transparency/logs/{logId}/proofs/consistency",
  query: TransparencyConsistencyProofQuerySchema,
  responses: {
    200: TransparencyConsistencyProofResponseSchema,
  },
  runtimeRefinements: [
    transparencyConsistencyQueryOrderRefinement,
    transparencyConsistencyProofOrderRefinement,
  ],
});

export const listTransparencyEntriesOperation = defineJsonOperation({
  auth: "session",
  ...operationFailures([400, 401, 404, 409, 500]),
  id: "transparency.entries.list",
  summary: "List tenant-scoped transparency log monitor entries",
  description:
    "Returns a contiguous page of transparency log entries up to the signed tree size. The authenticated caller receives canonical leaf preimages only for authorized organizations and users; every other index is redacted to its leafIndex and opaque leafHash, with twoFactorWithheldOrganizationIds naming any member organization withheld for step-up authentication and 409 returned if a member organization's signed policy fails integrity verification.",
  method: "GET",
  params: TransparencyLogPathParamsSchema,
  path: "/transparency/logs/{logId}/entries",
  query: TransparencyMonitorEntriesQuerySchema,
  responses: {
    200: TransparencyMonitorEntriesResponseSchema,
  },
  runtimeRefinements: [transparencyMonitorEntriesContiguousRefinement],
});

export const isGetTransparencyCheckpointOperationResponse =
  isTransparencyLogCheckpointResponse;
export const isGetTransparencyTileOperationResponse =
  isTransparencyTileResponse;
export const isGetTransparencyInclusionProofOperationResponse =
  isTransparencyInclusionProofResponse;
export const isGetTransparencyConsistencyProofOperationResponse =
  isTransparencyConsistencyProofResponse;
export const isListTransparencyEntriesOperationResponse =
  isTransparencyMonitorEntriesResponse;
