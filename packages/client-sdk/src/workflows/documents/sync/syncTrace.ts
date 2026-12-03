/**
 * Production-safe trace lines for the document sync workflow.
 *
 * Every line is assembled here from a CLOSED vocabulary — strict document
 * UUIDs, integers, and enumerated reason/action/code values that appear as
 * literal alternatives in the pattern below. No decrypted content, names,
 * key material, or free-form error text can enter a line, and because the
 * System Monitor validates LINES (it cannot know their emitter), the pattern
 * itself rejects any token outside that vocabulary rather than trusting
 * emitter-side sanitization. The format tests assert emitter output and
 * pattern stay in lockstep, including that leaks fail closed.
 */

import {
  DOCUMENT_BASELINE_STAGE_ERROR_CODES,
  DOCUMENT_NOT_FOUND_ERROR_CODE,
  DOCUMENT_PROJECTION_ERROR_CODES,
  DOCUMENT_SYNC_ERROR_CODES,
} from "@tearleads/validators/response";

export type DocumentSyncTraceEmitter = (line: string) => void;

/**
 * Enumerated, clipboard-safe reasons an ancestor repair abandons a pass. The
 * emitter maps to these rather than passing the error's prose through, so the
 * line stays inside the closed vocabulary the System Monitor validates.
 */
export const ANCESTOR_REPAIR_ABANDON_REASONS = [
  "blocked",
  "depth-budget",
  "inaccessible",
  "peer-rotation",
  "refused",
  "unrefreshable",
] as const;

export type AncestorRepairAbandonReason =
  (typeof ANCESTOR_REPAIR_ABANDON_REASONS)[number];

/** Fixed thrown messages mapped to enumerated, clipboard-safe reasons. */
const HEAL_BLOCKED_REASONS: ReadonlyArray<readonly [string, string]> = [
  [
    "Document content-key bundle is stale and no rotation snapshot is available",
    "snapshot-unavailable",
  ],
  [
    "Document stale-bundle recovery requires a full-history rotation snapshot",
    "snapshot-not-full-history",
  ],
  ["Document stale-bundle recovery snapshot is empty", "snapshot-empty"],
  ["Document content-key re-wrap KEK is unavailable", "rewrap-kek-unavailable"],
  [
    "Document stale bundle manifest is missing from the projection history",
    "stale-manifest-missing",
  ],
  ["Document content key could not be unwrapped", "content-key-unwrap-failed"],
];

/**
 * Only the protocol's own coded values are copied; any other server-provided
 * string — even one that happens to look like a code — is collapsed to
 * "other" so a hostile or buggy server can never smuggle text into a report.
 */
const SAFE_FAILURE_CODES: ReadonlySet<string> = new Set([
  ...Object.values(DOCUMENT_SYNC_ERROR_CODES),
  ...Object.values(DOCUMENT_PROJECTION_ERROR_CODES),
  ...Object.values(DOCUMENT_BASELINE_STAGE_ERROR_CODES),
  DOCUMENT_NOT_FOUND_ERROR_CODE,
]);

/**
 * Where the upload of a staged rotation baseline stands: the states of
 * `stagedBaselineMachine.ts`, enumerated here so the pattern admits no
 * other word.
 */
const BASELINE_STAGE_STATUSES = [
  "abandoned",
  "appendingTail",
  "committing",
  "confirming",
  "done",
  "failed",
  "opening",
  "planning",
  "resigningHeaders",
  "resuming",
  "staging",
] as const;

export type BaselineStageTraceStatus = (typeof BASELINE_STAGE_STATUSES)[number];

type DocumentSyncTraceAction =
  | "pull-before-heal"
  | "rebase-peer"
  | "recover-update-ids"
  | "retry"
  | "stop";

const TRACE_ACTIONS: ReadonlyArray<DocumentSyncTraceAction> = [
  "pull-before-heal",
  "rebase-peer",
  "recover-update-ids",
  "retry",
  "stop",
];

// Every vocabulary below is enumerated into the pattern as literals; the only
// open-ended slots are a strict UUID and decimal counts.
const UUID_FRAGMENT =
  "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const REASON_FRAGMENT = HEAL_BLOCKED_REASONS.map(([, reason]) => reason).join(
  "|",
);
const ABANDON_REASON_FRAGMENT = ANCESTOR_REPAIR_ABANDON_REASONS.join("|");
const ACTION_FRAGMENT = TRACE_ACTIONS.join("|");
const CODE_FRAGMENT = [...SAFE_FAILURE_CODES, "none", "other"].join("|");

/**
 * Unanchored alternatives for composition into a larger allowlist (the
 * System Monitor wraps this in its own prefix/suffix anchors). Use
 * DOCUMENT_SYNC_TRACE_PATTERN to validate a complete line.
 */
export const DOCUMENT_SYNC_TRACE_FRAGMENT = [
  `document sync blocked document=${UUID_FRAGMENT}`,
  `document sync stale bundle document=${UUID_FRAGMENT} epoch=\\d+ pending=\\d+`,
  `document sync heal planned document=${UUID_FRAGMENT} fromEpoch=\\d+ toEpoch=\\d+ updates=\\d+ segments=\\d+`,
  `document sync stale read document=${UUID_FRAGMENT} epoch=\\d+`,
  `document sync heal blocked document=${UUID_FRAGMENT} reason=(?:${REASON_FRAGMENT})`,
  `document sync submit failed document=${UUID_FRAGMENT} status=(?:\\d+|none) code=(?:${CODE_FRAGMENT}) action=(?:${ACTION_FRAGMENT})`,
  `document sync projection failed document=${UUID_FRAGMENT} status=(?:\\d+|none) code=(?:${CODE_FRAGMENT})`,
  `document sync ancestor repair abandoned document=${UUID_FRAGMENT} reason=(?:${ABANDON_REASON_FRAGMENT})`,
  `document sync healed document=${UUID_FRAGMENT} epoch=\\d+ accepted=\\d+`,
  `document sync baseline stage document=${UUID_FRAGMENT} status=(?:${BASELINE_STAGE_STATUSES.join("|")}) segments=\\d+`,
]
  .map((alternative) => `(?:${alternative})`)
  .join("|");

/** Anchored validator: a string is a trace line in full, or not at all. */
export const DOCUMENT_SYNC_TRACE_PATTERN = new RegExp(
  `^(?:${DOCUMENT_SYNC_TRACE_FRAGMENT})$`,
  "u",
);

/**
 * Classifies a plan-build failure into an enumerated reason, or null when the
 * message is not one of the fixed protocol strings — unknown errors fail
 * closed and emit nothing rather than leaking free text.
 */
function classifyHealBlockedReason(error: unknown): string | null {
  const message = error instanceof Error ? error.message : "";
  for (const [prefix, reason] of HEAL_BLOCKED_REASONS) {
    if (message.startsWith(prefix)) {
      return reason;
    }
  }
  return null;
}

function safeCode(code: string | undefined): string {
  if (code === undefined) {
    return "none";
  }
  return SAFE_FAILURE_CODES.has(code) ? code : "other";
}

function safeStatus(status: number | null): string {
  return status !== null && Number.isInteger(status) && status >= 0
    ? String(status)
    : "none";
}

export function traceStaleBundle(
  emit: DocumentSyncTraceEmitter | undefined,
  input: { documentId: string; epoch: number; pending: number },
): void {
  emit?.(
    `document sync stale bundle document=${input.documentId} epoch=${input.epoch} pending=${input.pending}`,
  );
}

export function traceHealPlanned(
  emit: DocumentSyncTraceEmitter | undefined,
  input: {
    documentId: string;
    fromEpoch: number;
    /** How many segments the heal's rotation baseline has. */
    segments: number;
    toEpoch: number;
    updates: number;
  },
): void {
  emit?.(
    `document sync heal planned document=${input.documentId} fromEpoch=${input.fromEpoch} toEpoch=${input.toEpoch} updates=${input.updates} segments=${input.segments}`,
  );
}

export function traceStaleRead(
  emit: DocumentSyncTraceEmitter | undefined,
  input: { documentId: string; epoch: number },
): void {
  emit?.(
    `document sync stale read document=${input.documentId} epoch=${input.epoch}`,
  );
}

export function traceHealBlocked(
  emit: DocumentSyncTraceEmitter | undefined,
  input: { documentId: string; error: unknown },
): void {
  const reason = classifyHealBlockedReason(input.error);
  if (reason !== null) {
    emit?.(
      `document sync heal blocked document=${input.documentId} reason=${reason}`,
    );
  }
}

export function traceSubmitFailed(
  emit: DocumentSyncTraceEmitter | undefined,
  input: {
    action: DocumentSyncTraceAction;
    code: string | undefined;
    documentId: string;
    status: number | null;
  },
): void {
  emit?.(
    `document sync submit failed document=${input.documentId} status=${safeStatus(input.status)} code=${safeCode(input.code)} action=${input.action}`,
  );
}

export function traceAncestorRepairAbandoned(
  emit: DocumentSyncTraceEmitter | undefined,
  input: { documentId: string; reason: AncestorRepairAbandonReason },
): void {
  emit?.(
    `document sync ancestor repair abandoned document=${input.documentId} reason=${input.reason}`,
  );
}

export function traceProjectionFailed(
  emit: DocumentSyncTraceEmitter | undefined,
  input: {
    code?: string | undefined;
    documentId: string;
    status: number | null;
  },
): void {
  emit?.(
    `document sync projection failed document=${input.documentId} status=${safeStatus(input.status)} code=${safeCode(input.code)}`,
  );
}

export function traceHealed(
  emit: DocumentSyncTraceEmitter | undefined,
  input: { accepted: number; documentId: string; epoch: number },
): void {
  emit?.(
    `document sync healed document=${input.documentId} epoch=${input.epoch} accepted=${input.accepted}`,
  );
}

/**
 * Progress of a rotation baseline too large for one request: the state its
 * upload entered and how many segments its stage holds. A long upload
 * emits one line per state and one every sixteen staged segments.
 */
export function traceBaselineStage(
  emit: DocumentSyncTraceEmitter | undefined,
  input: {
    documentId: string;
    segments: number;
    status: BaselineStageTraceStatus;
  },
): void {
  emit?.(
    `document sync baseline stage document=${input.documentId} status=${input.status} segments=${input.segments}`,
  );
}
