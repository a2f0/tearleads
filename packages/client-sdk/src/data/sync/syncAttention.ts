import { getRustSyncClient } from "../shared/rustClient";

/**
 * Closed user-facing attention categories and typed refusal codes shared across
 * local persistence, sync write-paths, pending-write queues, document sync
 * states, and UI surfaces. Rust (`tearleads-client::sync::attention`) is the
 * single source of truth; the fixed 24-code taxonomy is cached after its first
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

function parseSyncAttentionCategory(value: string): SyncAttentionCategory {
  for (const category of SYNC_ATTENTION_CATEGORIES) {
    if (category === value) return category;
  }
  throw new Error(
    `@tearleads/core returned unknown sync attention category: ${value}`,
  );
}

const SYNC_REFUSAL_CODE_SET: ReadonlySet<string> = new Set(SYNC_REFUSAL_CODES);

function requireSyncRefusalCode(value: string): SyncRefusalCode {
  for (const code of SYNC_REFUSAL_CODES) {
    if (code === value) return code;
  }
  throw new Error(
    `@tearleads/core returned unknown sync refusal code: ${value}`,
  );
}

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
    category: parseSyncAttentionCategory(response.attentionCategory),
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
  return readRefusalClassification(code).category;
}

export function compareSyncAttentionCategories(
  left: SyncAttentionCategory,
  right: SyncAttentionCategory,
): number {
  return readCategoryPriority(left) - readCategoryPriority(right);
}

export function pickPrimarySyncRefusalCode(
  codes: ReadonlyArray<SyncRefusalCode | null | undefined>,
): SyncRefusalCode | null {
  let chosen: SyncRefusalCode | null = null;
  let chosenPriority = Number.POSITIVE_INFINITY;
  for (const code of codes) {
    if (!code) continue;
    const { priority } = readRefusalClassification(code);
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

/**
 * Maps a structured HTTP or workflow refusal into the closed `SyncRefusalCode`
 * taxonomy via `tearleads-client`.
 */
export function classifySyncSubmitRefusal(
  failure: SyncFailureClassificationInput,
): SyncRefusalCode {
  const response = getRustSyncClient().classifySyncSubmitRefusal({
    code: failure.code ?? "",
    hasStatus: failure.status != null,
    message: failure.message,
    status: failure.status ?? 0,
  });
  return requireSyncRefusalCode(response.refusalCode);
}
