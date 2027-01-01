import { z } from "zod";
import { isPlainObject } from "../isPlainObject";
import {
  registerJsonSchemaFragment,
  registerJsonSchemaRuntimeRefinements,
} from "../jsonSchema";
import { isValidTransparencyLogId } from "../response/transparency";
import {
  loosePlainObject,
  safeNonNegativeIntegerSchema,
  whenWellFormed,
} from "../schema";
import { transparencyKnownCheckpointsHeaderRefinement } from "../transparencyRefinements";

export const KNOWN_TRANSPARENCY_CHECKPOINTS_HEADER_NAME =
  "X-Tearleads-Known-Checkpoints";
export const KNOWN_TRANSPARENCY_CHECKPOINTS_HEADER_KEY =
  "x-tearleads-known-checkpoints";
export const MAX_TRANSPARENCY_ENVELOPE_LOGS = 64;
const MAX_KNOWN_TRANSPARENCY_CHECKPOINTS_HEADER_LENGTH = 32_768;

const KnownTransparencyCheckpointViewSchema = loosePlainObject({
  seenTreeSize: safeNonNegativeIntegerSchema,
  witnessedTreeSize: safeNonNegativeIntegerSchema,
});

const KnownTransparencyCheckpointSchema =
  KnownTransparencyCheckpointViewSchema.superRefine((value, context) => {
    if (value.witnessedTreeSize > value.seenTreeSize) {
      context.addIssue({
        code: "custom",
        message: "witnessedTreeSize must not exceed seenTreeSize",
        path: ["witnessedTreeSize"],
      });
    }
  }, whenWellFormed);

export type KnownTransparencyCheckpoint = z.infer<
  typeof KnownTransparencyCheckpointSchema
>;

export type KnownTransparencyCheckpoints = Readonly<
  Record<string, KnownTransparencyCheckpoint>
>;

/**
 * Parses and validates the `X-Tearleads-Known-Checkpoints` JSON header mapping
 * at most 64 transparency `logId`s to `{ seenTreeSize, witnessedTreeSize }`.
 */
export function parseKnownTransparencyCheckpointsHeader(
  rawHeader: string,
): KnownTransparencyCheckpoints | null {
  if (
    rawHeader.length === 0 ||
    rawHeader.length > MAX_KNOWN_TRANSPARENCY_CHECKPOINTS_HEADER_LENGTH
  ) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawHeader);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) {
    return null;
  }
  const entries = Object.entries(parsed);
  if (entries.length > MAX_TRANSPARENCY_ENVELOPE_LOGS) {
    return null;
  }
  const result: Record<string, KnownTransparencyCheckpoint> = {};
  for (const [logId, value] of entries) {
    if (!isValidTransparencyLogId(logId)) {
      return null;
    }
    const checked = KnownTransparencyCheckpointSchema.safeParse(value);
    if (!checked.success) {
      return null;
    }
    result[logId] = checked.data;
  }
  return result;
}

const knownCheckpointsHeaderValueSchema = registerJsonSchemaRuntimeRefinements(
  registerJsonSchemaFragment(
    z
      .string()
      .refine(
        (value) => parseKnownTransparencyCheckpointsHeader(value) !== null,
        `Invalid ${KNOWN_TRANSPARENCY_CHECKPOINTS_HEADER_NAME} header`,
      ),
    {
      maxLength: MAX_KNOWN_TRANSPARENCY_CHECKPOINTS_HEADER_LENGTH,
      minLength: 2,
      type: "string",
    },
  ),
  [transparencyKnownCheckpointsHeaderRefinement],
);

export const OptionalKnownTransparencyCheckpointsHeadersSchema = z.looseObject({
  [KNOWN_TRANSPARENCY_CHECKPOINTS_HEADER_KEY]:
    knownCheckpointsHeaderValueSchema.optional(),
});
