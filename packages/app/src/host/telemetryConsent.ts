import {
  createStoredOptInPreference,
  type StoredOptInPreference,
} from "../utils/storedPreference";

/** Device-wide, like the theme: one choice covers every identity here. */
export const TELEMETRY_CONSENT_STORAGE_KEY = "tearleads.telemetry";

/**
 * Whether this device shares anonymous telemetry: error reports with their
 * trail of mini-app actions, and click analytics on the hosted web origins.
 * Off until the user turns it on, during onboarding or in Settings > General.
 * Each shell's collectors read it before sending and follow its changes.
 */
export type TelemetryConsent = StoredOptInPreference;

/**
 * One per page, created by the shell's entry point before its collectors so
 * they start from the stored choice. Another tab's change arrives as a
 * `storage` event, heard while anything subscribes; a cleared store, as after
 * a device reset, reads as off.
 */
export function createTelemetryConsent(): TelemetryConsent {
  return createStoredOptInPreference(TELEMETRY_CONSENT_STORAGE_KEY);
}
