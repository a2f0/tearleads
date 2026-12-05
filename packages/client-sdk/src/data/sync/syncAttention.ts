/**
 * Closed user-facing attention categories and typed refusal codes shared across
 * local persistence, sync write-paths, pending-write queues, document sync
 * states, and UI surfaces.
 */
export const SYNC_ATTENTION_CATEGORIES = [
  "waiting",
  "access-lost",
  "limit-exceeded",
  "sync-problem",
  "lifecycle",
] as const;

export type SyncAttentionCategory = (typeof SYNC_ATTENTION_CATEGORIES)[number];

export const SYNC_REFUSAL_CODES = [
  // Waiting — temporary external prerequisites that auto-recover.
  "awaiting_parent_listing",
  "slot_taken",
  "parent_not_synced",
  "billing_paused",
  "two_factor_required",
  // Access lost — permission revoked, parent detached, or remotely purged with
  // unsynced local edits preserved in Recovery.
  "write_access_denied",
  "move_access_denied",
  "missing_local_container",
  "move_partially_applied",
  "remotely_purged",
  // Limit exceeded — hard structural, size, or epoch bound hit.
  "request_too_large",
  "path_too_deep",
  "carried_rekey_limit_reached",
  "destination_deleted",
  "key_epoch_limit",
  // Sync problem — conflict exhaustion, verification/keying refusal, or server error.
  "rekey_attempts_exhausted",
  "peer_ownership_terminal",
  "ancestor_repair_inaccessible",
  "revalidation_refused",
  "incoming_update_quarantined",
  "foreign_container_create",
  "attachment_upload_failed",
  "remote_not_found_uncoded",
  "server_rejected",
] as const;

export type SyncRefusalCode = (typeof SYNC_REFUSAL_CODES)[number];

const SYNC_REFUSAL_CODE_SET: ReadonlySet<string> = new Set(SYNC_REFUSAL_CODES);

const REFUSAL_CATEGORY_MAP: Record<SyncRefusalCode, SyncAttentionCategory> = {
  ancestor_repair_inaccessible: "sync-problem",
  attachment_upload_failed: "sync-problem",
  awaiting_parent_listing: "waiting",
  billing_paused: "waiting",
  carried_rekey_limit_reached: "limit-exceeded",
  destination_deleted: "limit-exceeded",
  foreign_container_create: "sync-problem",
  incoming_update_quarantined: "sync-problem",
  key_epoch_limit: "limit-exceeded",
  missing_local_container: "access-lost",
  move_access_denied: "access-lost",
  move_partially_applied: "access-lost",
  parent_not_synced: "waiting",
  path_too_deep: "limit-exceeded",
  peer_ownership_terminal: "sync-problem",
  rekey_attempts_exhausted: "sync-problem",
  remote_not_found_uncoded: "sync-problem",
  remotely_purged: "access-lost",
  request_too_large: "limit-exceeded",
  revalidation_refused: "sync-problem",
  server_rejected: "sync-problem",
  slot_taken: "waiting",
  two_factor_required: "waiting",
  write_access_denied: "access-lost",
};

/**
 * Precedence when rolling up multiple refusal codes on one object into a
 * single headline attention category: errors and access loss outrank passive
 * waits.
 */
const ATTENTION_CATEGORY_PRIORITY: Record<SyncAttentionCategory, number> = {
  "sync-problem": 0,
  "access-lost": 1,
  "limit-exceeded": 2,
  waiting: 3,
  lifecycle: 4,
};

export type LocalSyncNoticeKind = "container_move_reverted";

/**
 * Payload-free, device-local notice explaining an automatic local action that
 * left nothing in the outbound queue (for example, reverting a queued folder
 * move that exceeded a structural server bound). Never exported into `.tbu`
 * backups.
 */
export interface LocalSyncNotice {
  readonly createdAt: string;
  readonly id: string;
  readonly kind: LocalSyncNoticeKind;
  readonly message: string;
  readonly objectId: string;
  readonly organizationId: string | null;
  readonly refusalCode: SyncRefusalCode;
}

export function isSyncRefusalCode(value: unknown): value is SyncRefusalCode {
  return typeof value === "string" && SYNC_REFUSAL_CODE_SET.has(value);
}

export function parseSyncRefusalCode(value: unknown): SyncRefusalCode | null {
  return isSyncRefusalCode(value) ? value : null;
}

export function classifySyncRefusalCode(
  code: SyncRefusalCode,
): SyncAttentionCategory {
  return REFUSAL_CATEGORY_MAP[code];
}

export function compareSyncAttentionCategories(
  left: SyncAttentionCategory,
  right: SyncAttentionCategory,
): number {
  return ATTENTION_CATEGORY_PRIORITY[left] - ATTENTION_CATEGORY_PRIORITY[right];
}

export function pickPrimarySyncRefusalCode(
  codes: ReadonlyArray<SyncRefusalCode | null | undefined>,
): SyncRefusalCode | null {
  let chosen: SyncRefusalCode | null = null;
  let chosenPriority = Number.POSITIVE_INFINITY;
  for (const code of codes) {
    if (!code) continue;
    const priority = ATTENTION_CATEGORY_PRIORITY[classifySyncRefusalCode(code)];
    if (priority < chosenPriority) {
      chosen = code;
      chosenPriority = priority;
    }
  }
  return chosen;
}

export interface SyncFailureClassificationInput {
  readonly code?: string | undefined;
  readonly message: string;
  readonly status: number | null;
}

export const INTENT_SYNC_STATUS_FALLBACK_REFUSAL_CODES = {
  blocked: "missing_local_container",
  denied: "move_access_denied",
  unavailable: "destination_deleted",
} as const satisfies Record<string, SyncRefusalCode>;

export function resolveIntentSyncStatusFallbackCode(
  syncStatus: string | null | undefined,
): SyncRefusalCode | null {
  switch (syncStatus) {
    case "unavailable":
      return INTENT_SYNC_STATUS_FALLBACK_REFUSAL_CODES.unavailable;
    case "blocked":
      return INTENT_SYNC_STATUS_FALLBACK_REFUSAL_CODES.blocked;
    case "denied":
      return INTENT_SYNC_STATUS_FALLBACK_REFUSAL_CODES.denied;
    default:
      return null;
  }
}

const KEY_EPOCH_LIMIT_PATTERN = /MAX_(?:DOCUMENT_CONTENT|CONTAINER)_KEY_EPOCH/u;

/**
 * Maps a structured HTTP or workflow refusal into the closed `SyncRefusalCode`
 * taxonomy so persistence and UI never need to parse error text.
 *
 * `KEY_EPOCH_LIMIT_PATTERN` is a temporary fallback until key-epoch bound
 * 400 responses carry a dedicated API error code.
 */
export function classifySyncSubmitRefusal(
  failure: SyncFailureClassificationInput,
): SyncRefusalCode {
  if (isSyncRefusalCode(failure.code)) {
    return failure.code;
  }
  if (failure.status === 402) {
    return "billing_paused";
  }
  if (
    failure.status === 403 &&
    failure.code === "organization_two_factor_required"
  ) {
    return "two_factor_required";
  }
  if (
    failure.code === "document_ancestor_repair_inaccessible" ||
    failure.code === "document_ancestor_repair_refused"
  ) {
    return "ancestor_repair_inaccessible";
  }
  if (failure.status === 403 || failure.code === "unauthorized") {
    return "write_access_denied";
  }
  switch (failure.code) {
    case "document_sync_request_too_large":
      return "request_too_large";
    case "container_path_too_deep":
      return "path_too_deep";
    case "container_carried_rekey_limit_reached":
      return "carried_rekey_limit_reached";
    case "document_sync_rekey_exhausted":
      return "rekey_attempts_exhausted";
    case "document_sync_peer_owned":
    case "document_sync_dependency_uncommitted":
      return "peer_ownership_terminal";
    case "container_not_found":
    case "container_unavailable":
      return "destination_deleted";
    case "document_missing_local_container":
      return "missing_local_container";
    case "document_remotely_purged":
      return "remotely_purged";
    default:
      break;
  }
  if (failure.status === 404) {
    return "remote_not_found_uncoded";
  }
  if (KEY_EPOCH_LIMIT_PATTERN.test(failure.message)) {
    return "key_epoch_limit";
  }
  return "server_rejected";
}
