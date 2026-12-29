// Provisions or verifies the active `transparency_logs` row configured by
// `TRANSPARENCY_ACTIVE_LOG_ID` and `TRANSPARENCY_LOG_SIGNING_CONFIG_JSON`,
// verifies disabled/opt-out pre-publish readiness (`--check-disabled` /
// `--check-freeze-ready`), or drains and freezes active rows after
// `TRANSPARENCY_ACTIVE_LOG_ID` has been deleted (`--freeze-active`).
// Invoked by `packages/api/scripts/deployApi.sh`.
const apiDatabaseEnvKey = "API_DATABASE";
process.env[apiDatabaseEnvKey] ??= "postgres";

const args = new Set(process.argv.slice(2));
const freezeActive = args.has("--freeze-active");
const checkFreezeReady = args.has("--check-freeze-ready");
const checkDisabled = args.has("--check-disabled");

const { closeApiDatabase, db } = await import("@tearleads/api-shared/postgres");
const { readTransparencySigningConfigFromEnv } = await import(
  "../src/workflows/transparency/config"
);
const {
  assertDisabledTransparencyLogReady,
  ensureActiveTransparencyLogFromEnv,
  freezeActiveTransparencyLogs,
} = await import("../src/workflows/transparency/provisionActiveLog");

try {
  if (freezeActive) {
    const signingConfigs = readTransparencySigningConfigFromEnv(process.env);
    const frozen = await freezeActiveTransparencyLogs(db, { signingConfigs });
    console.log(
      frozen.length === 0
        ? "No active transparency logs to freeze."
        : `Froze active transparency log(s): ${frozen.join(", ")}.`,
    );
  } else if (checkFreezeReady || checkDisabled) {
    const signingConfigs = readTransparencySigningConfigFromEnv(process.env);
    await assertDisabledTransparencyLogReady(db, {
      expectOptOut: checkFreezeReady,
      signingConfigs,
    });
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
