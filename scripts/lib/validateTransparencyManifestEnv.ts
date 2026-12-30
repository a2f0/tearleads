#!/usr/bin/env bun

export type ReleaseManifestTier = "prod" | "staging";

interface ManifestShape {
  readonly globalLog?: unknown;
  readonly tier?: unknown;
  readonly version?: unknown;
}

interface GlobalLogShape {
  readonly logId?: unknown;
}

function isObject(value: unknown): value is object {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function normalizeReleaseManifestTier(raw: string): ReleaseManifestTier {
  if (raw === "staging") return "staging";
  if (raw === "prod" || raw === "production") return "prod";
  throw new Error(`Unknown release tier for transparency manifest: ${raw}`);
}

/**
 * Validates an optional release-time transparency trust manifest JSON string
 * before bundling. Blank/unset returns `null` (rollout opt-in). Non-empty
 * values must parse as JSON v1 matching `expectedTier` with a non-empty
 * `globalLog.logId`, catching unquoted dotenv values or cross-tier leaks early.
 */
export function validateTransparencyManifestJson(
  raw: string | undefined,
  expectedTier: ReleaseManifestTier,
): string | null {
  const trimmed = (raw ?? "").trim();
  if (trimmed.length === 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return "must be valid JSON (check single quotes in dotenv files)";
  }
  if (!isObject(parsed)) return "must be a JSON object";
  const manifest = parsed as ManifestShape;
  if (manifest.version !== 1) return "must have version 1";
  if (manifest.tier !== expectedTier) {
    return `tier must be "${expectedTier}" (got ${JSON.stringify(manifest.tier)})`;
  }
  if (!isObject(manifest.globalLog)) {
    return "must declare a non-empty globalLog.logId";
  }
  const { logId } = manifest.globalLog as GlobalLogShape;
  if (typeof logId !== "string" || logId.trim().length === 0) {
    return "must declare a non-empty globalLog.logId";
  }
  return null;
}

if (import.meta.main) {
  const [tierArg, envName = "BUN_PUBLIC_TRANSPARENCY_TRUST_MANIFEST_JSON"] =
    process.argv.slice(2);
  if (!tierArg) {
    console.error(
      "Usage: bun scripts/lib/validateTransparencyManifestEnv.ts <staging|prod|production> [envVarName]",
    );
    process.exit(1);
  }
  const expectedTier = normalizeReleaseManifestTier(tierArg);
  const problem = validateTransparencyManifestJson(
    process.env[envName],
    expectedTier,
  );
  if (problem !== null) {
    console.error(`Invalid ${envName}: ${problem}.`);
    process.exit(1);
  }
}
