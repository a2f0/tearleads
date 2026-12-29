// Provisions or verifies the active `transparency_logs` row configured by
// `TRANSPARENCY_ACTIVE_LOG_ID` and `TRANSPARENCY_LOG_SIGNING_CONFIG_JSON`,
// verifies disabled/opt-out pre-publish readiness (`--check-disabled` /
// `--check-freeze-ready`), or drains and freezes active rows after
// `TRANSPARENCY_ACTIVE_LOG_ID` has been deleted (`--freeze-active`).
// Invoked by `packages/api/scripts/deployApi.sh`.
import { parseEnsureTransparencyLogMode } from "../src/workflows/transparency/ensureTransparencyLogMode";

const mode = parseEnsureTransparencyLogMode(process.argv.slice(2));

const apiDatabaseEnvKey = "API_DATABASE";
process.env[apiDatabaseEnvKey] ??= "postgres";

const { closeApiDatabase, db } = await import("@tearleads/api-shared/postgres");
const {
  readTransparencySigningConfigFromEnv,
  readTransparencyWitnessConfigFromEnv,
} = await import("../src/workflows/transparency/config");
const { bootstrapActiveTransparencyLogWitness } = await import(
  "../src/workflows/transparency/bootstrapWitness"
);
const {
  assertDisabledTransparencyLogReady,
  ensureActiveTransparencyLogFromEnv,
  freezeActiveTransparencyLogs,
} = await import("../src/workflows/transparency/provisionActiveLog");

try {
  switch (mode) {
    case "freeze-active": {
      const signingConfigs = readTransparencySigningConfigFromEnv(process.env);
      const frozen = await freezeActiveTransparencyLogs(db, { signingConfigs });
      console.log(
        frozen.length === 0
          ? "No active transparency logs to freeze."
          : `Froze active transparency log(s): ${frozen.join(", ")}.`,
      );
      break;
    }
    case "check-freeze-ready":
    case "check-disabled": {
      const signingConfigs = readTransparencySigningConfigFromEnv(process.env);
      await assertDisabledTransparencyLogReady(db, {
        expectOptOut: mode === "check-freeze-ready",
        signingConfigs,
      });
      break;
    }
    case "provision": {
      const result = await ensureActiveTransparencyLogFromEnv(db);
      if (result === null) {
        console.log(
          "No TRANSPARENCY_ACTIVE_LOG_ID configured; skipping active transparency log provisioning.",
        );
      } else {
        const signingKey = readTransparencySigningConfigFromEnv(
          process.env,
        ).get(result.logId);
        const witnessPolicy = readTransparencyWitnessConfigFromEnv(
          process.env,
        ).get(result.logId);
        if (!signingKey || !witnessPolicy) {
          throw new Error(
            `Active transparency log '${result.logId}' is missing signing or witness configuration`,
          );
        }
        const witnessResult = await bootstrapActiveTransparencyLogWitness(db, {
          logId: result.logId,
          signingKey,
          witnessPolicy,
        });
        console.log(
          `Transparency log '${result.logId}' ${result.status} (key fingerprint ${result.logKeyFingerprint.slice(0, 12)}..., witness ${witnessResult.status} at size ${witnessResult.witnessedTreeSize}).`,
        );
      }
      break;
    }
  }
} finally {
  await closeApiDatabase();
}
