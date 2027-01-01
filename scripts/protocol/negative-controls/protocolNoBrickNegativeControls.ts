import { modelNegativeControls } from "./protocolNegativeControlConfig";
import type { NegativeControl } from "./protocolNegativeControlTypes";

export const NO_BRICK_NEGATIVE_CONTROLS: readonly NegativeControl[] = [
  ...modelNegativeControls(
    "formal/tla/container-keying/NoBrickedDevice",
    `
    no-brick-signer-revoked-at-current | RefuseSignerRevokedAtCurrent=TRUE | HonestServerNeverRefused | Requiring current membership rejects an honest late-delivered head signed before the group removed its signer (#2266).
    no-brick-stale-head-citation | RefuseStaleHeadCitation=TRUE | liveness:DeviceEventuallyCurrent | The withdrawn #2174 currency rule refuses an honest late-delivered head, so a device that already holds the dependent can never advance without another device's write.
    no-brick-stale-head-citation-refuses-honest-server | RefuseStaleHeadCitation=TRUE | HonestServerNeverRefused | The same rule, caught as a safety violation: the refused projection is the honest server's.
    no-brick-writer-waits-for-fresh-dependent | WriteRequiresFreshDependent=TRUE | liveness:DeviceEventuallyWrites | A writer that waits for the dependent head to cite the current authority after the authority advances can only write once another device re-signs the dependent.
    no-brick-stale-chain-citation | RefuseStaleChainCitation=TRUE | liveness:DeviceEventuallyCurrent | The #2173 principal-policy currency rule refuses every chain entry above the checkpoint that cites an older authority head, so even a later honest successor cannot heal the device.
    `,
  ),
  ...modelNegativeControls(
    "formal/tla/container-keying/NoBrickedDevice",
    `
    no-brick-fork | RefuseFork=FALSE | action:HeldChainNeverContradictsCheckpoint | Without the checkpoint chain rule a device accepts a same-epoch fork or a chain that does not extend what it already holds.
    no-brick-rollback | RefuseRollback=FALSE | action:CheckpointsAreMonotone | Without the rollback rule a device accepts a head or authority below its own checkpoint.
    no-brick-citation-regression | RefuseCitationRegression=FALSE | action:HeldCitationsNeverRegress | Without the lineage floor a forged head can cite an authority head older than the one its predecessor established.
    no-brick-signer-revoked-at-citation | RefuseSignerRevokedAtCitation=FALSE | HeldSignerWasMemberAtCitation | Without authorization at the cited head a revoked member's forged head citing a post-revocation authority is accepted.
    no-brick-served-authority-rollback | RefuseServedAuthorityRollback=FALSE | HeldAuthorityCoversHeldCitation | Without the served-ancestor rule a device accepts a current authority head older than the one the dependent head's signature proves exists.
    `,
    "formal/tla/container-keying/NoBrickedDeviceAdversary.cfg",
  ),
];
