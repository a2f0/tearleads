import {
  isContainerCarriedRekeyLimitFailure,
  isOrganizationTwoFactorRefusal,
  isVanishedContainerFailure,
} from "../../../data/containers/shared/mutationFailures";
import {
  classifySyncSubmitRefusal,
  type SyncRefusalCode,
} from "../../../data/sync/syncAttention";
import type { DocumentLinkSetMutationFailure } from "../../documents";

/**
 * What a queued document move learned from its remote link/unlink attempts.
 * Every failure handed to the move's `onFailure` folds into this state; the
 * verdict (`pending`, `blocked`, `denied`) is read off it afterwards.
 */
export interface DocumentMoveFailureState {
  current: DocumentLinkSetMutationFailure | null;
  /**
   * The server refused a link because the organization reached its structural
   * carried-rekey cap (`container_carried_rekey_limit_reached`, 409). Parks
   * the intent out of routine replays with a distinct message until a later
   * launch or manual retry once carry capacity frees up.
   */
  sawCarriedRekeyLimit: boolean;
  /**
   * A 403 anywhere in the pass parks the intent as denied (row 7), except an
   * organization's refusal of a session without a second factor: that move
   * stays pending until the session passes one.
   */
  sawPermissionDenial: boolean;
  /**
   * The server proved a cited container no longer exists (coded projection
   * 404 or coded commit 409 `container_unavailable`). Retrying the SAME
   * request can never succeed — but the cited container may be a stale
   * ancestor in a cached path, so the verdict triggers a projection refresh
   * (documentMoveVanishedRefresh) before the intent parks terminally.
   */
  sawVanishedContainer: boolean;
}

export function createDocumentMoveFailureState(): DocumentMoveFailureState {
  return {
    current: null,
    sawCarriedRekeyLimit: false,
    sawPermissionDenial: false,
    sawVanishedContainer: false,
  };
}

export function recordDocumentMoveFailure(
  state: DocumentMoveFailureState,
  failure: DocumentLinkSetMutationFailure,
): void {
  state.current = failure;
  state.sawCarriedRekeyLimit =
    state.sawCarriedRekeyLimit || isContainerCarriedRekeyLimitFailure(failure);
  state.sawPermissionDenial =
    state.sawPermissionDenial ||
    (failure.status === 403 && !isOrganizationTwoFactorRefusal(failure));
  state.sawVanishedContainer =
    state.sawVanishedContainer || isVanishedContainerFailure(failure);
}

export function classifyDocumentMoveFailure(
  state: DocumentMoveFailureState,
  options: {
    readonly partial?: boolean | undefined;
    readonly unavailable?: boolean | undefined;
  } = {},
): SyncRefusalCode {
  if (options.unavailable) return "destination_deleted";
  if (options.partial) return "move_partially_applied";
  if (state.sawCarriedRekeyLimit) return "carried_rekey_limit_reached";
  if (state.sawPermissionDenial) return "move_access_denied";
  if (state.current && isOrganizationTwoFactorRefusal(state.current)) {
    return "two_factor_required";
  }
  if (state.current) return classifySyncSubmitRefusal(state.current);
  return "server_rejected";
}

/**
 * The queue-facing description of a failed remote move. The stable prefixes
 * are kept so existing consumers keep matching; the captured detail appends
 * the HTTP status when one was seen, so a revoked permission (403) reads
 * differently from an offline blip.
 */
export function describeRejectedDocumentMove(
  state: DocumentMoveFailureState,
): string {
  const prefix = state.sawVanishedContainer
    ? "Remote document move cites a container deleted on the server"
    : state.sawCarriedRekeyLimit
      ? "Remote document move reached the organization carried-rekey limit"
      : "Remote document move was rejected or unavailable";
  const failure = state.current;
  if (!failure) {
    return prefix;
  }
  const detail =
    failure.status === null
      ? failure.message
      : `${failure.message} (${failure.status})`;
  return `${prefix}: ${detail}`;
}
