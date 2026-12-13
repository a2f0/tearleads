import {
  createBrowserRustEngineClient,
  type EngineClient,
} from "@tearleads/client-sdk";
import { deleteBrowserRustEngineDatabase } from "@tearleads/client-sdk/sqlite";
import type {
  CreateEngineClientOptions,
  DeleteEngineDatabaseOptions,
} from "app/host/AppHostConfig";

/**
 * Opens the browser `/engine-worker.js` Rust engine client. Kept in a relative
 * helper module imported after `app/client` so `app/host/cspSafeValidation`
 * enables Zod `jitless` mode before `@tearleads/client-sdk` initializes any
 * top-level schemas.
 */
export async function createWebEngineClient(
  options: CreateEngineClientOptions,
): Promise<EngineClient> {
  return createBrowserRustEngineClient(options);
}

/**
 * Deletes an unopened browser Rust engine database and its OPFS dual-pack blob
 * directory via a short-lived `/engine-worker.js` worker.
 */
export function deleteWebEngineDatabase(
  options: DeleteEngineDatabaseOptions,
): Promise<void> {
  return deleteBrowserRustEngineDatabase(options);
}
