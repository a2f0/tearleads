import type { VerifiedAccessEvent } from "../access/accessEventTypes";
import type { VerifiedContainerAccessManifest } from "../containerAccess/containerAccessTypes";
import type { PrincipalPolicyAuthorization } from "../principalPolicy/principalPolicyTypes";
import type {
  VerifiedDocumentLinkSetManifest,
  VerifiedDocumentLinkSetSnapshot,
} from "./documentAccessTypes";

export interface DocumentPurgeAccessEventBody {
  eventType: "document.purge";
  authorizingContainerManifestHashes: string[];
  containerId: string;
  containerManifestHash: string;
  documentManifestHash: string;
}

export interface VerifyDocumentPurgeEventInput {
  readonly event: VerifiedAccessEvent;
  readonly documentManifest:
    | VerifiedDocumentLinkSetManifest
    | VerifiedDocumentLinkSetSnapshot;
  readonly authorizingContainerPath: readonly VerifiedContainerAccessManifest[];
  readonly principalPolicies?: readonly PrincipalPolicyAuthorization[];
  readonly expectedDocumentId?: string;
}
