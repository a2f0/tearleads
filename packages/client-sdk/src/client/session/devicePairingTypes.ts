import type { InstallDeviceKey, SessionTwoFactorCode } from "./sessionTypes";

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
