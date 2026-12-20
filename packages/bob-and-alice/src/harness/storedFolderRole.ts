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
