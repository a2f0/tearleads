import {
  differingPinFields,
  provenanceRank,
  type TrustedUserIdentityPin,
} from "../persistence/identity/trustedUserIdentityPinModel";
import { createExecSqlTableReadCache } from "../sqlite/readCache/execSqlTableReadCache";
import type { ExecSql } from "../sqlite/sqlSchema";

const pinCache = createExecSqlTableReadCache<TrustedUserIdentityPin>(
  "trusted_user_identity_pins",
  512,
);

function pinCacheKey(identityTrustDomain: string, userId: string): string {
  return JSON.stringify([identityTrustDomain, userId]);
}

export function trustedIdentityPinReadEpoch(execSql: ExecSql): number | null {
  return pinCache.epoch(execSql);
}

/** Only committed positive pins are cached; misses always consult SQLite. */
export function readCachedTrustedIdentityPin(
  execSql: ExecSql,
  identityTrustDomain: string,
  userId: string,
): TrustedUserIdentityPin | null {
  const lookup = pinCache.get(
    execSql,
    pinCacheKey(identityTrustDomain, userId),
  );
  return lookup.hit ? { ...lookup.value } : null;
}

export function cacheCommittedTrustedIdentityPin(
  execSql: ExecSql,
  epoch: number | null,
  pin: TrustedUserIdentityPin,
): void {
  pinCache.set(
    execSql,
    epoch,
    pinCacheKey(pin.identityTrustDomain, pin.userId),
    { ...pin },
  );
}

/**
 * True only when every candidate pin already matches a confirmed committed pin
 * in the connection's current epoch with equal or higher stored provenance.
 */
export function allCandidatesMatchCachedPins(
  execSql: ExecSql,
  candidates: readonly TrustedUserIdentityPin[],
): boolean {
  if (candidates.length === 0) return true;
  for (const candidate of candidates) {
    const cached = readCachedTrustedIdentityPin(
      execSql,
      candidate.identityTrustDomain,
      candidate.userId,
    );
    if (!cached) return false;
    if (differingPinFields(cached, candidate).length > 0) return false;
    if (
      provenanceRank[candidate.provenance] > provenanceRank[cached.provenance]
    )
      return false;
  }
  return true;
}
