import type { PrincipalStateExternalAuthority } from "../../principalState/principalState";
import type {
  NormalizedPrincipalPolicyStateChainEntry,
  PrincipalPolicyCheckpoint,
  ReferencedPrincipalHead,
} from "../principalPolicy/principalPolicyTypes";
import type {
  PrincipalHistoryIndexFrontier,
  PrincipalHistoryIndexNode,
} from "./principalPolicyHistoryIndex";
import type { PrincipalPolicyHistoryPage } from "./principalPolicyHistoryTypes";

/** What a history verifier holds when a page is appended to it. */
export interface PrincipalHistoryPageInput {
  readonly page: PrincipalPolicyHistoryPage;
  readonly principalId: string;
  readonly principalType: ReferencedPrincipalHead["principalType"];
  readonly previous: NormalizedPrincipalPolicyStateChainEntry | undefined;
  readonly latestAuthority: PrincipalStateExternalAuthority | null;
  readonly references: readonly ReferencedPrincipalHead[];
  readonly checkpoint: PrincipalPolicyCheckpoint | null;
  /** The history index before the page. Absent for a caller that keeps none. */
  readonly indexFrontier?: PrincipalHistoryIndexFrontier | undefined;
}

/** The history index with a page's states appended. */
export interface AppendedPrincipalHistoryIndex {
  readonly frontier: PrincipalHistoryIndexFrontier;
  readonly rootHash: string | null;
  readonly nodes: readonly PrincipalHistoryIndexNode[];
}

/** A page every check accepted, and what it adds to its verifier's state. */
export interface VerifiedPrincipalHistoryPage {
  readonly entries: NormalizedPrincipalPolicyStateChainEntry[];
  readonly last: NormalizedPrincipalPolicyStateChainEntry;
  readonly latestAuthority: PrincipalStateExternalAuthority | null;
  /**
   * For each entry, the identity bundle its predecessor's signed projection
   * commits for its signer, or else its own does; null for a signer in
   * neither.
   */
  readonly signerBundles: readonly (string | null)[];
  /** Null for a caller that keeps no index. */
  readonly index: AppendedPrincipalHistoryIndex | null;
}
