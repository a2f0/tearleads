/**
 * Production-safe trace lines for the blob attachment bind workflow.
 *
 * Every line is assembled here from a CLOSED vocabulary — strict document and
 * blob UUIDs, integers, booleans, and enumerated code/action values that appear
 * as literal alternatives in the pattern below. No decrypted content,
 * filenames, key material, or free-form error text can enter a line, and
 * because the System Monitor validates LINES (it cannot know their emitter),
 * the pattern itself rejects any token outside that vocabulary rather than
 * trusting emitter-side sanitization.
 */

import { BLOB_MUTATION_ERROR_CODES } from "@tearleads/validators/response";

export type BlobBindTraceEmitter = (line: string) => void;

export const BLOB_BIND_TRACE_ACTIONS = [
  "retry",
  "retry-projection",
  "retry-without-sync",
  "stop",
] as const;

export type BlobBindTraceAction = (typeof BLOB_BIND_TRACE_ACTIONS)[number];

/**
 * Only the protocol's own coded blob-mutation values are copied; any other
 * server-provided string — even one that looks like a code — collapses to
 * "other" so a hostile or buggy server can never smuggle text into a report.
 */
const SAFE_FAILURE_CODES: ReadonlySet<string> = new Set(
  Object.values(BLOB_MUTATION_ERROR_CODES),
);

const UUID_FRAGMENT =
  "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const CODE_FRAGMENT = [...SAFE_FAILURE_CODES, "none", "other"].join("|");
const ACTION_FRAGMENT = BLOB_BIND_TRACE_ACTIONS.join("|");

/**
 * Unanchored alternative for composition into a larger allowlist (the System
 * Monitor wraps this in its own prefix/suffix anchors). Use
 * `BLOB_BIND_TRACE_PATTERN` to validate a complete line.
 */
export const BLOB_BIND_TRACE_FRAGMENT =
  `blob bind failed document=${UUID_FRAGMENT} blob=${UUID_FRAGMENT} ` +
  `status=(?:\\d+|none) code=(?:${CODE_FRAGMENT}) ` +
  `carried=(?:true|false) action=(?:${ACTION_FRAGMENT})`;

/** Anchored validator: a string is a blob-bind trace line in full, or not at all. */
export const BLOB_BIND_TRACE_PATTERN = new RegExp(
  `^(?:${BLOB_BIND_TRACE_FRAGMENT})$`,
  "u",
);

function safeCode(code: string | undefined): string {
  if (code === undefined) return "none";
  return SAFE_FAILURE_CODES.has(code) ? code : "other";
}

function safeStatus(status: number | null): string {
  return status !== null && Number.isInteger(status) && status >= 0
    ? String(status)
    : "none";
}

export function traceBlobBindFailed(
  emit: BlobBindTraceEmitter | undefined,
  input: {
    readonly action: BlobBindTraceAction;
    readonly blobId: string;
    readonly carried: boolean;
    readonly code: string | undefined;
    readonly documentId: string;
    readonly status: number | null;
  },
): void {
  emit?.(
    `blob bind failed document=${input.documentId} blob=${input.blobId} status=${safeStatus(input.status)} code=${safeCode(input.code)} carried=${input.carried} action=${input.action}`,
  );
}
