import {
  db,
  getDefaultApiServiceRuntime,
  resetKeyValueStore,
} from "@tearleads/api/test-runtime";

/**
 * Empties the API's key-value store, as losing the `KeyValueStore` Durable
 * Object would: every session, WebSocket ticket, and remembered two-factor
 * device is gone, while the database and blob store keep what they hold.
 */
export function wipeKeyValueStore(): void {
  resetKeyValueStore();
}

/**
 * Deletes the bytes of every blob the database references from the API's
 * blob store, as losing the R2 bucket's objects would. The `blobs` rows and
 * every attachment binding stay.
 */
export async function loseEveryBlob(): Promise<number> {
  const { rows }: { rows: { storage_key: unknown }[] } = await db.execute(
    "SELECT storage_key FROM public.blobs",
  );
  const store = getDefaultApiServiceRuntime().blobObjectStore;
  for (const { storage_key: key } of rows) {
    if (typeof key !== "string") throw new Error("Expected a storage key");
    await store.deleteObject(key);
  }
  return rows.length;
}
