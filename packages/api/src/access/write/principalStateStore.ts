export type {
  PrincipalStateBundleInput,
  StoredPrincipalState,
} from "../shared/internal/principals/principalStateRecords";
export { storeVerifiedPrincipalStateInTransaction } from "../shared/internal/principals/principalStateStore";
export type { StoreVerifiedPrincipalStateOptions } from "../shared/internal/principals/principalStateSuccession";
export {
  forgetPrincipalTransactionMemo,
  notePrincipalMutationLocked,
} from "../shared/internal/principals/principalTransactionMemo";
