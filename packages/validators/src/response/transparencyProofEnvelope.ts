import type { z } from "zod";
import { refinedSchema } from "../jsonSchema";
import { MAX_TRANSPARENCY_ENVELOPE_LOGS } from "../request/transparencyKnownCheckpoints";
import {
  arraySchema,
  boundedNonEmptyStringSchema,
  loosePlainObject,
  reportIssue,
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

export const TransparencyProofEnvelopeSchema = refinedSchema(
  TransparencyProofEnvelopeViewSchema,
  [transparencyProofEnvelopeUniqueLogsRefinement],
  (value, context) => {
    const seenLogIds = new Set<string>();
    for (let index = 0; index < value.logs.length; index += 1) {
      const bundle = value.logs[index];
      if (!bundle) {
        continue;
      }
      if (seenLogIds.has(bundle.logId)) {
        reportIssue(
          context,
          "transparencyProof.logs must not duplicate logId",
          "logs",
          index,
          "logId",
        );
      } else {
        seenLogIds.add(bundle.logId);
      }
      if (bundle.currentCheckpoint.logId !== bundle.logId) {
        reportIssue(
          context,
          "currentCheckpoint.logId must match bundle logId",
          "logs",
          index,
          "currentCheckpoint",
          "logId",
        );
      }
      if (bundle.witnessedCheckpoint.logId !== bundle.logId) {
        reportIssue(
          context,
          "witnessedCheckpoint.logId must match bundle logId",
          "logs",
          index,
          "witnessedCheckpoint",
          "logId",
        );
      }
      if (
        bundle.witnessedCheckpoint.treeSize > bundle.currentCheckpoint.treeSize
      ) {
        reportIssue(
          context,
          "witnessedCheckpoint.treeSize must not exceed currentCheckpoint.treeSize",
          "logs",
          index,
          "witnessedCheckpoint",
          "treeSize",
        );
      }
    }
  },
  whenWellFormed,
);

export type TransparencyProofEnvelope = z.infer<
  typeof TransparencyProofEnvelopeSchema
>;
