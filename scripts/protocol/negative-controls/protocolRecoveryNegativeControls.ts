import { modelNegativeControls } from "./protocolNegativeControlConfig";
import type { NegativeControl } from "./protocolNegativeControlTypes";

export const RECOVERY_NEGATIVE_CONTROLS: readonly NegativeControl[] = [
  ...modelNegativeControls(
    "formal/tla/container-keying/InaccessibleIntermediateRepair",
    `
    self-revoke-without-repair-authority | RequireRepairAuthority=FALSE | GrantedPathNeverStranded | A self-revoker cannot commit the carried repairs after losing authority on the owed levels.
    `,
    "formal/tla/container-keying/InaccessibleIntermediateSelfRevoke.cfg",
  ),
  ...modelNegativeControls(
    "formal/tla/container-keying/KeyringReachability",
    `
    strict-parent-epoch-pin-strands-descendant | StrictParentEpochPin=TRUE | HonestServesNeverStranded | Verification requiring the child pin to equal the parent's CURRENT epoch strands every descendant after an ancestor rotation, even though the parent's retained history still covers the pinned epoch.
    kek-history-anchor-seals-relocated-forgery | AnchorToSignedLineage=FALSE | RotationsSealOnlySignedLineage | Checking sealed entries only against the KEK's own served history lets a server serve the lineage under the parent's KEK instead, so an honest rotation seals a forged id (#2365 finding 32).
    `,
  ),
  ...modelNegativeControls(
    "formal/tla/container-keying/InaccessibleIntermediateRepair",
    `
    own-edge-currency-writes-under-revoked-reach | RotationCarriesRepairs=FALSE, WholePathCurrency=FALSE | NoWriteUnderRevokedReach | Where a rotation leaves an intermediate stale, a writer that checks only its own parent edge encrypts below a key a revoked ancestor member still opens; whole-path currency is the backstop (#2340).
    rotation-without-descendant-repairs-bricks-leaf-writer | RotationCarriesRepairs=FALSE | liveness:WriterEventuallyUnblocked | A rotation that leaves the intermediate stale makes a leaf-only writer's writes wait on another device's re-key, which no-brick forbids depending on (#2340).
    leaf-writer-given-intermediate-key | RotationCarriesRepairs=FALSE, WriterGivenMidKey=TRUE | WriterHoldsOnlyGrantedKeys | Unblocking a leaf-only writer by serving it the stale intermediate's key, instead of carrying the repair in the rotation, hands it a key outside its grant (#2340).
    `,
  ),
  ...modelNegativeControls(
    "formal/tla/local-trust/PurgeRecovery",
    `
    purge-recovery-unsigned-adoption | VerifyReplacement=FALSE | OnlyAuthorizedAdoption | An API-chosen replacement must not receive the local corpus without identity-signed replacement intent (#2365).
    purge-recovery-unbound-provisioning | VerifyProvisioning=FALSE | OnlyAuthorizedProvisioning | Replacement provisioning and replay must verify signed intent against the submitted personal genesis (#2365).
    purge-recovery-drops-checkpoints | PreserveCheckpoints=FALSE | RetainOldCheckpoint | Recovery must preserve trust anchors independently of ordinary remote caches (#2365).
    purge-recovery-cross-organization-discovery | ScopeDiscovery=FALSE | DiscoveryStaysInReplacement | A signed old-organization document head cannot populate a reused replacement container ID (#2365).
    purge-recovery-adopts-before-pinning-genesis | PinBeforeAdoption=FALSE | RetainWinningGenesis | Adopting a replacement must first durably seed its authenticated genesis (#2365).
    purge-recovery-starts-for-shared-organization | RequirePersonalOrganization=FALSE | RecoveryOnlyForPersonalOrganization | An unsigned purged status must not start re-homing a shared organization's members.
    purge-recovery-frees-ids-unreserved | ReserveFreedIds=FALSE | RecreateCanProceed | Another user who learned a purged id must not take it before the owner's recovery recreates it (#3264).
    purge-recovery-reserves-for-replacement-organization | ReserveForOwner=FALSE | RecreateCanProceed | A reservation keyed by the replacement organization admits a re-invited member; it must be keyed by the owner (#3264).
    `,
  ),
];
