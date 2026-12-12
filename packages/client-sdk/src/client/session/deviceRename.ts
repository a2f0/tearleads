import { MAX_USER_DEVICE_LABEL_BYTES } from "@tearleads/validators/util";
import { type DeviceEnrollmentInput, Unavailable } from "./deviceEnrollment";
import { updateUserDeviceField } from "./deviceFieldUpdate";

const TEXT_ENCODER = new TextEncoder();

export type RenameUserDeviceOutcome =
  | { readonly status: "renamed"; readonly label: string | null }
  | { readonly status: "not_active" }
  | { readonly status: "unavailable"; readonly reason: string };

export function normalizeDeviceLabel(
  label: string | null | undefined,
): string | null {
  if (label === null || label === undefined) return null;
  const trimmed = label.trim();
  if (trimmed.length === 0) return null;
  if (
    !trimmed.isWellFormed() ||
    TEXT_ENCODER.encode(trimmed).byteLength > MAX_USER_DEVICE_LABEL_BYTES
  ) {
    throw new Unavailable(
      `Device label must be at most ${MAX_USER_DEVICE_LABEL_BYTES} UTF-8 bytes.`,
    );
  }
  return trimmed;
}

/** Renames an active device in the user's device chain. */
export async function renameUserDevice(
  caller: DeviceEnrollmentInput,
  deviceId: string,
  label: string | null,
): Promise<RenameUserDeviceOutcome> {
  const outcome = await updateUserDeviceField(caller, deviceId, () => ({
    field: "label" as const,
    value: normalizeDeviceLabel(label),
  }));
  return outcome.status === "updated"
    ? { status: "renamed", label: outcome.update.value }
    : outcome;
}
