import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export const ELECTROBUN_KEYSTORE_STATE_FILE = "native-keystore-keys.json";
export const ELECTROBUN_KEYSTORE_MODE_FILE = "native-keystore-mode.json";

export type ElectrobunKeystoreMode = "os-keychain" | "browser-indexeddb";

const KEY_ID_PATTERN = /^electrobun-os-keychain:v1:[0-9a-f]{64}$/u;

function isEnoentError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    Reflect.get(error, "code") === "ENOENT"
  );
}

/**
 * Reads the tracked OS-keychain key IDs from `stateFilePath`. Only a missing
 * file (`ENOENT`) yields an empty set; unreadable or corrupt state files throw
 * so `wipeAll()` and later writes never silently overwrite and orphan keychain
 * entries.
 */
export async function readKeystoreStateFile(
  stateFilePath: string,
): Promise<Set<string>> {
  let text: string;
  try {
    text = await readFile(stateFilePath, "utf8");
  } catch (error) {
    if (isEnoentError(error)) {
      return new Set<string>();
    }
    throw new Error(
      `Failed to read native keystore state file: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(
      `Native keystore state file is corrupt: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  const keyIds =
    typeof parsed === "object" && parsed !== null
      ? Reflect.get(parsed, "keyIds")
      : null;
  if (!Array.isArray(keyIds)) {
    throw new Error("Native keystore state file has an invalid schema.");
  }
  const known = new Set<string>();
  for (const entry of keyIds) {
    if (typeof entry !== "string" || !KEY_ID_PATTERN.test(entry)) {
      throw new Error("Native keystore state file contains an invalid keyId.");
    }
    known.add(entry);
  }
  return known;
}

export async function writeKeystoreStateFile(
  stateFilePath: string,
  keyIds: ReadonlySet<string>,
): Promise<void> {
  await mkdir(dirname(stateFilePath), { recursive: true });
  const tempPath = `${stateFilePath}.tmp.${process.pid}.${Date.now()}`;
  const payload = JSON.stringify({
    keyIds: [...keyIds].sort(),
    version: 1,
  });
  await writeFile(tempPath, payload, { mode: 0o600 });
  await rename(tempPath, stateFilePath);
}

/**
 * Reads the pinned Linux keystore mode (`"os-keychain"` or
 * `"browser-indexeddb"`), returning `null` only when the mode file does not
 * exist yet. Corrupt or unreadable mode files throw to avoid silently switching
 * wrapping backends between boots.
 */
export function readPinnedKeystoreModeSync(
  modeFilePath: string,
): ElectrobunKeystoreMode | null {
  let text: string;
  try {
    text = readFileSync(modeFilePath, "utf8");
  } catch (error) {
    if (isEnoentError(error)) {
      return null;
    }
    throw new Error(
      `Failed to read native keystore mode file: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(
      `Native keystore mode file is corrupt: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  const mode =
    typeof parsed === "object" && parsed !== null
      ? Reflect.get(parsed, "mode")
      : null;
  if (mode === "os-keychain" || mode === "browser-indexeddb") {
    return mode;
  }
  throw new Error("Native keystore mode file has an invalid mode value.");
}

export function writePinnedKeystoreModeSync(
  modeFilePath: string,
  mode: ElectrobunKeystoreMode,
): void {
  mkdirSync(dirname(modeFilePath), { recursive: true });
  const tempPath = `${modeFilePath}.tmp.${process.pid}.${Date.now()}`;
  const payload = JSON.stringify({ mode, version: 1 });
  writeFileSync(tempPath, payload, { mode: 0o600 });
  renameSync(tempPath, modeFilePath);
}
