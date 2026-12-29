import { createSecretRedactor } from "@tearleads/diagnostics/redaction";
import { isPlainObject } from "@tearleads/validators/isPlainObject";

const TRANSPARENCY_SIGNING_CONFIG_KEY = "TRANSPARENCY_LOG_SIGNING_CONFIG_JSON";
const NESTED_TRANSPARENCY_SECRET_FIELDS = [
  "mlDsa87SeedBase64",
  "c2spEd25519SeedBase64",
] as const;

/**
 * The Worker's secrets (Wrangler mirrors them into `process.env`), kept out
 * of every persisted or operator-visible diagnostic string (recorded job run
 * output and errors, and defense-in-depth on stored maintenance errors).
 * Root operators read these surfaces; they never need deployment secrets. A
 * test holds this list to every secret `packages/api/scripts/deployApi.sh`
 * uploads.
 */
export const API_SECRET_ENV_KEYS = [
  "BLOB_GC_HEALTHCHECK_URL",
  "BLOB_OBJECT_STORE_S3_SECRET_ACCESS_KEY",
  "DATABASE_URL",
  "DOCUMENT_SYNC_CURSOR_HMAC_KEY",
  "POSTGRES_PASSWORD",
  "POSTGRES_URL",
  "REVENUECAT_V2_SECRET_KEY",
  "REVENUECAT_WEBHOOK_AUTH_HEADER",
  "STRIPE_SECRET_KEY",
  "STRIPE_WEBHOOK_SECRET",
  "TRANSPARENCY_LOG_SIGNING_CONFIG_JSON",
  "TWO_FACTOR_SECRET_KEY",
] as const;

function extractTransparencyNestedSecrets(
  rawJson: string | undefined,
): string[] {
  if (!rawJson || rawJson.trim().length === 0) {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) {
    return [];
  }
  const values: string[] = [];
  for (const entry of parsed) {
    if (!isPlainObject(entry)) {
      continue;
    }
    for (const field of NESTED_TRANSPARENCY_SECRET_FIELDS) {
      const value = entry[field];
      if (typeof value === "string" && value.length > 0) {
        values.push(value);
      }
    }
  }
  return values;
}

export function apiSecretValues(
  env: NodeJS.ProcessEnv = process.env,
): readonly (string | undefined)[] {
  return [
    ...API_SECRET_ENV_KEYS.map((key) => env[key]),
    ...extractTransparencyNestedSecrets(env[TRANSPARENCY_SIGNING_CONFIG_KEY]),
  ];
}

export function redactApiSecrets(
  text: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return createSecretRedactor(apiSecretValues(env))(text);
}
