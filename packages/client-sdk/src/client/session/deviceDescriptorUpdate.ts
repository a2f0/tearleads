import type { UserDeviceDescriptor } from "@tearleads/crypto";
import { normalizeDeviceDescriptor } from "./deviceDescriptorInput";
import type { DeviceEnrollmentInput } from "./deviceEnrollment";
import { updateUserDeviceField } from "./deviceFieldUpdate";

export type UpdateUserDeviceDescriptorOutcome =
  | {
      readonly status: "updated";
      readonly descriptor: UserDeviceDescriptor | null;
    }
  | { readonly status: "not_active" }
  | { readonly status: "unavailable"; readonly reason: string };

/**
 * Corrects or clears what an active device is said to be: its platform and
 * operating system, trimmed and sealed under the current key epoch. A
 * descriptor that cannot be sealed is `unavailable` before anything is read.
 */
export async function updateUserDeviceDescriptor(
  caller: DeviceEnrollmentInput,
  deviceId: string,
  descriptor: UserDeviceDescriptor | null,
): Promise<UpdateUserDeviceDescriptorOutcome> {
  const outcome = await updateUserDeviceField(caller, deviceId, () => ({
    field: "descriptor" as const,
    value: normalizeDeviceDescriptor(descriptor),
  }));
  return outcome.status === "updated"
    ? { status: "updated", descriptor: outcome.update.value }
    : outcome;
}
