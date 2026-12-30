#!/usr/bin/env bun

import { loadLocalWasmTransport } from "../src/bunLoader";
import {
  createTransparencyClient,
  type TransparencyServiceClient,
} from "../src/index";

export type ReleaseManifestTier = "prod" | "staging";

/**
 * Maximum UTF-8 byte length permitted for a release-bundled trust manifest so
 * mobile background-sync profile storage (Android 64 KiB sealed profile limit,
 * iOS 128 KiB envelope limit) always has headroom for credentials and metadata.
 */
export const MAX_RELEASE_MANIFEST_BYTES = 48 * 1024;

let cachedClientPromise: Promise<TransparencyServiceClient> | undefined;

async function getTransparencyClient(): Promise<TransparencyServiceClient> {
  if (!cachedClientPromise) {
    cachedClientPromise = loadLocalWasmTransport().then((transport) =>
      createTransparencyClient(transport),
    );
  }
  return cachedClientPromise;
}

export function normalizeReleaseManifestTier(raw: string): ReleaseManifestTier {
  if (raw === "staging") return "staging";
  if (raw === "prod" || raw === "production") return "prod";
  throw new Error(`Unknown release tier for transparency manifest: ${raw}`);
}

/**
 * Validates an optional release-time transparency trust manifest JSON string
 * using the authoritative Rust `tearleads-core` parser and trust/quorum rules
 * (via `@tearleads/core` WASM). Blank/unset returns `null` (rollout opt-in).
 * Non-empty values must pass every invariant enforced by `SyncInit` (canonical
 * JSON, exact keys, key byte lengths, valid Ed25519 keys, empty-tree root,
 * tier-matched `globalLog.logId`, prod `f >= 1`, `/shards/` org-shard prefixes,
 * duplicate checks, and quorum intersection `2M - N > f`).
 */
export async function validateTransparencyManifestJson(
  raw: string | undefined,
  expectedTier: ReleaseManifestTier,
): Promise<string | null> {
  const trimmed = (raw ?? "").trim();
  if (trimmed.length === 0) return null;
  const byteLength = Buffer.byteLength(trimmed, "utf8");
  if (byteLength > MAX_RELEASE_MANIFEST_BYTES) {
    return `exceeds ${MAX_RELEASE_MANIFEST_BYTES}-byte release manifest limit (got ${byteLength} bytes)`;
  }
  const client = await getTransparencyClient();
  const response = client.validateTransparencyTrustManifest({
    manifestJson: trimmed,
    expectedTier,
  });
  if (response.outcome.case === "valid") return null;
  if (response.outcome.case === "refusal") {
    const { message } = response.outcome.value;
    if (message.toLowerCase().includes("json")) {
      return `${message} (check single quotes in dotenv files)`;
    }
    return message;
  }
  return "unexpected empty validation response from @tearleads/core";
}

if (import.meta.main) {
  const [tierArg, envName = "BUN_PUBLIC_TRANSPARENCY_TRUST_MANIFEST_JSON"] =
    process.argv.slice(2);
  if (!tierArg) {
    console.error(
      "Usage: bun packages/core/scripts/validateTransparencyManifestEnv.ts <staging|prod|production> [envVarName]",
    );
    process.exit(1);
  }
  const expectedTier = normalizeReleaseManifestTier(tierArg);
  const problem = await validateTransparencyManifestJson(
    process.env[envName],
    expectedTier,
  );
  if (problem !== null) {
    console.error(`Invalid ${envName}: ${problem}.`);
    process.exit(1);
  }
}
