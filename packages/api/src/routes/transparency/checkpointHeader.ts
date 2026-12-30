import {
  KNOWN_TRANSPARENCY_CHECKPOINTS_HEADER_KEY,
  type KnownTransparencyCheckpoints,
  parseKnownTransparencyCheckpointsHeader,
} from "@tearleads/validators/request";
import type { Context } from "hono";
import { TransparencyProofServiceError } from "../../services/transparency/proofAttachment";
import { respondToStatusError } from "../errorResponse";

export function readKnownTransparencyCheckpoints(headers: {
  readonly [KNOWN_TRANSPARENCY_CHECKPOINTS_HEADER_KEY]?: string | undefined;
}): KnownTransparencyCheckpoints | undefined {
  const raw = headers[KNOWN_TRANSPARENCY_CHECKPOINTS_HEADER_KEY];
  if (raw === undefined) {
    return undefined;
  }
  return parseKnownTransparencyCheckpointsHeader(raw) ?? undefined;
}

export function respondToTransparencyProofError(
  c: Context,
  error: unknown,
): Response | null {
  if (error instanceof TransparencyProofServiceError) {
    return respondToStatusError(c, error, TransparencyProofServiceError);
  }
  return null;
}
