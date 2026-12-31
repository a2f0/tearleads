import type { NegativeControl } from "./protocolNegativeControlTypes";

const model = {
  module: "formal/tla/local-trust/identity/UserDeviceChain.tla",
  config: "formal/tla/local-trust/identity/UserDeviceChain.cfg",
} as const;

export const USER_DEVICE_CHAIN_NEGATIVE_CONTROLS: readonly NegativeControl[] = [
  {
    ...model,
    id: "device-chain-signed-by-inactive-device",
    constants: { CheckSignerActive: "FALSE" },
    expect: { kind: "invariant", name: "SignersWereAuthorized" },
    why: "A device the chain does not hold active must not sign its next state. (#3503)",
  },
  {
    ...model,
    id: "device-chain-root-cannot-recover",
    constants: { RootSignsSuccessors: "FALSE" },
    expect: { kind: "invariant", name: "RootCanAlwaysAddADevice" },
    why: "Without the root signing successors, a user who lost every device could never add one. (#3503)",
  },
  {
    ...model,
    id: "device-chain-stale-successor-stored",
    constants: { CheckExpectedVersion: "FALSE" },
    expect: { kind: "invariant", name: "StatesFormOneChain" },
    why: "A pairing and a removal signed against the same head must not both be stored. (#3503)",
  },
  {
    ...model,
    id: "device-chain-removed-device-returns",
    constants: { CheckKeysNeverReturn: "FALSE" },
    expect: { kind: "invariant", name: "RemovedDevicesNeverReturn" },
    why: "Adding a removed device's keys again would undo its removal. (#3503)",
  },
  {
    ...model,
    id: "device-chain-removal-keeps-key-epoch",
    constants: { CheckRemovalOpensEpoch: "FALSE" },
    expect: { kind: "invariant", name: "RemovedDevicesCannotOpenHead" },
    why: "A removal that keeps the key epoch leaves the removed device able to unwrap it. (#3503)",
  },
  {
    ...model,
    id: "device-chain-removal-keeps-session",
    constants: { CheckSweepSessions: "FALSE" },
    expect: { kind: "invariant", name: "SessionsBelongToActiveDevices" },
    why: "A removed device's session must end with its removal. (#3503)",
  },
  {
    ...model,
    id: "device-chain-removed-device-signs-in",
    constants: { CheckSignInActive: "FALSE" },
    expect: { kind: "invariant", name: "SessionsBelongToActiveDevices" },
    why: "A removed device's key must not open a session. (#3503)",
  },
  {
    ...model,
    id: "device-chain-removed-device-submits",
    constants: { CheckSubmittedActive: "FALSE" },
    expect: {
      kind: "invariant",
      name: "AcceptedArtifactsWereSignedByActiveDevices",
    },
    why: "The API must not accept what a removed device signs, whatever state it cites. (#3503)",
  },
  {
    ...model,
    id: "device-chain-artifact-cites-inactive-state",
    constants: { CheckCitation: "FALSE" },
    expect: {
      kind: "invariant",
      name: "AcceptedArtifactsWereSignedByActiveDevices",
    },
    why: "An artifact must cite a state its device was active in. (#3503)",
  },
  {
    ...model,
    id: "device-chain-client-accepts-rollback",
    constants: { CheckCheckpoint: "FALSE" },
    expect: { kind: "action", name: "CheckpointsNeverRegress" },
    why: "A client must refuse a served chain behind the one it verified. (#3503)",
  },
  {
    ...model,
    id: "device-chain-inflight-signin-survives-removal",
    constants: { CheckFinishSignInActive: "FALSE" },
    expect: { kind: "invariant", name: "SessionsBelongToActiveDevices" },
    why: "A sign-in challenge started before removal must not complete after the device is removed. (#3580)",
  },
  {
    ...model,
    id: "device-chain-user-wrap-targets-stale-epoch",
    constants: { CheckUserWrapTargetsHead: "FALSE" },
    expect: {
      kind: "invariant",
      name: "RemovedDevicesCannotOpenNewUserWraps",
    },
    why: "A new user-targeted wrap must target the user's current key epoch so removed devices cannot unwrap it. (#3580)",
  },
  {
    ...model,
    id: "device-chain-pairing-skips-commitment",
    constants: { CheckPairingCommitment: "FALSE" },
    expect: { kind: "invariant", name: "PairedDevicesWereCommitted" },
    why: "An approving device must verify the out-of-band pairing commitment so a rendezvous server cannot substitute another device key. (#3580)",
  },
  {
    ...model,
    id: "device-chain-device-exhausts-root-headroom",
    constants: { CheckDeviceHeadroom: "FALSE" },
    expect: { kind: "invariant", name: "RootHeadroomPreserved" },
    why: "Device-signed transitions must stop below MaxVersion so a compromised device cannot exhaust the chain and lock out root recovery. (#3619)",
  },
];
