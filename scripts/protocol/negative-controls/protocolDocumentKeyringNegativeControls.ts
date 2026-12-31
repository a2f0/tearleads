import type { NegativeControl } from "./protocolNegativeControlTypes";

const MODULE = "formal/tla/document-sync/DocumentKeyringReachability.tla";
const CONFIG = "formal/tla/document-sync/DocumentKeyringReachability.cfg";
const STALE_PATH_GUARD_CONFIG =
  "formal/tla/document-sync/DocumentKeyringReachabilityStalePathGuard.cfg";

export const DOCUMENT_KEYRING_NEGATIVE_CONTROLS: readonly NegativeControl[] = [
  {
    id: "document-keyring-unchecked-commitment",
    module: MODULE,
    config: CONFIG,
    constants: { CheckCommitment: "FALSE" },
    expect: { kind: "invariant", name: "NoBadKeyAccepted" },
    why: "A reader that skips contentKeyCommitment verification silently accepts poisoned bridge, keyring, or wrap material (#3588).",
  },
  {
    id: "document-keyring-wrap-stale-colinked-folder",
    module: MODULE,
    config: STALE_PATH_GUARD_CONFIG,
    constants: { RequireFolderPathCurrent: "FALSE" },
    expect: { kind: "invariant", name: "NoRevokedLeak" },
    why: "Without RequireFolderPathCurrent, wrapping a fresh document DEK to an uncarried stale co-linked folder leaks the new DEK to a revoked ancestor member (#3588).",
  },
  {
    id: "document-keyring-uncarried-colinked-folder",
    module: MODULE,
    config: CONFIG,
    constants: { CarryMultiLinkedFolders: "FALSE" },
    expect: { kind: "invariant", name: "MultiLinkedFoldersStayCurrent" },
    why: "An ancestor revocation that leaves a multi-linked folder stale blocks cross-boundary writers until another member repairs it (#3588).",
  },
  {
    id: "document-keyring-no-wrap-backstop",
    module: MODULE,
    config: CONFIG,
    constants: { UseWrapBackstop: "FALSE" },
    expect: {
      kind: "invariant",
      name: "WrapBackstopPreservesRetainedRecovery",
    },
    why: "Dropping historical wrap-backstop recovery lets a single poisoned bridge/keyring strand retained members (#3588).",
  },
  {
    id: "document-keyring-symmetric-wraps-block-cross-boundary",
    module: MODULE,
    config: CONFIG,
    constants: { AllowPublicKeyCrossLinkWrap: "FALSE" },
    expect: { kind: "invariant", name: "SingleFolderWriterCanRotate" },
    why: "Symmetric content-key wraps require every linked folder's secret KEK and block single-folder writers across access boundaries (#3588).",
  },
];
