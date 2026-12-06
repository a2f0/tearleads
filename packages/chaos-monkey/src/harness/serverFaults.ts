import { db, getDefaultApiServiceRuntime } from "@tearleads/api/test-runtime";
import { restartRealtimeHub } from "@tearleads/bob-and-alice/harness/apiServer";
import { sql } from "drizzle-orm";

/**
 * Drops every open server-events WebSocket and replaces the API's realtime
 * gateway with a fresh instance, wiping all container and organization
 * interest state as a `RealtimeHub` Durable Object eviction would.
 */
export function dropRealtimeHub(): number {
  return restartRealtimeHub();
}

const CURSOR_HMAC_ENV_KEY = "DOCUMENT_SYNC_CURSOR_HMAC_KEY";

/**
 * Rotates `DOCUMENT_SYNC_CURSOR_HMAC_KEY` on both the live API runtime and
 * `process.env` (retiring existing document pull cursors and stored manifest
 * verification markers), as redeploying the Worker with a rotated secret
 * would. Returns a restore callback that puts the previous secret back.
 */
export function rotateDocumentSyncCursorHmacKey(
  nextKey = `chaos-rotated-cursor-hmac-key-${crypto.randomUUID()}`,
): () => void {
  const runtime = getDefaultApiServiceRuntime();
  const previousRuntimeKey = runtime.documentSyncCursorHmacKey;
  const previousEnvKey = process.env[CURSOR_HMAC_ENV_KEY];
  runtime.documentSyncCursorHmacKey = nextKey;
  process.env[CURSOR_HMAC_ENV_KEY] = nextKey;
  return () => {
    runtime.documentSyncCursorHmacKey = previousRuntimeKey;
    if (previousEnvKey === undefined) {
      delete process.env[CURSOR_HMAC_ENV_KEY];
    } else {
      process.env[CURSOR_HMAC_ENV_KEY] = previousEnvKey;
    }
  };
}

/**
 * Rotates the database-resident `drizzle.discovery_cursor_key` secret, as an
 * operator can after a point-in-time restore so existing readers' cursors
 * past a rewound publication counter fail decryption and replay cleanly from
 * the start. Returns a repair callback that puts back the previous key.
 */
export async function rotateDiscoveryCursorKey(): Promise<() => Promise<void>> {
  const result: { rows: { key_material: unknown }[] } = await db.execute(
    sql`SELECT key_material FROM drizzle.discovery_cursor_key WHERE singleton`,
  );
  const previous = result.rows[0]?.key_material;
  if (typeof previous !== "string") {
    throw new Error("Expected drizzle.discovery_cursor_key.key_material text");
  }
  const rotated = `${crypto.randomUUID()}${crypto.randomUUID()}`;
  await db.execute(
    sql`UPDATE drizzle.discovery_cursor_key
           SET key_material = ${rotated}
         WHERE singleton`,
  );
  return async () => {
    await db.execute(
      sql`UPDATE drizzle.discovery_cursor_key
             SET key_material = ${previous}
           WHERE singleton`,
    );
  };
}

/**
 * Returns the newest stored access manifest hash and its server-side
 * `verification_mac` marker for `objectId`.
 */
export async function newestManifestMarker(objectId: string): Promise<{
  readonly manifestHash: string;
  readonly verificationMac: string | null;
}> {
  const result: {
    rows: { manifest_hash: unknown; verification_mac: unknown }[];
  } = await db.execute(
    sql`SELECT manifest_hash, verification_mac
          FROM public.access_manifests
         WHERE object_id = ${objectId}
         ORDER BY epoch DESC
         LIMIT 1`,
  );
  const row = result.rows[0];
  if (!row || typeof row.manifest_hash !== "string") {
    throw new Error(`Expected access manifest for ${objectId}`);
  }
  return {
    manifestHash: row.manifest_hash,
    verificationMac:
      typeof row.verification_mac === "string" ? row.verification_mac : null,
  };
}

/** Returns the current `verification_mac` stored for `manifestHash`. */
export async function manifestVerificationMac(
  manifestHash: string,
): Promise<string | null> {
  const result: { rows: { verification_mac: unknown }[] } = await db.execute(
    sql`SELECT verification_mac
          FROM public.access_manifests
         WHERE manifest_hash = ${manifestHash}
         LIMIT 1`,
  );
  const mac = result.rows[0]?.verification_mac;
  return typeof mac === "string" ? mac : null;
}
