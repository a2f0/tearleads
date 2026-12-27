import type { SyncRefusalCode } from "@tearleads/client-sdk";

const SYNC_REFUSAL_LABELS: Readonly<Record<SyncRefusalCode, string>> = {
  ancestor_repair_inaccessible: "Parent folder access needs repair",
  attachment_upload_failed: "Attachment upload failed",
  awaiting_parent_listing: "Waiting for parent folder listing",
  billing_paused: "Sync paused for billing",
  blob_bytes_missing: "Attachment bytes missing on server",
  carried_rekey_limit_reached: "Folder rekey limit reached",
  container_cycle: "Moving this folder would create a cycle",
  destination_deleted: "Move destination unavailable",
  folder_move_refused: "Waiting for a folder that could not be moved",
  folder_place_changed: "Folder location changed — confirm before sending",
  folder_role_refuted: "Folder is not the system folder it was listed as",
  foreign_container_create: "Cannot create folder in shared space",
  foreign_document_create: "Document identity belongs elsewhere",
  incoming_update_quarantined: "Incoming update quarantined",
  key_epoch_limit: "Encryption key limit reached",
  missing_local_container: "Parent folder is missing locally",
  move_access_denied: "Move access denied",
  move_partially_applied: "Move needs attention",
  parent_not_synced: "Waiting for parent folder to sync",
  path_too_deep: "Folder path is too deep",
  peer_ownership_terminal: "Document sync conflict requires attention",
  rekey_attempts_exhausted: "Key rotation limit reached",
  remote_not_found_uncoded: "Item was not found on the server",
  remotely_purged: "Permanently deleted remotely",
  request_too_large: "Change exceeds maximum sync size",
  revalidation_refused: "Sync verification failed",
  server_rejected: "Server rejected the sync request",
  slot_taken: "System folder already exists",
  two_factor_required: "Two-factor authentication required",
  write_access_denied: "Write access revoked",
};

function isSyncRefusalCode(value: string): value is SyncRefusalCode {
  return Object.hasOwn(SYNC_REFUSAL_LABELS, value);
}

/** Human-readable description for a closed `SyncRefusalCode`. */
export function formatSyncRefusalCode(code: SyncRefusalCode): string {
  return SYNC_REFUSAL_LABELS[code];
}

/**
 * Formats a sync lane error for display: replaces closed `SyncRefusalCode`
 * wire strings with plain-English copy while leaving free-form messages intact.
 */
export function formatSyncLaneError(error: string): string {
  return isSyncRefusalCode(error) ? SYNC_REFUSAL_LABELS[error] : error;
}
