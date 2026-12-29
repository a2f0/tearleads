export type EnsureTransparencyLogMode =
  "check-disabled" | "check-freeze-ready" | "freeze-active" | "provision";

const FLAG_TO_MODE = new Map<string, EnsureTransparencyLogMode>([
  ["--check-disabled", "check-disabled"],
  ["--check-freeze-ready", "check-freeze-ready"],
  ["--freeze-active", "freeze-active"],
]);

/**
 * Parses CLI arguments for `packages/api/scripts/ensureTransparencyLog.ts`
 * into one closed operational mode, rejecting unknown, misspelled, duplicate,
 * or conflicting flags instead of falling through to provisioning.
 */
export function parseEnsureTransparencyLogMode(
  argv: readonly string[],
): EnsureTransparencyLogMode {
  if (argv.length === 0) {
    return "provision";
  }
  if (argv.length > 1) {
    throw new Error(
      `Expected at most one mode flag for ensureTransparencyLog.ts, got: ${argv.join(" ")}`,
    );
  }
  const flag = argv[0] ?? "";
  const mode = FLAG_TO_MODE.get(flag);
  if (mode === undefined) {
    throw new Error(
      `Unknown ensureTransparencyLog.ts flag '${flag}'. Expected one of: --check-disabled, --check-freeze-ready, --freeze-active (or no flags to provision).`,
    );
  }
  return mode;
}
