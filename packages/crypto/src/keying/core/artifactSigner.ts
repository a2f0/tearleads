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
 */
export type ArtifactSigner =
  | { readonly kind: "root" }
  | {
      readonly kind: "device";
      readonly deviceId: string;
      /** The user device state the signer cites as the one it signed under. */
      readonly stateHash: string;
    };

const DEVICE_SIGNER_NAME =
  /^device:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):([0-9a-f]{64})$/;

/** The device name a device signs under while `stateHash` is its chain head. */
export function deviceSignerName(input: {
  readonly deviceId: string;
  readonly stateHash: string;
}): string {
  const name = `device:${input.deviceId}:${input.stateHash}`;
  if (!DEVICE_SIGNER_NAME.test(name)) {
    throw new Error("device signer name needs a device id and a state hash");
  }
  return name;
}

export function parseArtifactSigner(deviceName: string): ArtifactSigner {
  const match = DEVICE_SIGNER_NAME.exec(deviceName);
  const [, deviceId, stateHash] = match ?? [];
  return deviceId && stateHash
    ? { kind: "device", deviceId, stateHash }
    : { kind: "root" };
}

/**
 * Whether two signed device names designate the same signing authority: any
 * two root names match (container events use `signing-key:<fp>` while policy
 * states may use `"root"`), whereas a device-signed name must match verbatim.
 */
export function sameArtifactSignerDevice(left: string, right: string): boolean {
  const a = parseArtifactSigner(left);
  const b = parseArtifactSigner(right);
  if (a.kind === "root" && b.kind === "root") return true;
  return left === right;
}
