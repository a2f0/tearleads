import { PairingSessionEventKind, PairingSessionStatus } from "@tearleads/core";
import type { UserDeviceKeys } from "@tearleads/crypto";
import { getRustSubsystemsClient } from "../../data/shared/rustClient";
import type { PollDevicePairingOutcome } from "./devicePairingTypes";

export interface ApprovedPairingPayload {
  readonly headStateHash: string;
  readonly rootRecoveryPublicKey: Uint8Array;
  readonly rootSigningFingerprint: string;
  readonly rootSigningPublicKey: Uint8Array;
  readonly userId: string;
}

export type PairingSessionState =
  | { readonly status: "pending" }
  | {
      readonly approved: ApprovedPairingPayload;
      readonly status: "approved";
    }
  | {
      readonly approved: ApprovedPairingPayload;
      readonly cancelRequested: boolean;
      readonly status: "finishing";
    };

export interface InternalPairingSession {
  readonly deviceKeys: UserDeviceKeys;
  readonly expiresAt: string;
  readonly pairingId: string;
  readonly pairingNonceHex: string;
  readonly statusToken: string;
  state: PairingSessionState;
}

export type PairingSessionEvent =
  | { readonly approved: ApprovedPairingPayload; readonly type: "approve" }
  | { readonly type: "begin_finish" }
  | { readonly type: "finish_failed" }
  | { readonly type: "request_cancel" };

function toProtoStatus(state: PairingSessionState): PairingSessionStatus {
  switch (state.status) {
    case "pending":
      return PairingSessionStatus.PENDING;
    case "approved":
      return PairingSessionStatus.APPROVED;
    case "finishing":
      return PairingSessionStatus.FINISHING;
  }
}

function toProtoEvent(event: PairingSessionEvent): PairingSessionEventKind {
  switch (event.type) {
    case "approve":
      return PairingSessionEventKind.APPROVE;
    case "begin_finish":
      return PairingSessionEventKind.BEGIN_FINISH;
    case "finish_failed":
      return PairingSessionEventKind.FINISH_FAILED;
    case "request_cancel":
      return PairingSessionEventKind.REQUEST_CANCEL;
  }
}

function resolveApprovedPayload(
  useEventApproved: boolean,
  state: PairingSessionState,
  event: PairingSessionEvent,
): ApprovedPairingPayload {
  if (useEventApproved && event.type === "approve") return event.approved;
  if (state.status !== "pending") return state.approved;
  throw new Error("@tearleads/core transitioned to approved without payload");
}

/**
 * Pure state transition for one active device-pairing session (`tearleads-client`).
 */
export function transitionPairingSessionState(
  state: PairingSessionState,
  event: PairingSessionEvent,
): PairingSessionState {
  const response = getRustSubsystemsClient().transitionPairingSession({
    cancelRequested:
      state.status === "finishing" ? state.cancelRequested : false,
    eventKind: toProtoEvent(event),
    status: toProtoStatus(state),
  });
  if (!response.changed) return state;
  switch (response.status) {
    case PairingSessionStatus.PENDING:
      return { status: "pending" };
    case PairingSessionStatus.APPROVED:
      return {
        approved: resolveApprovedPayload(
          response.useEventApproved,
          state,
          event,
        ),
        status: "approved",
      };
    case PairingSessionStatus.FINISHING:
      return {
        approved: resolveApprovedPayload(
          response.useEventApproved,
          state,
          event,
        ),
        cancelRequested: response.cancelRequested,
        status: "finishing",
      };
    default:
      throw new Error(
        `@tearleads/core returned unexpected PairingSessionStatus: ${String(response.status)}`,
      );
  }
}

export function wipePairingSession(entry: InternalPairingSession): void {
  entry.deviceKeys.signingKeyPair.signingPrivateKey.fill(0);
  entry.deviceKeys.encapsulationKeyPair.secretKey.fill(0);
}

export function pruneExpiredSessions(
  sessions: Map<string, InternalPairingSession>,
): void {
  const now = Date.now();
  for (const [pairingId, entry] of sessions) {
    if (entry.state.status === "finishing") continue;
    const expiresAtMs = Date.parse(entry.expiresAt);
    if (!Number.isFinite(expiresAtMs) || expiresAtMs <= now) {
      wipePairingSession(entry);
      sessions.delete(pairingId);
    }
  }
}

export function pollResultForNonPendingState(
  sessions: Map<string, InternalPairingSession>,
  pairingId: string,
  entry: InternalPairingSession,
): PollDevicePairingOutcome | null {
  if (sessions.get(pairingId) !== entry) return { status: "expired" };
  if (entry.state.status !== "pending") {
    return {
      signingFingerprint: entry.state.approved.rootSigningFingerprint,
      status: "approved",
      userId: entry.state.approved.userId,
    };
  }
  return null;
}
