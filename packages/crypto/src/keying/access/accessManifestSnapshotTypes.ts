import type { VerifiedContainerAccessManifest } from "../containerAccess/containerAccessTypes";
import type { VerifiedDocumentLinkSetStateEvidence } from "../documentAccess/documentAccessTypes";
import type { VerifiedAccessManifest } from "./accessManifestTypes";

export type VerifiedAccessManifestCheckpointEvidence =
  | VerifiedAccessManifest
  | VerifiedContainerAccessManifest
  | VerifiedDocumentLinkSetStateEvidence;
