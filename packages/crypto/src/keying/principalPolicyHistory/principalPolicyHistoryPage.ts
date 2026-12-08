import { MAX_KEYING_ARTIFACT_JSON_LENGTH } from "../core/artifactJson";
import { type KeyingOutcome, settleKeyingOutcome } from "../core/coreKeying";
import { throwCoreRefusal } from "../core/coreRefusal";
import { throwVerification } from "../core/shared";
import { dischargePrincipalPolicySignatures } from "../principalPolicy/principalPolicySignatures";
import { walkHistoryPageInCore } from "./principalPolicyHistoryPageCrossing";
import { verifyOversizedPrincipalHistoryPage } from "./principalPolicyHistoryPageOversized";
import type {
  PrincipalHistoryPageInput,
  VerifiedPrincipalHistoryPage,
} from "./principalPolicyHistoryPageTypes";
import {
  PRINCIPAL_HISTORY_PAGE_ENTRY_LIMIT,
  type PrincipalPolicyHistoryPage,
} from "./principalPolicyHistoryTypes";

/*
 * `@tearleads/core` verifies a history page (`keying/principal/history`
 * there): its signer keys, its external authority, each entry and its link
 * to the one before, the references and the checkpoint the verifier holds,
 * and what an accepted page adds to the history index and to the signers.
 * It names the signature of each state, and those are checked here, through
 * the cache a page's signatures have always been checked through.
 *
 * The verifier's state stays in this package. What a page is accepted
 * behind crosses with it, and nothing the core answers is published before
 * the page's last signature holds.
 */

// Bump when page, chain, signer, or external-authority verification tightens.
// Authenticated saved progress must then re-verify its omitted prefix.
export const PRINCIPAL_HISTORY_VERIFICATION_REVISION = 5;

function assertPageBudget(page: PrincipalPolicyHistoryPage): void {
  if (
    page.entries.length < 1 ||
    page.entries.length > PRINCIPAL_HISTORY_PAGE_ENTRY_LIMIT ||
    page.signerPublicKeys.length > PRINCIPAL_HISTORY_PAGE_ENTRY_LIMIT ||
    (page.externalAuthority?.states.length ?? 0) >
      PRINCIPAL_HISTORY_PAGE_ENTRY_LIMIT + 1
  )
    throwVerification(
      "invalid_shape",
      "principal history page exceeds its entry budget",
    );
}

function ownPage(page: PrincipalPolicyHistoryPage): PrincipalPolicyHistoryPage {
  assertPageBudget(page);
  // Own bytes before yielding, then bind the budget to those same bytes: a
  // caller's getter may have returned different data during the first check.
  const owned = structuredClone(page);
  assertPageBudget(owned);
  return owned;
}

/**
 * The page, once every check accepts it and the signature of each of its
 * states holds. `room` is the most one request to the core may carry: a page
 * longer than that crosses in runs of its entries.
 */
export async function verifyPrincipalHistoryPage(
  input: PrincipalHistoryPageInput,
  room = MAX_KEYING_ARTIFACT_JSON_LENGTH,
): Promise<VerifiedPrincipalHistoryPage> {
  const page = ownPage(input.page);
  const walked = walkHistoryPageInCore({ ...input, page }, room);
  if (!walked) {
    return verifyOversizedPrincipalHistoryPage({ ...input, page });
  }
  // A state whose signature cannot be checked refuses the page before any
  // signature's mathematics runs.
  if (walked.status === "unsigned") {
    return throwCoreRefusal(walked.refusal);
  }
  // The first signature that does not hold refuses the page; a refusal the
  // core reached behind the signatures is read only once all of them hold.
  const outcome: KeyingOutcome<VerifiedPrincipalHistoryPage> =
    walked.status === "accepted"
      ? { case: "value", value: walked.page }
      : { case: "refusal", value: walked.refusal };
  return settleKeyingOutcome(
    walked.obligations,
    outcome,
    dischargePrincipalPolicySignatures,
  );
}
