import { z } from "zod";
import {
  registerJsonSchemaFragment,
  registerJsonSchemaRuntimeRefinements,
  registerJsonSchemaView,
} from "../jsonSchema";
import {
  arraySchema,
  boundedNonEmptyStringSchema,
  boundedNonNegativeIntegerSchema,
  boundedPositiveIntegerSchema,
  loosePlainObject,
  nonEmptyStringSchema,
  safeNonNegativeIntegerSchema,
  sha256HexStringSchema,
  uuidStringSchema,
  whenWellFormed,
} from "../schema";
import {
  transparencyCheckpointInvariantsRefinement,
  transparencyConsistencyProofOrderRefinement,
  transparencyInclusionProofBoundsRefinement,
  transparencyMonitorEntriesContiguousRefinement,
  transparencyTileWidthHashesRefinement,
} from "../transparencyRefinements";
import { SHA256_HEX_LENGTH } from "../util/protocol";

export const MAX_TRANSPARENCY_LOG_ID_LENGTH = 256;
export const MAX_TRANSPARENCY_TILE_LEVEL = 7;
export const MAX_TRANSPARENCY_TILE_WIDTH = 256;
export const MAX_TRANSPARENCY_WITNESS_COSIGNATURES = 64;
export const MAX_TRANSPARENCY_PROOF_NODES = 64;
export const MAX_TRANSPARENCY_ENTRIES_LIMIT = 256;

const LOWERCASE_HEX_PATTERN = "^[0-9a-f]+$";
const LOWERCASE_HEX_REGEX = /^[0-9a-f]+$/u;
const MAX_TILE_HASHES_HEX_LENGTH =
  MAX_TRANSPARENCY_TILE_WIDTH * SHA256_HEX_LENGTH;

export function isValidTransparencyLogId(value: string): boolean {
  if (value.length === 0 || value.length > MAX_TRANSPARENCY_LOG_ID_LENGTH) {
    return false;
  }
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x21 || code > 0x7e || code === 0x2b) {
      return false;
    }
  }
  if (
    value.startsWith("/") ||
    value.endsWith("/") ||
    value.includes("://") ||
    value.includes("//")
  ) {
    return false;
  }
  return !value
    .split("/")
    .some((segment) => segment === "." || segment === "..");
}

export const transparencyLogIdSchema = registerJsonSchemaFragment(
  z.custom<string>(
    (value) => typeof value === "string" && isValidTransparencyLogId(value),
  ),
  {
    maxLength: MAX_TRANSPARENCY_LOG_ID_LENGTH,
    minLength: 1,
    type: "string",
  },
);

const tileHashesHexSchema = registerJsonSchemaFragment(
  z.custom<string>(
    (value) =>
      typeof value === "string" &&
      value.length >= SHA256_HEX_LENGTH &&
      value.length <= MAX_TILE_HASHES_HEX_LENGTH &&
      value.length % SHA256_HEX_LENGTH === 0 &&
      LOWERCASE_HEX_REGEX.test(value),
  ),
  {
    maxLength: MAX_TILE_HASHES_HEX_LENGTH,
    minLength: SHA256_HEX_LENGTH,
    pattern: LOWERCASE_HEX_PATTERN,
    type: "string",
  },
);

export const TransparencyLogStatusSchema = z.literal([
  "active",
  "frozen",
  "retired",
]);

export type TransparencyLogStatusResponse = z.infer<
  typeof TransparencyLogStatusSchema
>;

export const TransparencyLeafKindSchema = z.literal([
  "root_identity_pop",
  "user_device_state_head",
  "principal_policy_head",
  "access_manifest_head",
  "document_content_key_bundle",
  "attachment_binding_event",
  "purge_proof",
  "document_content_head",
]);

export type TransparencyLeafKindResponse = z.infer<
  typeof TransparencyLeafKindSchema
>;

export const TransparencyWitnessCosignatureAlgorithmSchema = z.literal([
  "ed25519-cosignature-v1",
  "tearleads-ml-dsa-87",
]);

export const TransparencyWitnessCosignatureResponseSchema = loosePlainObject({
  algorithm: TransparencyWitnessCosignatureAlgorithmSchema,
  signature: nonEmptyStringSchema,
  timestampUnixSeconds: safeNonNegativeIntegerSchema,
  witnessId: nonEmptyStringSchema,
});

export type TransparencyWitnessCosignatureResponse = z.infer<
  typeof TransparencyWitnessCosignatureResponseSchema
>;

export const TransparencyCheckpointResponseSchema = loosePlainObject({
  c2spNoteSignature: nonEmptyStringSchema.nullable(),
  issuedAt: nonEmptyStringSchema,
  logId: transparencyLogIdSchema,
  logKeyFingerprint: sha256HexStringSchema,
  logRoot: sha256HexStringSchema,
  mapRoot: sha256HexStringSchema.nullable(),
  signature: nonEmptyStringSchema,
  treeSize: safeNonNegativeIntegerSchema,
  version: z.literal(1),
  witnessCosignatures: arraySchema(
    TransparencyWitnessCosignatureResponseSchema,
    MAX_TRANSPARENCY_WITNESS_COSIGNATURES,
  ),
});

export type TransparencyCheckpointResponse = z.infer<
  typeof TransparencyCheckpointResponseSchema
>;

export const TransparencySourceCheckpointResponseSchema = loosePlainObject({
  breakGlassDr: z.boolean(),
  sourceLogId: transparencyLogIdSchema,
  sourceLogRoot: sha256HexStringSchema,
  sourceTreeSize: safeNonNegativeIntegerSchema,
});

export type TransparencySourceCheckpointResponse = z.infer<
  typeof TransparencySourceCheckpointResponseSchema
>;

const TransparencyLogCheckpointResponseViewSchema = loosePlainObject({
  c2spLogVkey: nonEmptyStringSchema.nullable(),
  genesisLogRoot: sha256HexStringSchema,
  genesisTreeSize: safeNonNegativeIntegerSchema,
  logId: transparencyLogIdSchema,
  logKeyFingerprint: sha256HexStringSchema,
  sequencedTreeSize: safeNonNegativeIntegerSchema,
  signedCheckpoint: TransparencyCheckpointResponseSchema.nullable(),
  signedTreeSize: safeNonNegativeIntegerSchema,
  sourceCheckpoint: TransparencySourceCheckpointResponseSchema.nullable(),
  status: TransparencyLogStatusSchema,
  witnessedAt: nonEmptyStringSchema.nullable(),
  witnessedCheckpoint: TransparencyCheckpointResponseSchema.nullable(),
  witnessedTreeSize: safeNonNegativeIntegerSchema,
});

function validateCheckpointFrontier(
  context: z.RefinementCtx,
  field: "signedCheckpoint" | "witnessedCheckpoint",
  checkpoint: TransparencyCheckpointResponse | null,
  expectedLogId: string,
  expectedTreeSize: number,
  sizeField: "signedTreeSize" | "witnessedTreeSize",
): void {
  if (checkpoint === null) {
    if (expectedTreeSize > 0) {
      context.addIssue({
        code: "custom",
        message: `${field} is required when ${sizeField} > 0`,
        path: [field],
      });
    }
    return;
  }
  if (checkpoint.logId !== expectedLogId) {
    context.addIssue({
      code: "custom",
      message: `${field}.logId must match logId`,
      path: [field, "logId"],
    });
  }
  if (checkpoint.treeSize !== expectedTreeSize) {
    context.addIssue({
      code: "custom",
      message: `${field}.treeSize must match ${sizeField}`,
      path: [field, "treeSize"],
    });
  }
}

export const TransparencyLogCheckpointResponseSchema =
  registerJsonSchemaRuntimeRefinements(
    registerJsonSchemaView(
      TransparencyLogCheckpointResponseViewSchema.superRefine(
        (value, context) => {
          if (value.signedTreeSize > value.sequencedTreeSize) {
            context.addIssue({
              code: "custom",
              message: "signedTreeSize must not exceed sequencedTreeSize",
              path: ["signedTreeSize"],
            });
          }
          if (value.witnessedTreeSize > value.signedTreeSize) {
            context.addIssue({
              code: "custom",
              message: "witnessedTreeSize must not exceed signedTreeSize",
              path: ["witnessedTreeSize"],
            });
          }
          validateCheckpointFrontier(
            context,
            "signedCheckpoint",
            value.signedCheckpoint,
            value.logId,
            value.signedTreeSize,
            "signedTreeSize",
          );
          if (
            (value.witnessedCheckpoint === null) !==
            (value.witnessedAt === null)
          ) {
            context.addIssue({
              code: "custom",
              message:
                "witnessedCheckpoint and witnessedAt must both be present or null",
              path: ["witnessedAt"],
            });
          }
          validateCheckpointFrontier(
            context,
            "witnessedCheckpoint",
            value.witnessedCheckpoint,
            value.logId,
            value.witnessedTreeSize,
            "witnessedTreeSize",
          );
        },
        whenWellFormed,
      ),
      TransparencyLogCheckpointResponseViewSchema,
    ),
    [transparencyCheckpointInvariantsRefinement],
  );

export type TransparencyLogCheckpointResponse = z.infer<
  typeof TransparencyLogCheckpointResponseSchema
>;

export function isTransparencyLogCheckpointResponse(
  value: unknown,
): value is TransparencyLogCheckpointResponse {
  return TransparencyLogCheckpointResponseSchema.safeParse(value).success;
}

const TransparencyTileResponseViewSchema = loosePlainObject({
  hashesHex: tileHashesHexSchema,
  logId: transparencyLogIdSchema,
  tileIndex: safeNonNegativeIntegerSchema,
  tileLevel: boundedNonNegativeIntegerSchema(MAX_TRANSPARENCY_TILE_LEVEL),
  tileWidth: boundedPositiveIntegerSchema(MAX_TRANSPARENCY_TILE_WIDTH),
});

export const TransparencyTileResponseSchema =
  registerJsonSchemaRuntimeRefinements(
    registerJsonSchemaView(
      TransparencyTileResponseViewSchema.superRefine((value, context) => {
        if (value.hashesHex.length !== value.tileWidth * SHA256_HEX_LENGTH) {
          context.addIssue({
            code: "custom",
            message: "hashesHex length must equal tileWidth * 64",
            path: ["hashesHex"],
          });
        }
      }, whenWellFormed),
      TransparencyTileResponseViewSchema,
    ),
    [transparencyTileWidthHashesRefinement],
  );

export type TransparencyTileResponse = z.infer<
  typeof TransparencyTileResponseSchema
>;

export function isTransparencyTileResponse(
  value: unknown,
): value is TransparencyTileResponse {
  return TransparencyTileResponseSchema.safeParse(value).success;
}

const TransparencyInclusionProofResponseViewSchema = loosePlainObject({
  auditPath: arraySchema(sha256HexStringSchema, MAX_TRANSPARENCY_PROOF_NODES),
  leafHash: sha256HexStringSchema,
  leafIndex: safeNonNegativeIntegerSchema,
  logId: transparencyLogIdSchema,
  treeSize: safeNonNegativeIntegerSchema,
});

export const TransparencyInclusionProofResponseSchema =
  registerJsonSchemaRuntimeRefinements(
    registerJsonSchemaView(
      TransparencyInclusionProofResponseViewSchema.superRefine(
        (value, context) => {
          if (value.treeSize < 1 || value.leafIndex >= value.treeSize) {
            context.addIssue({
              code: "custom",
              message: "leafIndex must be strictly less than treeSize",
              path: ["leafIndex"],
            });
          }
        },
        whenWellFormed,
      ),
      TransparencyInclusionProofResponseViewSchema,
    ),
    [transparencyInclusionProofBoundsRefinement],
  );

export type TransparencyInclusionProofResponse = z.infer<
  typeof TransparencyInclusionProofResponseSchema
>;

export function isTransparencyInclusionProofResponse(
  value: unknown,
): value is TransparencyInclusionProofResponse {
  return TransparencyInclusionProofResponseSchema.safeParse(value).success;
}

const TransparencyConsistencyProofResponseViewSchema = loosePlainObject({
  firstTreeSize: safeNonNegativeIntegerSchema,
  logId: transparencyLogIdSchema,
  nodeHashes: arraySchema(sha256HexStringSchema, MAX_TRANSPARENCY_PROOF_NODES),
  secondTreeSize: safeNonNegativeIntegerSchema,
});

export const TransparencyConsistencyProofResponseSchema =
  registerJsonSchemaRuntimeRefinements(
    registerJsonSchemaView(
      TransparencyConsistencyProofResponseViewSchema.superRefine(
        (value, context) => {
          if (value.firstTreeSize > value.secondTreeSize) {
            context.addIssue({
              code: "custom",
              message: "firstTreeSize must not exceed secondTreeSize",
              path: ["firstTreeSize"],
            });
          }
        },
        whenWellFormed,
      ),
      TransparencyConsistencyProofResponseViewSchema,
    ),
    [transparencyConsistencyProofOrderRefinement],
  );

export type TransparencyConsistencyProofResponse = z.infer<
  typeof TransparencyConsistencyProofResponseSchema
>;

export function isTransparencyConsistencyProofResponse(
  value: unknown,
): value is TransparencyConsistencyProofResponse {
  return TransparencyConsistencyProofResponseSchema.safeParse(value).success;
}

export const TransparencyVisibleEntryResponseSchema = loosePlainObject({
  canonicalLeafJson: boundedNonEmptyStringSchema(65536),
  isTerminal: z.boolean(),
  leafHash: sha256HexStringSchema,
  leafIndex: safeNonNegativeIntegerSchema,
  leafKind: TransparencyLeafKindSchema,
  lineageHash: sha256HexStringSchema,
  objectKey: nonEmptyStringSchema,
  prevHash: sha256HexStringSchema.nullable(),
  sequencedAt: nonEmptyStringSchema,
  visible: z.literal(true),
});

export type TransparencyVisibleEntryResponse = z.infer<
  typeof TransparencyVisibleEntryResponseSchema
>;

export const TransparencyRedactedEntryResponseSchema = loosePlainObject({
  leafHash: sha256HexStringSchema,
  leafIndex: safeNonNegativeIntegerSchema,
  visible: z.literal(false),
});

export type TransparencyRedactedEntryResponse = z.infer<
  typeof TransparencyRedactedEntryResponseSchema
>;

export const TransparencyMonitorEntryResponseSchema = z.union([
  TransparencyVisibleEntryResponseSchema,
  TransparencyRedactedEntryResponseSchema,
]);

export type TransparencyMonitorEntryResponse = z.infer<
  typeof TransparencyMonitorEntryResponseSchema
>;

const TransparencyMonitorEntriesResponseViewSchema = loosePlainObject({
  entries: arraySchema(
    TransparencyMonitorEntryResponseSchema,
    MAX_TRANSPARENCY_ENTRIES_LIMIT,
  ),
  hasMore: z.boolean(),
  logId: transparencyLogIdSchema,
  nextStartIndex: safeNonNegativeIntegerSchema.nullable(),
  startIndex: safeNonNegativeIntegerSchema,
  treeSize: safeNonNegativeIntegerSchema,
  twoFactorWithheldOrganizationIds: arraySchema(
    uuidStringSchema,
    MAX_TRANSPARENCY_ENTRIES_LIMIT,
  ),
});

export const TransparencyMonitorEntriesResponseSchema =
  registerJsonSchemaRuntimeRefinements(
    registerJsonSchemaView(
      TransparencyMonitorEntriesResponseViewSchema.superRefine(
        (value, context) => {
          for (let index = 0; index < value.entries.length; index += 1) {
            const entry = value.entries[index];
            if (entry && entry.leafIndex !== value.startIndex + index) {
              context.addIssue({
                code: "custom",
                message:
                  "entries must be dense and contiguous starting at startIndex",
                path: ["entries", index, "leafIndex"],
              });
            }
          }
          if (value.hasMore) {
            if (
              value.nextStartIndex !==
              value.startIndex + value.entries.length
            ) {
              context.addIssue({
                code: "custom",
                message:
                  "nextStartIndex must equal startIndex + entries.length when hasMore is true",
                path: ["nextStartIndex"],
              });
            }
          } else if (value.nextStartIndex !== null) {
            context.addIssue({
              code: "custom",
              message: "nextStartIndex must be null when hasMore is false",
              path: ["nextStartIndex"],
            });
          }
        },
        whenWellFormed,
      ),
      TransparencyMonitorEntriesResponseViewSchema,
    ),
    [transparencyMonitorEntriesContiguousRefinement],
  );

export type TransparencyMonitorEntriesResponse = z.infer<
  typeof TransparencyMonitorEntriesResponseSchema
>;

export function isTransparencyMonitorEntriesResponse(
  value: unknown,
): value is TransparencyMonitorEntriesResponse {
  return TransparencyMonitorEntriesResponseSchema.safeParse(value).success;
}
