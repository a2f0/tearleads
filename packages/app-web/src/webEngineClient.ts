import {
  createBrowserRustEngineClient,
  type EngineClient,
} from "@tearleads/client-sdk";
import { deleteBrowserRustEngineDatabase } from "@tearleads/client-sdk/sqlite";
import type {
  CreateEngineClientOptions,
  DeleteEngineDatabaseOptions,
} from "app/host/AppHostConfig";

function randomHexKey32Bytes(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  let hex = "";
  for (const byte of bytes) {
    hex += byte.toString(16).padStart(2, "0");
  }
  bytes.fill(0);
  return hex;
}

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
 * Opens an ephemeral in-memory browser `/engine-worker.js` Rust engine client
 * opted in to local seeding for a derived multi-account browser seed session.
 */
export async function createWebSeedAccountEngineClient(): Promise<EngineClient> {
  const id = crypto.randomUUID();
  return createBrowserRustEngineClient({
    allowLocalSeeding: true,
    dbName: `seed-account-${id}`,
    key: randomHexKey32Bytes(),
    persistence: "memory",
    scopeKey: `seed-account-${id}`,
  });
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
