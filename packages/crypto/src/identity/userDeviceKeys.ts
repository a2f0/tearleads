import {
  type EncapsulationKeyPair,
  generateKemSeedAndKeyPair,
} from "../encapsulation/generateKeyPair";
import {
  generateSigningSeedAndKeyPair,
  type SigningKeyPair,
} from "../signing/generateKeyPair";

/**
 * One device's keys (#3503). Unlike the root identity, which the recovery
 * phrase derives, these are random: they are generated on the device, never
 * leave it, and cannot be recovered, only replaced by pairing a new device.
 */
export interface UserDeviceKeys {
  readonly deviceId: string;
  readonly signingKeyPair: SigningKeyPair;
  readonly encapsulationKeyPair: EncapsulationKeyPair;
}

export function generateUserDeviceKeys(): UserDeviceKeys {
  return {
    deviceId: crypto.randomUUID(),
    signingKeyPair: generateSigningSeedAndKeyPair(),
    encapsulationKeyPair: generateKemSeedAndKeyPair(),
  };
}
