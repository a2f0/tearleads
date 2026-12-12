import type { UserDeviceDescriptor } from "@tearleads/crypto";
import { prepareDeviceDescriptor } from "../../workflows/shared/deviceDescriptorInput";
import { Unavailable } from "./deviceChainRead";

/**
 * {@link prepareDeviceDescriptor} for the device workflows, whose refusal is
 * an `unavailable` outcome: one that cannot be sealed is refused before
 * anything is signed.
 */
export function normalizeDeviceDescriptor(
  descriptor: UserDeviceDescriptor | null | undefined,
): UserDeviceDescriptor | null {
  try {
    return prepareDeviceDescriptor(descriptor);
  } catch (error) {
    if (error instanceof RangeError) throw new Unavailable(error.message);
    throw error;
  }
}
