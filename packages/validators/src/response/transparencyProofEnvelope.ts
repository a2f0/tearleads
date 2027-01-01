import type { z } from "zod";
import {
  registerJsonSchemaRuntimeRefinements,
  registerJsonSchemaView,
} from "../jsonSchema";
import { MAX_TRANSPARENCY_ENVELOPE_LOGS } from "../request/transparencyKnownCheckpoints";
import {
  arraySchema,
  boundedNonEmptyStringSchema,
  loosePlainObject,
  safeNonNegativeIntegerSchema,
  sha256HexStringSchema,
  whenWellFormed,
} from "../schema";
import { transparencyProofEnvelopeUniqueLogsRefinement } from "../transparencyRefinements";
import {
  MAX_TRANSPARENCY_PROOF_NODES,
  TransparencyCheckpointResponseSchema,
  transparencyLogIdSchema,
} from "./transparency";

const MAX_TRANSPARENCY_CONSISTENCY_PROOF_NODES = 65;
const MAX_TRANSPARENCY_ENVELOPE_INCLUSIONS = 1_024;

export const TransparencyInclusionProofEntrySchema = loosePlainObject({
  auditPath: arraySchema(sha256HexStringSchema, MAX_TRANSPARENCY_PROOF_NODES),
  canonicalLeafJson: boundedNonEmptyStringSchema(4_096).optional(),
  leafHash: sha256HexStringSchema,
  leafIndex: safeNonNegativeIntegerSchema,
});

export type TransparencyInclusionProofEntry = z.infer<
  typeof TransparencyInclusionProofEntrySchema
>;

export const TransparencyLogProofBundleSchema = loosePlainObject({
  clientConsistencyProof: arraySchema(
    sha256HexStringSchema,
    MAX_TRANSPARENCY_CONSISTENCY_PROOF_NODES,
  ),
  clientWitnessConsistencyProof: arraySchema(
    sha256HexStringSchema,
    MAX_TRANSPARENCY_CONSISTENCY_PROOF_NODES,
  ),
  currentCheckpoint: TransparencyCheckpointResponseSchema,
  inclusions: arraySchema(
    TransparencyInclusionProofEntrySchema,
    MAX_TRANSPARENCY_ENVELOPE_INCLUSIONS,
  ),
  logId: transparencyLogIdSchema,
  witnessConsistencyProof: arraySchema(
    sha256HexStringSchema,
    MAX_TRANSPARENCY_CONSISTENCY_PROOF_NODES,
  ),
  witnessedCheckpoint: TransparencyCheckpointResponseSchema,
});

export type TransparencyLogProofBundle = z.infer<
  typeof TransparencyLogProofBundleSchema
>;

const TransparencyProofEnvelopeViewSchema = loosePlainObject({
  logs: arraySchema(
    TransparencyLogProofBundleSchema,
    MAX_TRANSPARENCY_ENVELOPE_LOGS,
  ),
});

export const TransparencyProofEnvelopeSchema =
  registerJsonSchemaRuntimeRefinements(
    registerJsonSchemaView(
      TransparencyProofEnvelopeViewSchema.superRefine((value, context) => {
        const seenLogIds = new Set<string>();
        for (let index = 0; index < value.logs.length; index += 1) {
          const bundle = value.logs[index];
          if (!bundle) {
            continue;
          }
          if (seenLogIds.has(bundle.logId)) {
            context.addIssue({
              code: "custom",
              message: "transparencyProof.logs must not duplicate logId",
              path: ["logs", index, "logId"],
            });
          } else {
            seenLogIds.add(bundle.logId);
          }
          if (bundle.currentCheckpoint.logId !== bundle.logId) {
            context.addIssue({
              code: "custom",
              message: "currentCheckpoint.logId must match bundle logId",
              path: ["logs", index, "currentCheckpoint", "logId"],
            });
          }
          if (bundle.witnessedCheckpoint.logId !== bundle.logId) {
            context.addIssue({
              code: "custom",
              message: "witnessedCheckpoint.logId must match bundle logId",
              path: ["logs", index, "witnessedCheckpoint", "logId"],
            });
          }
          if (
            bundle.witnessedCheckpoint.treeSize >
            bundle.currentCheckpoint.treeSize
          ) {
            context.addIssue({
              code: "custom",
              message:
                "witnessedCheckpoint.treeSize must not exceed currentCheckpoint.treeSize",
              path: ["logs", index, "witnessedCheckpoint", "treeSize"],
            });
          }
        }
      }, whenWellFormed),
      TransparencyProofEnvelopeViewSchema,
    ),
    [transparencyProofEnvelopeUniqueLogsRefinement],
  );

export type TransparencyProofEnvelope = z.infer<
  typeof TransparencyProofEnvelopeSchema
>;
