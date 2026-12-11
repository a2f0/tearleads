import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export const ELECTROBUN_KEYSTORE_STATE_FILE = "native-keystore-keys.json";
export const ELECTROBUN_KEYSTORE_MODE_FILE = "native-keystore-mode.json";

type NativeKeystoreErrorCode =
  | "invalid"
  | "not-found"
  | "crypto"
  | "unavailable"
  | "locked"
  | "io";

export class NativeKeystoreError extends Error {
  readonly code: NativeKeystoreErrorCode;
  readonly status: number;

  constructor(code: NativeKeystoreErrorCode, message: string, status: number) {
    super(message);
    this.name = "NativeKeystoreError";
    this.code = code;
    this.status = status;
  }
}

const CANONICAL_BASE64_PATTERN =
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u;

export function decodeCanonicalBase64(
  encoded: string,
  label: string,
  maxBytes: number,
): Uint8Array<ArrayBuffer> {
  if (
    encoded.length > Math.ceil(maxBytes / 3) * 4 + 4 ||
    !CANONICAL_BASE64_PATTERN.test(encoded)
  ) {
    throw new NativeKeystoreError(
      "invalid",
      `${label} must be valid canonical base64.`,
      400,
    );
  }
  const buf = Buffer.from(encoded, "base64");
  if (buf.toString("base64") !== encoded) {
    throw new NativeKeystoreError(
      "invalid",
      `${label} must be valid canonical base64.`,
      400,
    );
  }
  if (buf.byteLength > maxBytes) {
    throw new NativeKeystoreError(
      "invalid",
      `${label} exceeds ${maxBytes} bytes.`,
      400,
    );
  }
  const out = new Uint8Array(buf.byteLength);
  out.set(buf);
  return out;
}

export function encodeBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString(
    "base64",
  );
}

export type ElectrobunKeystoreMode = "os-keychain" | "browser-indexeddb";

export type LinuxKeystoreModeState =
  | { readonly status: "unprobed" }
  | { readonly status: "os-keychain" }
  | { readonly status: "browser-indexeddb" };

export type LinuxKeystoreModeEvent =
  | { readonly type: "existing-keys-marker" }
  | { readonly type: "probe-available" }
  | { readonly type: "probe-unavailable" }
  | { readonly type: "probe-locked" };

export interface LinuxKeystoreModeResolution {
  readonly nativeKeystore: boolean;
  readonly nextState: LinuxKeystoreModeState;
  readonly persistMode: ElectrobunKeystoreMode | null;
}

/**
 * Pure transition for Linux keystore mode selection. Once pinned to either
 * `"os-keychain"` or `"browser-indexeddb"`, subsequent boots never switch
 * backends until device reset wipes the mode marker. A locked Secret Service
 * stays unpinned and fails closed on `nativeKeystore = true`.
 */
export function transitionLinuxKeystoreMode(
  state: LinuxKeystoreModeState,
  event: LinuxKeystoreModeEvent,
): LinuxKeystoreModeResolution {
  if (state.status === "os-keychain") {
    return { nativeKeystore: true, nextState: state, persistMode: null };
  }
  if (state.status === "browser-indexeddb") {
    return { nativeKeystore: false, nextState: state, persistMode: null };
  }
  switch (event.type) {
    case "existing-keys-marker":
    case "probe-available":
      return {
        nativeKeystore: true,
        nextState: { status: "os-keychain" },
        persistMode: "os-keychain",
      };
    case "probe-unavailable":
      return {
        nativeKeystore: false,
        nextState: { status: "browser-indexeddb" },
        persistMode: "browser-indexeddb",
      };
    case "probe-locked":
      return {
        nativeKeystore: true,
        nextState: { status: "unprobed" },
        persistMode: null,
      };
  }
}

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
