#!/usr/bin/env bun
// Validates WITNESS_SLOTS_JSON and WITNESS_ALLOWED_LOGS_JSON before secret sync
// or Worker publication, printing only public identifiers (never secret seeds).
import {
  parseWitnessWorkerConfig,
  validateWitnessAgainstApiTransparencyEnv,
} from "../src/config";
import { readEnv } from "../src/record";

const config = parseWitnessWorkerConfig({
  WITNESS_ALLOWED_LOGS_JSON: readEnv(process.env, "WITNESS_ALLOWED_LOGS_JSON"),
  WITNESS_SLOTS_JSON: readEnv(process.env, "WITNESS_SLOTS_JSON"),
});
validateWitnessAgainstApiTransparencyEnv(config, {
  TRANSPARENCY_ACTIVE_LOG_ID: readEnv(
    process.env,
    "TRANSPARENCY_ACTIVE_LOG_ID",
  ),
  TRANSPARENCY_LOG_SIGNING_CONFIG_JSON: readEnv(
    process.env,
    "TRANSPARENCY_LOG_SIGNING_CONFIG_JSON",
  ),
  TRANSPARENCY_WITNESS_CONFIG_JSON: readEnv(
    process.env,
    "TRANSPARENCY_WITNESS_CONFIG_JSON",
  ),
});
const slots = [...config.slotsById.values()]
  .map((slot) => `${slot.slotId} (${slot.witnessId})`)
  .sort()
  .join(", ");
const origins = [...config.allowedLogsByOrigin.keys()].sort().join(", ");

console.log(
  `Validated witness config: ${config.slotsById.size} slot(s) [${slots}]; ${config.allowedLogsByOrigin.size} allowed log(s) [${origins}].`,
);
