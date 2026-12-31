/**
 * A share, link, or move would leave the organization with more non-root
 * structural carry nodes (proper ancestors of directly granted containers plus
 * containers holding multi-linked documents and their proper ancestors) than
 * `MAX_STAGED_CARRIED_REKEYS`, so a later ancestor rotation could not carry
 * them all in one transaction (even via carried-rekey stage promotion). Emitted
 * by container share/move/create-with-grant, document link, and group policy
 * commits. Declared on its own so all three envelopes cite it without importing
 * each other.
 */
export const CONTAINER_CARRIED_REKEY_LIMIT_REACHED_ERROR_CODE =
  "container_carried_rekey_limit_reached";

export type ContainerCarriedRekeyLimitReachedErrorCode =
  typeof CONTAINER_CARRIED_REKEY_LIMIT_REACHED_ERROR_CODE;
