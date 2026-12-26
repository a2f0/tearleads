import { expect, test } from "bun:test";
import type { SyncRefusalCode } from "@tearleads/client-sdk";
import {
  formatSyncLaneError,
  formatSyncRefusalCode,
} from "./syncRefusalLabels";

const ALL_REFUSAL_CODES: Readonly<Record<SyncRefusalCode, true>> = {
  ancestor_repair_inaccessible: true,
  attachment_upload_failed: true,
  awaiting_parent_listing: true,
  billing_paused: true,
  blob_bytes_missing: true,
  carried_rekey_limit_reached: true,
  container_cycle: true,
  destination_deleted: true,
  folder_move_refused: true,
  folder_place_changed: true,
  folder_role_refuted: true,
  foreign_container_create: true,
  foreign_document_create: true,
  incoming_update_quarantined: true,
  key_epoch_limit: true,
  missing_local_container: true,
  move_access_denied: true,
  move_partially_applied: true,
  parent_not_synced: true,
  path_too_deep: true,
  peer_ownership_terminal: true,
  rekey_attempts_exhausted: true,
  remote_not_found_uncoded: true,
  remotely_purged: true,
  request_too_large: true,
  revalidation_refused: true,
  server_rejected: true,
  slot_taken: true,
  two_factor_required: true,
  write_access_denied: true,
};

test("every closed refusal code formats to plain English without wire underscores", () => {
  for (const code of Object.keys(ALL_REFUSAL_CODES) as SyncRefusalCode[]) {
    const formatted = formatSyncRefusalCode(code);
    expect(formatted.length).toBeGreaterThan(0);
    expect(formatted).not.toContain("_");
    expect(formatSyncLaneError(code)).toBe(formatted);
  }
});

test("formatSyncLaneError humanizes known refusal codes and preserves plain messages", () => {
  expect(
    [
      "server_rejected",
      "write_access_denied",
      "two_factor_required",
      "Stopped responding",
      "Blob download failed (503)",
    ].map(formatSyncLaneError),
  ).toEqual([
    "Server rejected the sync request",
    "Write access revoked",
    "Two-factor authentication required",
    "Stopped responding",
    "Blob download failed (503)",
  ]);
});
