import { getRustSyncClient } from "../shared/rustClient";

/**
 * Closed user-facing attention categories and typed refusal codes shared across
 * local persistence, sync write-paths, pending-write queues, document sync
 * states, and UI surfaces. Rust (`tearleads-client::sync::attention`) is the
 * single source of truth; the fixed 29-code taxonomy is cached after its first
 * lookup per code so UI render rollups stay O(1) with zero FFI overhead.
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

function requireSyncAttentionCategory(value: string): SyncAttentionCategory {
  const category = parseSyncAttentionCategory(value);
  if (category === null) {
    throw new Error(
      `@tearleads/core returned unknown sync attention category: ${value}`,
    );
  }
  return category;
}

const SYNC_REFUSAL_CODE_SET: ReadonlySet<string> = new Set(SYNC_REFUSAL_CODES);

interface CachedRefusalClassification {
  readonly category: SyncAttentionCategory;
  readonly priority: number;
}

const refusalClassificationCache = new Map<
  SyncRefusalCode,
  CachedRefusalClassification
>();
const categoryPriorityCache = new Map<SyncAttentionCategory, number>([
  ["lifecycle", 4],
]);

function readRefusalClassification(
  code: SyncRefusalCode,
): CachedRefusalClassification {
  const cached = refusalClassificationCache.get(code);
  if (cached) return cached;
  const response = getRustSyncClient().classifySyncRefusal({
    refusalCode: code,
  });
  if (!response.valid) {
    throw new Error(`@tearleads/core refused sync refusal code: ${code}`);
  }
  const entry: CachedRefusalClassification = {
    category: requireSyncAttentionCategory(response.attentionCategory),
    priority: response.priority,
  };
  refusalClassificationCache.set(code, entry);
  categoryPriorityCache.set(entry.category, entry.priority);
  return entry;
}

const CATEGORY_REPRESENTATIVE_CODE: Partial<
  Record<SyncAttentionCategory, SyncRefusalCode>
> = {
  "access-lost": "write_access_denied",
  "limit-exceeded": "request_too_large",
  "sync-problem": "server_rejected",
  waiting: "billing_paused",
};

function readCategoryPriority(category: SyncAttentionCategory): number {
  const cached = categoryPriorityCache.get(category);
  if (cached !== undefined) return cached;
  const representative = CATEGORY_REPRESENTATIVE_CODE[category];
  if (representative) {
    return readRefusalClassification(representative).priority;
  }
  return 4;
}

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

export function classifySyncRefusalCode(
  code: SyncRefusalCode,
): SyncAttentionCategory {
  return readRefusalClassification(code).category;
}

export function compareSyncAttentionCategories(
  left: SyncAttentionCategory,
  right: SyncAttentionCategory,
): number {
  return readCategoryPriority(left) - readCategoryPriority(right);
}
