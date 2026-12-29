import { isValidTransparencyLogId } from "@tearleads/validators/response";

const TRANSPARENCY_ACTIVE_LOG_ID_ENV_KEY = "TRANSPARENCY_ACTIVE_LOG_ID";

/**
 * Reads the active global transparency `logId` configured for write-path
 * pending-leaf emission (`TRANSPARENCY_ACTIVE_LOG_ID`), or `null` when
 * transparency log emission is disabled.
 */
export function readApiTransparencyLogId(
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const configured = env[TRANSPARENCY_ACTIVE_LOG_ID_ENV_KEY]?.trim();
  if (!configured) {
    return null;
  }
  if (!isValidTransparencyLogId(configured)) {
    throw new Error(
      `${TRANSPARENCY_ACTIVE_LOG_ID_ENV_KEY} must be a valid C2SP transparency log origin`,
    );
  }
  return configured;
}
