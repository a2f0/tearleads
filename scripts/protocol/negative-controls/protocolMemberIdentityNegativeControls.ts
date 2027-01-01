import { modelNegativeControls } from "./protocolNegativeControlConfig";
import type { NegativeControl } from "./protocolNegativeControlTypes";

export const MEMBER_IDENTITY_NEGATIVE_CONTROLS: readonly NegativeControl[] = [
  ...modelNegativeControls(
    "formal/tla/local-trust/MemberIdentityCommitment",
    `
    identity-bundle-only-binds-kem | BindCompleteBundle=FALSE | AcceptedBundleIsCommitted | A KEM-only hash does not authenticate the domain, user, suites and signing key. (#2847)
    identity-bundle-missing-projection | BindProjection=FALSE | AcceptedBundleIsCommitted | A signed projection must commit the complete member identity fingerprint. (#2847)
    identity-bundle-continuing-replacement | CheckContinuingIdentity=FALSE | action:ContinuingIdentityIsImmutable | An authorized successor cannot replace a continuing member identity. (#2847)
    `,
  ),
  ...modelNegativeControls(
    "formal/tla/local-trust/MemberIdentityChain",
    `
    identity-chain-ignores-pin | CheckPins=FALSE | AdmissionHasRootedIdentity | A conflicting target, intermediate or anchor pin cannot be bypassed. (#2847)
    identity-chain-ignores-authority | CheckAuthority=FALSE | AdmissionHasRootedIdentity | Identity trust does not replace signer authorization at the membership event. (#2847)
    identity-chain-old-membership | CheckInterval=FALSE | AdmissionHasRootedIdentity | Removal and re-addition require a new admission proof, not the first ever membership. (#2847)
    identity-chain-forward-trust | CheckHistoricalTime=FALSE | AdmissionHasRootedIdentity | A later signer membership cannot authenticate an earlier event. (#2847)
    `,
  ),
  ...modelNegativeControls(
    "formal/tla/local-trust/MemberIdentityChain",
    `
    identity-chain-repeats-user | CheckVisited=FALSE | NoRepeatedSigner | A repeated user must stop traversal even across distinct membership intervals. (#2847)
    `,
    "formal/tla/local-trust/MemberIdentityChainDeeper.cfg",
  ),
  ...modelNegativeControls(
    "formal/tla/local-trust/MemberIdentityChain",
    `
    identity-chain-self-admission | CheckSelfAdmission=FALSE | NoSelfVouch | An admission event must not vouch for its own signer. (#2847)
    identity-chain-depth-unbounded | CheckDepth=FALSE | WorkBounded | Admission work must stop at the recursion-depth budget. (#2847)
    identity-chain-scan-unbounded | CheckScan=FALSE | WorkBounded | Admission history reads must stop at the scan budget. (#2847)
    identity-chain-demands-current-signer | RequireSignerCurrent=TRUE | liveness:HonestEvidenceAdmitted | A valid historical signer may have departed the current Members roster. (#2847)
    identity-chain-always-refuses | RefuseAll=TRUE | liveness:HonestEvidenceAdmitted | Safety alone must not let an always-refusing verifier pass. (#2847)
    `,
  ),
];
