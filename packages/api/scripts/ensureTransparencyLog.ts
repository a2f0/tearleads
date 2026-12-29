// Provisions or verifies the active `transparency_logs` row configured by
// `TRANSPARENCY_ACTIVE_LOG_ID` and `TRANSPARENCY_LOG_SIGNING_CONFIG_JSON`, or
// freezes active rows when invoked with `--freeze-active` on an explicit
// `TRANSPARENCY_ACTIVE_LOG_ID_RESET=1` opt-out.
// Invoked by `packages/api/scripts/deployApi.sh` after migrations and before
// Worker secret sync or publication so hooked writes never hit an absent or
// mismatched `transparency_logs` foreign key.
const apiDatabaseEnvKey = "API_DATABASE";
process.env[apiDatabaseEnvKey] ??= "postgres";

const freezeActive = process.argv.includes("--freeze-active");

const { closeApiDatabase, db } = await import("@tearleads/api-shared/postgres");
const { readTransparencySigningConfigFromEnv } = await import(
  "../src/workflows/transparency/config"
);
const { ensureActiveTransparencyLogFromEnv, freezeActiveTransparencyLogs } =
  await import("../src/workflows/transparency/provisionActiveLog");

try {
  if (freezeActive) {
    const signingConfigs = readTransparencySigningConfigFromEnv(process.env);
    const frozen = await freezeActiveTransparencyLogs(db, { signingConfigs });
    console.log(
      frozen.length === 0
        ? "No active transparency logs to freeze."
        : `Froze active transparency log(s): ${frozen.join(", ")}.`,
    );
  } else {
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
  }
} finally {
  await closeApiDatabase();
}

export {};
