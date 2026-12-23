import type { UserDeviceDescriptor } from "@tearleads/crypto";
import type {
  FinishDevicePairingOptions,
  FinishDevicePairingOutcome,
  PollDevicePairingOutcome,
  RecoverWithSeedPhraseOptions,
  RecoverWithSeedPhraseOutcome,
  StartDevicePairingOptions,
  StartDevicePairingOutcome,
} from "./devicePairingTypes";

export type {
  FinishDevicePairingOptions,
  FinishDevicePairingOutcome,
  PollDevicePairingOutcome,
  RecoverWithSeedPhraseOptions,
  RecoverWithSeedPhraseOutcome,
  StartDevicePairingOptions,
  StartDevicePairingOutcome,
  StartedDevicePairing,
} from "./devicePairingTypes";

export interface UserDeviceSummary {
  readonly deviceId: string;
  readonly addedAt: string;
  readonly isThisInstall: boolean;
  readonly label: string | null;
  readonly descriptor: UserDeviceDescriptor | null;
}

export type RemoveUserDeviceOutcome =
  | {
      readonly status: "removed";
      readonly thisInstall: boolean;
      readonly personalOrgRotated?: boolean | undefined;
    }
  | { readonly status: "not_active" }
  | {
      readonly status: "unavailable";
      readonly reason: string;
      /** The server may have removed the device, and its answer was lost. */
      readonly mayBeRemoved?: boolean | undefined;
    };

export type RenameUserDeviceOutcome =
  | { readonly status: "renamed"; readonly label: string | null }
  | { readonly status: "not_active" }
  | { readonly status: "unavailable"; readonly reason: string };

export type UpdateUserDeviceDescriptorOutcome =
  | {
      readonly status: "updated";
      readonly descriptor: UserDeviceDescriptor | null;
    }
  | { readonly status: "not_active" }
  | { readonly status: "unavailable"; readonly reason: string };

export interface DevicePairingCandidate {
  readonly pairingId: string;
  readonly pairingNonceHex: string;
  readonly commitmentHex: string;
  readonly sasCode: string;
  readonly deviceId: string;
  readonly signingPublicKey: string;
  readonly encapsulationPublicKey: string;
  readonly expiresAt: string;
  readonly reportedDescriptor: UserDeviceDescriptor | null;
}

export interface ApproveDevicePairingOptions {
  readonly label?: string | null | undefined;
  readonly descriptor?: UserDeviceDescriptor | null | undefined;
}

export type InspectDevicePairingOutcome =
  | { readonly status: "ready"; readonly candidate: DevicePairingCandidate }
  | { readonly status: "invalid_token" }
  | { readonly status: "not_found" }
  | { readonly status: "unavailable"; readonly reason: string };

export type ApproveDevicePairingOutcome =
  | {
      readonly status: "approved";
      readonly deviceId: string;
      /**
       * Why a `descriptor` other than the reported one may not have been
       * saved. The device is active all the same.
       */
      readonly descriptorError?: string | undefined;
    }
  | {
      readonly status: "committed_not_delivered";
      readonly deviceId: string;
    }
  | { readonly status: "not_found" }
  | { readonly status: "unavailable"; readonly reason: string };

/** The signed-in user's devices and pairing workflow: what `tearleads.devices` offers a host. */
export interface UserDevices {
  list(): Promise<UserDeviceSummary[]>;
  remove(deviceId: string): Promise<RemoveUserDeviceOutcome>;
  rename(
    deviceId: string,
    label: string | null,
  ): Promise<RenameUserDeviceOutcome>;
  updateDescriptor(
    deviceId: string,
    descriptor: UserDeviceDescriptor | null,
  ): Promise<UpdateUserDeviceDescriptorOutcome>;
  inspectPairing(rawToken: string): Promise<InspectDevicePairingOutcome>;
  approvePairing(
    candidate: DevicePairingCandidate,
    options?: ApproveDevicePairingOptions,
  ): Promise<ApproveDevicePairingOutcome>;
  startPairing(
    options?: StartDevicePairingOptions,
  ): Promise<StartDevicePairingOutcome>;
  pollPairing(pairingId: string): Promise<PollDevicePairingOutcome>;
  finishPairing(
    pairingId: string,
    options?: FinishDevicePairingOptions,
  ): Promise<FinishDevicePairingOutcome>;
  cancelPairing(pairingId: string): Promise<void>;
  recoverWithSeedPhrase(
    seedPhrase: string,
    options?: RecoverWithSeedPhraseOptions,
  ): Promise<RecoverWithSeedPhraseOutcome>;
}
