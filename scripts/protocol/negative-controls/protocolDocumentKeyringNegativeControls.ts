import { modelNegativeControls } from "./protocolNegativeControlConfig";
import type { NegativeControl } from "./protocolNegativeControlTypes";

export const DOCUMENT_KEYRING_NEGATIVE_CONTROLS: readonly NegativeControl[] = [
  ...modelNegativeControls(
    "formal/tla/document-sync/DocumentKeyringReachability",
    `
    document-keyring-unchecked-commitment | CheckCommitment=FALSE | NoBadKeyAccepted | A reader that skips contentKeyCommitment verification silently accepts poisoned bridge, keyring, or wrap material (#3588).
    `,
  ),
  ...modelNegativeControls(
    "formal/tla/document-sync/DocumentKeyringReachability",
    `
    document-keyring-wrap-stale-colinked-folder | RequireFolderPathCurrent=FALSE | NoRevokedLeak | Without RequireFolderPathCurrent, wrapping a fresh document DEK to an uncarried stale co-linked folder leaks the new DEK to a revoked ancestor member (#3588).
    `,
    "formal/tla/document-sync/DocumentKeyringReachabilityStalePathGuard.cfg",
  ),
  ...modelNegativeControls(
    "formal/tla/document-sync/DocumentKeyringReachability",
    `
    document-keyring-uncarried-colinked-folder | CarryMultiLinkedFolders=FALSE | MultiLinkedFoldersStayCurrent | An ancestor revocation that leaves a multi-linked folder stale blocks cross-boundary writers until another member repairs it (#3588).
    document-keyring-no-wrap-backstop | UseWrapBackstop=FALSE | WrapBackstopPreservesRetainedRecovery | Dropping historical wrap-backstop recovery lets a single poisoned bridge/keyring strand retained members (#3588).
    document-keyring-symmetric-wraps-block-cross-boundary | AllowPublicKeyCrossLinkWrap=FALSE | SingleFolderWriterCanRotate | Symmetric content-key wraps require every linked folder's secret KEK and block single-folder writers across access boundaries (#3588).
    `,
  ),
];
