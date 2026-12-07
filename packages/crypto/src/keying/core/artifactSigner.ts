import { canonicalClient } from "./canonicalClient";

/**
 * Which of a user's keys signed an artifact, as its signed device name says.
 *
 * An access event's `signerDeviceId` and a write header's `writerDeviceId`
 * are names the signer chooses and the signature covers. A device of the
 * user's device chain (#3503) names itself and the chain state it signed
 * under as `device:<deviceId>:<stateHash>`; any other name is the user's root
 * signing key. The name only says which key to look for: the signature must
 * still verify under that key, so a root key naming a device, or a device
 * using a free name, verifies under neither.
 *
 * `@tearleads/core` reads and writes the name, so one parser decides which key
 * a name designates wherever it is asked.
 */
export type ArtifactSigner =
  | { readonly kind: "root" }
  | {
      readonly kind: "device";
      readonly deviceId: string;
      /** The user device state the signer cites as the one it signed under. */
      readonly stateHash: string;
    };

const DEVICE_ID_LENGTH = 36;
const STATE_HASH_LENGTH = 64;
/** The length of every device signer name: `device:<deviceId>:<stateHash>`. */
const DEVICE_SIGNER_NAME_LENGTH =
  "device:".length + DEVICE_ID_LENGTH + ":".length + STATE_HASH_LENGTH;

/*
 * A name is untrusted and may be of any size. Only a string of exactly the
 * length a device signer name has can be one, so only those cross into the
 * core, which decides; any other is the root key without being copied there.
 */

/** The device name a device signs under while `stateHash` is its chain head. */
export function deviceSignerName(input: {
  readonly deviceId: string;
  readonly stateHash: string;
}): string {
  const name =
    input.deviceId.length === DEVICE_ID_LENGTH &&
    input.stateHash.length === STATE_HASH_LENGTH
      ? canonicalClient.deviceSignerName({
          deviceId: input.deviceId,
          stateHash: input.stateHash,
        }).name
      : "";
  if (!name) {
    throw new Error("device signer name needs a device id and a state hash");
  }
  return name;
}

export function parseArtifactSigner(deviceName: string): ArtifactSigner {
  if (deviceName.length !== DEVICE_SIGNER_NAME_LENGTH) {
    return { kind: "root" };
  }
  const { device } = canonicalClient.parseArtifactSigner({ deviceName });
  return device
    ? {
        kind: "device",
        deviceId: device.deviceId,
        stateHash: device.stateHash,
      }
    : { kind: "root" };
}

/**
 * Whether two signed device names designate the same signing authority: any
 * two root names match (container events use `signing-key:<fp>` while policy
 * states may use `"root"`), whereas a device-signed name must match verbatim.
 */
export function sameArtifactSignerDevice(left: string, right: string): boolean {
  const bothRoot =
    parseArtifactSigner(left).kind === "root" &&
    parseArtifactSigner(right).kind === "root";
  return bothRoot || left === right;
}
