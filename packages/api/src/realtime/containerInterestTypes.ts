/**
 * Maximum ancestor-path container rows examined by one authorization query
 * (`SUM(depth + 1)` across admitted roots), and the matching cumulative
 * per-socket budget across incremental declarations so a single `revalidate()`
 * pass can verify every installed root. Keeps worst-case work bounded even
 * when a socket declares many deeply nested direct grants.
 */
export const MAX_PATH_CONTAINERS_PER_AUTHORIZATION = 1_024;

export interface VerifiedContainerInterest {
  readonly containerId: string;
  readonly pathContainerIds: readonly string[];
  readonly principalKeys: readonly string[];
}

export type AuthorizeContainerAccess = (
  userId: string,
  containerIds: string[],
) => Promise<VerifiedContainerInterest[]>;

export function principalInterestKey(principal: {
  principalType: string;
  principalId: string;
}): string {
  return `principal:${principal.principalType}:${principal.principalId}`;
}
