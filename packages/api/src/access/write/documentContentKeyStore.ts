export { assertStoredWriteHeaderVerbatim } from "../shared/internal/contentWriteHeaderStore";
export { forgetLatestDocumentContentKeyEpochs } from "../shared/internal/documentContentKeyBundleReads";
export {
  requireAndRefreshCurrentDocumentContentKeyBundle,
  storeDocumentContentKeyBundle,
  storeDocumentContentKeyBundleInTransaction,
} from "../shared/internal/documentContentKeyStore";
export {
  DocumentContentKeyBundleError,
  type StoredDocumentContentKeyBundleWithTargets,
} from "../shared/internal/documentContentKeyTargets";
export { storeDocumentContentWriteHeader } from "../shared/internal/documentContentWriteHeaderStore";
