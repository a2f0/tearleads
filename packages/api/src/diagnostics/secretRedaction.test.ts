import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { API_SECRET_ENV_KEYS, redactApiSecrets } from "./secretRedaction";

/** Uploaded with the secrets, but public or plain configuration. */
const UPLOADED_NON_SECRETS = new Set([
  "API_SENTRY_DSN",
  "BLOB_OBJECT_STORE_S3_ACCESS_KEY_ID",
  "REVENUECAT_ALLOW_SANDBOX_EVENTS",
  "REVENUECAT_PROJECT_ID",
  "REVENUECAT_STRIPE_PUBLIC_API_KEY",
  "STRIPE_SYNC_SOLO_PRICE_ID",
  "STRIPE_SYNC_TEAM_10_PRICE_ID",
  "STRIPE_SYNC_TEAM_5_PRICE_ID",
  "TRANSPARENCY_ACTIVE_LOG_ID",
  "TRANSPARENCY_WITNESS_CONFIG_JSON",
]);

test("every secret the deploy uploads to the Worker is covered by API_SECRET_ENV_KEYS", async () => {
  const script = await readFile(
    new URL("../../scripts/deployApi.sh", import.meta.url),
    "utf8",
  );
  // The jq program that writes the secrets file `wrangler secret bulk` reads.
  const start = script.indexOf("jq -n");
  const end = script.indexOf('>"$SECRETS_FILE"', start);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  const uploaded = new Set(
    // Shell variables (`$CONNECTION_DIR`) are paths, not uploaded names.
    script
      .slice(start, end)
      .match(/(?<![$\w])[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/gu),
  );
  expect(uploaded.has("STRIPE_SECRET_KEY")).toBe(true);
  const redacted = new Set<string>(API_SECRET_ENV_KEYS);
  const unclassified = [...uploaded].filter(
    (name) => !redacted.has(name) && !UPLOADED_NON_SECRETS.has(name),
  );
  expect(unclassified).toEqual([]);
});

test("redactApiSecrets removes configured Worker secrets across URL, password, and JSON forms", () => {
  const env: NodeJS.ProcessEnv = {
    BLOB_GC_HEALTHCHECK_URL: "https://hc-ping.com/deadbeef-secret-check/",
    DATABASE_URL:
      "postgres://app:db%2Fsecret-pass-99@db.internal:5432/prod?sslmode=require",
    STRIPE_SECRET_KEY: "sk_live_seeded_stripe_key_value",
  };
  const message =
    'Stripe sk_live_seeded_stripe_key_value failed; ping https://hc-ping.com/deadbeef-secret-check/fail; db db/secret-pass-99 {"url":"postgres://app:db%2Fsecret-pass-99@db.internal:5432/prod"}';
  const redacted = redactApiSecrets(message, env);
  expect(redacted).not.toContain("sk_live_seeded_stripe_key_value");
  expect(redacted).not.toContain("deadbeef-secret-check");
  expect(redacted).not.toContain("db/secret-pass-99");
  expect(redacted).not.toContain("db%2Fsecret-pass-99");
  expect(redacted).toBe(
    'Stripe [redacted] failed; ping [redacted]/fail; db [redacted] {"url":"[redacted]"}',
  );
});

test("redactApiSecrets removes both the whole transparency signing JSON and nested seed values", () => {
  const mlDsaSeed = "MLDSA87_SEED_SECRET_VALUE_44_BYTES_PADDING==";
  const c2spSeed = "C2SP_ED25519_SEED_SECRET_VALUE_44_PADDING===";
  const rawConfig = JSON.stringify([
    {
      c2spEd25519SeedBase64: c2spSeed,
      logId: "transparency.tearleads.com/v1/prod",
      mlDsa87SeedBase64: mlDsaSeed,
    },
  ]);
  const env: NodeJS.ProcessEnv = {
    TRANSPARENCY_LOG_SIGNING_CONFIG_JSON: rawConfig,
  };
  const message = `whole=${rawConfig} mldsa=${mlDsaSeed} c2sp=${c2spSeed}`;
  const redacted = redactApiSecrets(message, env);
  expect(redacted).not.toContain(mlDsaSeed);
  expect(redacted).not.toContain(c2spSeed);
  expect(redacted).toBe("whole=[redacted] mldsa=[redacted] c2sp=[redacted]");
});
