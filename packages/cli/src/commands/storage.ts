import type { CliContext, CommandInput } from "../cliContext";
import { plural } from "../plural";
import { shortFingerprint } from "../signingFingerprint";
import {
  clearIdentityStore,
  clearStores,
  type StoreSummary,
  summarizeStores,
} from "../storage/storageInventory";
import { targetDirectory } from "../storage/storagePaths";
import type { TargetName } from "../targets";

function requireDataDir(context: CliContext): string {
  if (context.dataDir === null) {
    throw new Error(
      "tearleads has no local data directory on this platform. Set TEARLEADS_DATA_DIR to an absolute path to choose one.",
    );
  }
  return context.dataDir;
}

const UNITS = ["KiB", "MiB", "GiB"] as const;

function formatBytes(bytes: number): string {
  let value = bytes;
  let unit = "bytes";
  for (const next of UNITS) {
    if (value < 1024) break;
    value /= 1024;
    unit = next;
  }
  return unit === "bytes"
    ? plural(bytes, "byte")
    : `${value.toFixed(1)} ${unit}`;
}

function describe(store: StoreSummary): string[] {
  return [
    store.signingFingerprint,
    `  database  ${store.databaseBytes === null ? "none" : formatBytes(store.databaseBytes)}`,
    `  blobs     ${plural(store.blobCount, "file")}, ${formatBytes(store.blobBytes)}`,
    ...(store.heldByPid === null
      ? []
      : [`  in use by process ${store.heldByPid}`]),
  ];
}

/**
 * Removes one identity's local data for `target` and says so; silent when
 * there was none and `quietWhenEmpty` is set.
 */
export async function clearIdentityLocalData(
  context: CliContext,
  target: TargetName,
  signingFingerprint: string,
  quietWhenEmpty = false,
): Promise<void> {
  if (context.dataDir === null && quietWhenEmpty) return;
  const cleared = await clearIdentityStore(
    requireDataDir(context),
    target,
    signingFingerprint,
  );
  if (cleared) {
    context.stdout(
      `Removed the ${target} local data of identity ${shortFingerprint(signingFingerprint)}.`,
    );
  } else if (!quietWhenEmpty) {
    context.stdout(
      `No ${target} local data was saved for identity ${shortFingerprint(signingFingerprint)}.`,
    );
  }
}

/**
 * Removes the target's local data and says so; silent when there was none
 * and `quietWhenEmpty` is set.
 */
export async function clearLocalData(
  context: CliContext,
  target: TargetName,
  quietWhenEmpty = false,
): Promise<void> {
  if (context.dataDir === null && quietWhenEmpty) return;
  const cleared = await clearStores(requireDataDir(context), target);
  if (cleared > 0) {
    context.stdout(
      `Removed the ${target} local data of ${plural(cleared, "identity", "identities")}.`,
    );
  } else if (!quietWhenEmpty) {
    context.stdout(`No ${target} local data was saved.`);
  }
}

function printStatus(context: CliContext, target: TargetName): void {
  const stores = summarizeStores(requireDataDir(context), target);
  if (stores.length === 0) {
    context.stdout(`No ${target} local data is saved.`);
    return;
  }
  for (const store of stores) {
    for (const line of describe(store)) context.stdout(line);
  }
}

/** `storage path|status|clear`: where local data lives, and what is there. */
export async function storage({
  context,
  storageAction,
  target,
}: CommandInput): Promise<void> {
  switch (storageAction) {
    case "clear":
      return clearLocalData(context, target);
    case "path":
      context.stdout(targetDirectory(requireDataDir(context), target));
      return;
    case "status":
      return printStatus(context, target);
    case undefined:
      throw new Error("storage needs an action.");
  }
}
