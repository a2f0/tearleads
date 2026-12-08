import { compareCanonicalStrings } from "../../primitives/canonicalOrdering";
import {
  assertExactKeys,
  readNullableHashString,
  readString,
  throwVerification,
} from "../core/shared";
import type { NormalizedPrincipalPolicyStateChainEntry } from "../principalPolicy/principalPolicyTypes";

/**
 * A signer of an accepted history state, with the identity bundle its
 * predecessor's signed projection committed for it or, with no predecessor
 * listing it (a founder), the bundle its own signed projection commits.
 * Null for a signer in neither: an external authority, whose Admins policy
 * commits it. Callers pin these only once the history reaches its head.
 */
export interface PrincipalHistorySigner {
  readonly userId: string;
  readonly signerDeviceId: string;
  readonly signingKeyFingerprint: string;
  readonly identityBundleFingerprint: string | null;
}

/** Distinct signers a verifier may carry; far above any real group's. */
const PRINCIPAL_HISTORY_SIGNER_LIMIT = 4096;

function signerKey(signer: PrincipalHistorySigner): string {
  return `${signer.userId}\u0000${signer.signerDeviceId}\u0000${signer.signingKeyFingerprint}\u0000${signer.identityBundleFingerprint ?? ""}`;
}

/**
 * The signer record after accepting `entries`: a new map, so a refused page
 * changes nothing. `bundles` holds, for each entry, the identity bundle its
 * verification found its signer committed to.
 */
export function recordAcceptedSigners(
  recorded: ReadonlyMap<string, PrincipalHistorySigner>,
  entries: readonly NormalizedPrincipalPolicyStateChainEntry[],
  bundles: readonly (string | null)[],
): Map<string, PrincipalHistorySigner> {
  if (bundles.length !== entries.length)
    throw new Error("an accepted history page names a bundle for each signer");
  const signers = new Map(recorded);
  for (const [index, entry] of entries.entries()) {
    const {
      signerDeviceId,
      signerUserId: userId,
      signerUserKeyFingerprint,
    } = entry.state;
    const signer = {
      userId,
      signerDeviceId,
      signingKeyFingerprint: signerUserKeyFingerprint,
      identityBundleFingerprint: bundles[index] ?? null,
    };
    signers.set(signerKey(signer), signer);
  }
  if (signers.size > PRINCIPAL_HISTORY_SIGNER_LIMIT)
    throwVerification(
      "invalid_shape",
      "principal history has too many distinct signers",
    );
  return signers;
}

/** Canonically ordered owned copies, for sealed progress and finish(). */
export function captureHistorySigners(
  signers: ReadonlyMap<string, PrincipalHistorySigner>,
): PrincipalHistorySigner[] {
  return [...signers.entries()]
    .sort(([left], [right]) => compareCanonicalStrings(left, right))
    .map(([, signer]) => ({ ...signer }));
}

/** Restore authenticated progress's signers: exact, unique, canonical. */
export function normalizeHistorySigners(
  value: unknown,
): Map<string, PrincipalHistorySigner> {
  if (!Array.isArray(value) || value.length > PRINCIPAL_HISTORY_SIGNER_LIMIT)
    throwVerification("invalid_shape", "invalid saved principal signers");
  const signers = new Map<string, PrincipalHistorySigner>();
  let last: string | null = null;
  for (const item of value) {
    const record = assertExactKeys(
      item,
      [
        "userId",
        "signerDeviceId",
        "signingKeyFingerprint",
        "identityBundleFingerprint",
      ],
      "principal history signer",
    );
    const signer = {
      userId: readString(record, "userId", "principal history signer"),
      signerDeviceId: readString(
        record,
        "signerDeviceId",
        "principal history signer",
      ),
      signingKeyFingerprint: readString(
        record,
        "signingKeyFingerprint",
        "principal history signer",
      ),
      identityBundleFingerprint: readNullableHashString(
        record,
        "identityBundleFingerprint",
        "principal history signer",
      ),
    };
    const key = signerKey(signer);
    if (last !== null && compareCanonicalStrings(last, key) >= 0)
      throwVerification(
        "invalid_shape",
        "saved principal signers are not unique and ordered",
      );
    last = key;
    signers.set(key, signer);
  }
  return signers;
}
