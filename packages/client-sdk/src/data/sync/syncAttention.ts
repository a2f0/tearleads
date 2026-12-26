/**
 * Closed user-facing attention categories and typed refusal codes shared across
 * local persistence, sync write-paths, pending-write queues, document sync
 * states, and UI surfaces. Rust (`tearleads-client::sync::attention`) is the
 * single source of truth; engine RPCs return both `refusalCode` and `category`
 * directly so page code needs no synchronous refusal-classification RPC.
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
  "folder_move_refused",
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
  "container_cycle",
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
  "foreign_document_create",
  "folder_place_changed",
  "folder_role_refuted",
  "attachment_upload_failed",
  "blob_bytes_missing",
  "remote_not_found_uncoded",
  "server_rejected",
] as const;

export type SyncRefusalCode = (typeof SYNC_REFUSAL_CODES)[number];

export function parseSyncAttentionCategory(
  value: unknown,
): SyncAttentionCategory | null {
  return typeof value === "string"
    ? (SYNC_ATTENTION_CATEGORIES.find((c) => c === value) ?? null)
    : null;
}

const SYNC_REFUSAL_CODE_SET: ReadonlySet<string> = new Set(SYNC_REFUSAL_CODES);

/**
 * - `container_move_reverted`: a queued folder move was undone.
 * - `folders_left_out`: folders that were deleted kept their old keys when a
 *   group got a new one. One notice names all of an organization's.
 * - `group_change_not_made`: a change of a group had no answer, and turned out later
 *   not to have been made.
 */
export type LocalSyncNoticeKind =
  "container_move_reverted" | "folders_left_out" | "group_change_not_made";

const LOCAL_SYNC_NOTICE_KINDS: Readonly<Record<LocalSyncNoticeKind, true>> = {
  container_move_reverted: true,
  folders_left_out: true,
  group_change_not_made: true,
};

export function isLocalSyncNoticeKind(
  value: string,
): value is LocalSyncNoticeKind {
  return Object.hasOwn(LOCAL_SYNC_NOTICE_KINDS, value);
}

/**
 * Device-local notice explaining an automatic local action that left nothing in
 * the outbound queue (for example, reverting a queued folder move that exceeded
 * a structural server bound). Never exported into `.tbu` backups.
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
