import { modelNegativeControls } from "./protocolNegativeControlConfig";
import type { NegativeControl } from "./protocolNegativeControlTypes";

export const USER_DEVICE_CHAIN_NEGATIVE_CONTROLS: readonly NegativeControl[] =
  modelNegativeControls(
    "formal/tla/local-trust/identity/UserDeviceChain",
    `
    device-chain-signed-by-inactive-device | CheckSignerActive=FALSE | SignersWereAuthorized | A device the chain does not hold active must not sign its next state. (#3503)
    device-chain-root-cannot-recover | RootSignsSuccessors=FALSE | RootCanAlwaysAddADevice | Without the root signing successors, a user who lost every device could never add one. (#3503)
    device-chain-stale-successor-stored | CheckExpectedVersion=FALSE | StatesFormOneChain | A pairing and a removal signed against the same head must not both be stored. (#3503)
    device-chain-removed-device-returns | CheckKeysNeverReturn=FALSE | RemovedDevicesNeverReturn | Adding a removed device's keys again would undo its removal. (#3503)
    device-chain-removal-keeps-key-epoch | CheckRemovalOpensEpoch=FALSE | RemovedDevicesCannotOpenHead | A removal that keeps the key epoch leaves the removed device able to unwrap it. (#3503)
    device-chain-removal-keeps-session | CheckSweepSessions=FALSE | SessionsBelongToActiveDevices | A removed device's session must end with its removal. (#3503)
    device-chain-removed-device-signs-in | CheckSignInActive=FALSE | SessionsBelongToActiveDevices | A removed device's key must not open a session. (#3503)
    device-chain-removed-device-submits | CheckSubmittedActive=FALSE | AcceptedArtifactsWereSignedByActiveDevices | The API must not accept what a removed device signs, whatever state it cites. (#3503)
    device-chain-artifact-cites-inactive-state | CheckCitation=FALSE | AcceptedArtifactsWereSignedByActiveDevices | An artifact must cite a state its device was active in. (#3503)
    device-chain-client-accepts-rollback | CheckCheckpoint=FALSE | action:CheckpointsNeverRegress | A client must refuse a served chain behind the one it verified. (#3503)
    device-chain-inflight-signin-survives-removal | CheckFinishSignInActive=FALSE | SessionsBelongToActiveDevices | A sign-in challenge started before removal must not complete after the device is removed. (#3580)
    device-chain-user-wrap-targets-stale-epoch | CheckUserWrapTargetsHead=FALSE | RemovedDevicesCannotOpenNewUserWraps | A new user-targeted wrap must target the user's current key epoch so removed devices cannot unwrap it. (#3580)
    device-chain-pairing-skips-commitment | CheckPairingCommitment=FALSE | PairedDevicesWereCommitted | An approving device must verify the out-of-band pairing commitment so a rendezvous server cannot substitute another device key. (#3580)
    device-chain-device-exhausts-root-headroom | CheckDeviceHeadroom=FALSE | RootHeadroomPreserved | Device-signed transitions must stop below MaxVersion so a compromised device cannot exhaust the chain and lock out root recovery. (#3619)
    `,
  );
