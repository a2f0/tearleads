import type { Device } from "./device";

/**
 * Stores the role `slot` for `folderId` and takes it from `signedId`, as an
 * older version did when a listing said so.
 */
export function storeFolderRole(
  device: Device,
  slot: string,
  folderId: string,
  signedId: string,
): void {
  device.storage.sql.run(
    `UPDATE "containers" SET "system_slot" = CASE "id" WHEN ? THEN ? END
      WHERE "id" IN (?, ?)`,
    [folderId, slot, folderId, signedId],
  );
}

/** Whether `device` has stored the role `slot` for `folderId`. */
export function hasStoredRole(
  device: Device,
  slot: string,
  folderId: string,
): boolean {
  const rows = device.storage.sql.all(
    `SELECT 1 FROM "containers" WHERE "id" = ? AND "system_slot" = ?`,
    [folderId, slot],
  );
  return rows.length > 0;
}
