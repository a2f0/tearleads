import { ErrorCode, TearleadsCoreError } from "@tearleads/core";
import { isStorageFullError as isCoreStorageFullError } from "@tearleads/core/engine-wasm";

const MAX_CAUSE_DEPTH = 8;

function isStorageFullMessageText(message: string): boolean {
  const lower = message.toLowerCase();
  return (
    lower.includes("[storage_full]") ||
    lower.startsWith("storage full:") ||
    lower.includes(": storage full:") ||
    lower.includes("(storage full:") ||
    lower.includes("sqlite_full")
  );
}

function isStorageFullStructuredRecord(value: object): boolean {
  if (value instanceof TearleadsCoreError) {
    return (
      value.code === ErrorCode.RESOURCE_EXHAUSTED &&
      isStorageFullMessageText(value.message)
    );
  }
  const code = Reflect.get(value, "code");
  const rawName = Reflect.get(value, "name");
  const name = typeof rawName === "string" ? rawName : "";
  if (code === 1014 && (name === "DOMException" || name === "")) {
    return true;
  }
  const errorCode = Reflect.get(value, "errorCode");
  if (errorCode === "storage_full") {
    return true;
  }
  const kind = Reflect.get(value, "kind");
  if (kind === "storage_full") {
    return true;
  }
  const message = Reflect.get(value, "message");
  return typeof message === "string" && isStorageFullMessageText(message);
}

/**
 * True when an error, worker-formatted error message, or structured remote
 * workflow failure stems from exhausted local disk space or browser storage
 * quota (`SQLITE_FULL`, `ENOSPC`, `EDQUOT`, `QuotaExceededError`, or engine
 * `RESOURCE_EXHAUSTED` tagged `[storage_full]`).
 *
 * Returns `false` for unrelated `RESOURCE_EXHAUSTED` limits such as
 * `backup_session_limit`, VFS byte limits, or ViewModel capacity caps.
 */
export function isStorageFullError(error: unknown): boolean {
  if (typeof error === "string") {
    return isStorageFullMessageText(error) || isCoreStorageFullError(error);
  }
  if (isCoreStorageFullError(error)) {
    return true;
  }
  const seen = new Set<unknown>();
  let current: unknown = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH; depth += 1) {
    if (typeof current !== "object" || current === null || seen.has(current)) {
      return false;
    }
    seen.add(current);
    if (
      isCoreStorageFullError(current) ||
      isStorageFullStructuredRecord(current)
    ) {
      return true;
    }
    current = Reflect.get(current, "cause");
  }
  return false;
}
