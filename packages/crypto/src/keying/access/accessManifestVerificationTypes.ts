import type { VerifiedContainerAccessManifest } from "../containerAccess/containerAccessTypes";
import type {
  VerifiedDocumentLinkSetManifest,
  VerifiedDocumentLinkSetStateEvidence,
} from "../documentAccess/documentAccessTypes";
import type { PrincipalPolicyAuthorization } from "../principalPolicy/principalPolicyTypes";
import type { AccessObjectKind, VerifiedAccessEvent } from "./accessEventTypes";
import type {
  AccessManifest,
  AccessManifestCheckpoint,
  VerifiedAccessManifest,
} from "./accessManifestTypes";

export type AnyVerifiedAccessManifest =
  | VerifiedAccessManifest
  | VerifiedContainerAccessManifest
  | VerifiedDocumentLinkSetManifest;

interface ExpectedObject {
  readonly objectKind: AccessObjectKind;
  readonly objectId: string;
}

/** What every manifest is held to: its hash, its event, and a checkpoint. */
interface ManifestExpectations {
  readonly expectedManifestHash: string;
  readonly event: VerifiedAccessEvent;
  readonly localCheckpoint?: AccessManifestCheckpoint | null | undefined;
  readonly checkpointPredecessors?:
    | readonly AnyVerifiedAccessManifest[]
    | undefined;
}

export interface VerifyAccessManifestInput extends ManifestExpectations {
  readonly manifest: AccessManifest;
  readonly expectedObject?: ExpectedObject;
  readonly expectedPreviousManifestHash?: string | null;
}

/** A manifest the verifier can derive, and what authorizes its event. */
interface DerivedManifestInput extends ManifestExpectations {
  readonly authorizationMembership?: "current" | "referenced" | undefined;
  /**
   * The manifest as received; omitted when the caller has only the expected
   * hash, in which case the manifest derived from the state is verified
   * against that hash.
   */
  readonly manifest?: AccessManifest | undefined;
  readonly principalPolicies?: readonly PrincipalPolicyAuthorization[];
}

export interface VerifyContainerAccessManifestInput
  extends DerivedManifestInput {
  readonly previousManifest?: VerifiedContainerAccessManifest | null;
  readonly previousContainerPath?: readonly VerifiedContainerAccessManifest[];
  readonly parentContainerPath?: readonly VerifiedContainerAccessManifest[];
  readonly destinationParentContainerPath?: readonly VerifiedContainerAccessManifest[];
}

export interface VerifyDocumentLinkSetManifestInput
  extends DerivedManifestInput {
  readonly previousManifest?: VerifiedDocumentLinkSetStateEvidence | null;
  readonly targetContainerPath?: readonly VerifiedContainerAccessManifest[];
  readonly authorizingContainerPaths?: readonly VerifiedContainerAccessManifest[][];
}
