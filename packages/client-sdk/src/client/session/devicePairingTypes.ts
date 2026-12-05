import type { UserDeviceDescriptor } from "@tearleads/crypto";
import type { InstallDeviceKey, SessionTwoFactorCode } from "./sessionTypes";

export interface StartDevicePairingOptions {
  /**
   * What this install is, sealed into the rendezvous under the out-of-band
   * pairing nonce so the approving device can prefill its prompt. Omitted or
   * null reports nothing.
   */
  readonly descriptor?: UserDeviceDescriptor | null | undefined;
}

export interface StartedDevicePairing {
  readonly pairingId: string;
  readonly sasCode: string;
  readonly token: string;
  readonly expiresAt: string;
}

export type StartDevicePairingOutcome =
  | { readonly status: "started"; readonly pairing: StartedDevicePairing }
  | { readonly status: "unavailable"; readonly reason: string };

export type PollDevicePairingOutcome =
  | { readonly status: "pending"; readonly expiresAt: string }
  | {
      readonly status: "approved";
      readonly userId: string;
      readonly signingFingerprint: string;
    }
  | { readonly status: "expired" }
  | { readonly status: "unavailable"; readonly reason: string };

export interface FinishDevicePairingOptions {
  readonly twoFactor?: SessionTwoFactorCode | undefined;
}

export type FinishDevicePairingOutcome =
  | {
      readonly status: "paired";
      readonly deviceId: string;
      readonly userId: string;
      readonly signingFingerprint: string;
    }
  | { readonly status: "unavailable"; readonly reason: string };

export type DevicePairingSessionCommitter = (input: {
  readonly authentication: {
    readonly isRoot: boolean;
    readonly organizationId: string;
    readonly rootContainerId: string | null;
    readonly token: string;
    readonly twoFactorDeviceToken?: string | undefined;
    readonly userId: string;
    readonly wsTicket: string;
  };
  readonly deviceKey: InstallDeviceKey;
  readonly rootFingerprint: string;
}) => Promise<void>;

export interface RecoverWithSeedPhraseOptions {
  /** What this install is, sealed into its new device entry; null for none. */
  readonly descriptor?: UserDeviceDescriptor | null | undefined;
  readonly label?: string | null | undefined;
  readonly removeOtherDevices?: boolean | undefined;
  readonly twoFactor?: SessionTwoFactorCode | undefined;
}

export type RecoverWithSeedPhraseOutcome =
  | {
      readonly status: "recovered";
      readonly deviceId: string;
      readonly userId: string;
      readonly signingFingerprint: string;
      readonly removedDeviceCount: number;
      readonly personalOrgRotated?: boolean | undefined;
    }
  | { readonly status: "invalid_seed_phrase" }
  | { readonly status: "unavailable"; readonly reason: string };
