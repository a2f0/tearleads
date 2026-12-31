import type { CoLocatedRustEngineCommand } from "./protocol/coLocatedRustCommandTypes";

/**
 * Commands that write or read a whole dataset: seconds of work on a fast
 * device, where any other command takes milliseconds.
 */
const BULK_COMMANDS: ReadonlySet<CoLocatedRustEngineCommand["method"]> =
  new Set<CoLocatedRustEngineCommand["method"]>([
    "seedLocalContinuity",
    "seedLocalSyncRefusals",
    "seedVerifyLocal",
  ]);

const BULK_COMMAND_TIMEOUT_FACTOR = 4;

export function isBulkRustCommand(
  command: CoLocatedRustEngineCommand,
): boolean {
  return BULK_COMMANDS.has(command.method);
}

/** How long a bulk command may take where any other gets `commandTimeoutMs`. */
export function bulkRustCommandTimeoutMs(commandTimeoutMs: number): number {
  return commandTimeoutMs * BULK_COMMAND_TIMEOUT_FACTOR;
}
