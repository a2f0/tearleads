import { modelNegativeControls } from "./protocolNegativeControlConfig";
import type { NegativeControl } from "./protocolNegativeControlTypes";

export const SIGNED_CONTAINER_DELETION_NEGATIVE_CONTROLS: readonly NegativeControl[] =
  [
    ...modelNegativeControls(
      "formal/tla/container-keying/SignedContainerDeletion",
      `
    folder-deletion-on-the-servers-word | RequireProof=FALSE | LeftOutOnlyByAnAdmin | Without a signed deletion the server alone can hide a live folder from a group's key change (#4202).
    `,
      "formal/tla/container-keying/SignedContainerDeletionAdversary.cfg",
    ),
    ...modelNegativeControls(
      "formal/tla/container-keying/SignedContainerDeletion",
      `
    folder-deletion-proof-refused-to-later-admin | ServeProofToLaterAdmin=FALSE | HonestServerNeverRefused | An admin of the group who could not read the folder when it was deleted has to leave it out as well.
    folder-deletion-refused-after-ancestor-change | RefuseOlderPath=TRUE | HonestServerNeverRefused | The folder above changes after an honest deletion, and a deleted folder can never cite the newer state.
    folder-deletion-refused-after-signer-left | RefuseSignerRevokedSince=TRUE | HonestServerNeverRefused | The rule for document purges would block every later key change of a group once the person who deleted a folder has left.
    `,
    ),
    ...modelNegativeControls(
      "formal/tla/container-keying/SignedContainerDeletion",
      `
    folder-deletion-of-superseded-head | BindLeafHead=FALSE | RevokedSignerNeedsUnseenLeaf | A former admin could delete the state of a folder that the device has already seen replaced.
    folder-deletion-with-regressed-citation | RefuseCitationRegression=FALSE | RevokedSignerNeedsUnseenLeaf | A former admin could delete the current state of a folder through an older state of the folder above than that state cites.
    folder-deletion-drops-unconfirmed-grant | KeepUnconfirmedGrant=FALSE | DroppedGrantNeedsUnseenRevocation | A device that knows that the signer has lost access must not remove the folder's grant from the group's signed policy.
    folder-deletion-bare-device-id-fallback | BindDeviceStateHash=FALSE | AcceptedProofBindsDeviceState | Accepting a deletion proof through bare device_id fallback without binding the active device to its cited state_hash admits a forged device state (#4527).
    `,
      "formal/tla/container-keying/SignedContainerDeletionAdversary.cfg",
    ),
  ];
