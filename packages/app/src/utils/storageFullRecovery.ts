export const STORAGE_FULL_RECOVERY_TITLE = "Device storage is full";

export const STORAGE_FULL_RECOVERY_DESCRIPTION =
  "Tearleads could not save data because your device or browser storage quota is full. Free disk space or remove large files, then try again. You can inspect storage usage in System Monitor → Environment.";

/**
 * Formats an actionable user-facing message when a local write, attachment,
 * or backup/restore operation fails due to exhausted device storage or browser
 * quota.
 */
export function formatStorageFullRecoveryMessage(action?: string): string {
  const base =
    "Device storage is full. Free disk space or remove large files, then try again.";
  return action
    ? `${action}: ${base.charAt(0).toLowerCase()}${base.slice(1)}`
    : base;
}
