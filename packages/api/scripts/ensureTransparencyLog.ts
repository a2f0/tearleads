// Provisions or verifies the active `transparency_logs` row configured by
// `TRANSPARENCY_ACTIVE_LOG_ID` and `TRANSPARENCY_LOG_SIGNING_CONFIG_JSON`.
// Invoked by `packages/api/scripts/deployApi.sh` after migrations and before
// Worker secret sync or publication so hooked writes never hit an absent or
// mismatched `transparency_logs` foreign key.
const apiDatabaseEnvKey = "API_DATABASE";
process.env[apiDatabaseEnvKey] ??= "postgres";

const { closeApiDatabase, db } = await import("@tearleads/api-shared/postgres");
const { ensureActiveTransparencyLogFromEnv } = await import(
  "../src/workflows/transparency/provisionActiveLog"
);

try {
  const result = await ensureActiveTransparencyLogFromEnv(db);
  if (result === null) {
    console.log(
      "No TRANSPARENCY_ACTIVE_LOG_ID configured; skipping active transparency log provisioning.",
    );
  } else {
    console.log(
      `Transparency log '${result.logId}' ${result.status} (key fingerprint ${result.logKeyFingerprint.slice(0, 12)}...).`,
    );
  }
} finally {
  await closeApiDatabase();
}

export {};
