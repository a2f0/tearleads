import { isUuidV4String } from "@tearleads/validators/util";
import { readString, throwVerification } from "../core/shared";

export function readUuid(
  record: Record<string, unknown>,
  key: string,
  label: string,
): string {
  const value = readString(record, key, label);
  if (!isUuidV4String(value)) {
    throwVerification(
      "invalid_shape",
      `${label}.${key} must be a lowercase UUIDv4`,
    );
  }
  return value;
}
