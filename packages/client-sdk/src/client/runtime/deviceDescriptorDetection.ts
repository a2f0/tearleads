import {
  normalizeUserDeviceDescriptor,
  type UserDeviceDescriptor,
} from "@tearleads/crypto";
import type { TearleadsOptions } from "../../TearleadsOptions";

/** A sign-in waits for the answer, and so does each enrollment queued after it. */
export const DETECTION_LIMIT_MS = 2_000;

/**
 * Asks the host what this install is. Without an answer in time that can be
 * sealed there is none, and whoever asked goes on without it.
 */
export async function detectSealableDescriptor(
  detect: TearleadsOptions["detectDeviceDescriptor"],
  logError: (message: string, error: unknown) => void,
): Promise<UserDeviceDescriptor | null> {
  if (!detect) return null;
  const late = Promise.withResolvers<never>();
  const timer = setTimeout(
    () => late.reject(new Error("The host did not answer in time.")),
    DETECTION_LIMIT_MS,
  );
  try {
    const detected = await Promise.race([detect(), late.promise]);
    if (!detected) return null;
    const os = detected.os?.trim() || null;
    return normalizeUserDeviceDescriptor({ os, platform: detected.platform });
  } catch (error: unknown) {
    logError("Failed to detect what this device is", error);
    return null;
  } finally {
    clearTimeout(timer);
  }
}
