export type {
  DocumentKekTargetsRead,
  DocumentLinkSetFrontier,
  ResolvedDocumentKekTargetsResult,
} from "../shared/internal/documentKekTargets";
export {
  assertDocumentKekTargetsCurrent,
  DocumentKekTargetError,
  readDocumentLinkSetFrontier,
  resolveCurrentDocumentKekTargets,
  resolveCurrentDocumentKekTargetsBatch,
} from "../shared/internal/documentKekTargets";
export {
  type DocumentHeadWithLinks,
  getDocumentsWithCurrentHeadsAndLinks,
  getDocumentWithCurrentHeadAndLinks,
} from "../shared/internal/manifests/accessManifestHeadReads";
