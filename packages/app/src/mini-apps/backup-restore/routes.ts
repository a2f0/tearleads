export type BackupRestoreTab = "backup" | "restore";

export const DEFAULT_BACKUP_RESTORE_TAB: BackupRestoreTab = "backup";

export function parseBackupRestoreRouteSegments(
  pathSegments: ReadonlyArray<string>,
): BackupRestoreTab {
  return pathSegments[0] === "restore" ? "restore" : DEFAULT_BACKUP_RESTORE_TAB;
}

export function formatBackupRestoreRouteSegments(
  tab: BackupRestoreTab,
): ReadonlyArray<string> {
  return tab === DEFAULT_BACKUP_RESTORE_TAB ? [] : [tab];
}
