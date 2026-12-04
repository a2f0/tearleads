import type { UserDeviceKeys } from "@tearleads/crypto";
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

/**
 * Pure state transition for one active device-pairing session.
 *
 * Only `pending` may move to `approved`, so a late poll completing after
 * `begin_finish` can never overwrite `finishing` or drop `cancelRequested`.
 */
export function transitionPairingSessionState(
  state: PairingSessionState,
  event: PairingSessionEvent,
): PairingSessionState {
  switch (event.type) {
    case "approve":
      return state.status === "pending"
        ? { approved: event.approved, status: "approved" }
        : state;
    case "begin_finish":
      return state.status === "approved"
        ? {
            approved: state.approved,
            cancelRequested: false,
            status: "finishing",
          }
        : state;
    case "finish_failed":
      return state.status === "finishing"
        ? { approved: state.approved, status: "approved" }
        : state;
    case "request_cancel":
      return state.status === "finishing"
        ? { ...state, cancelRequested: true }
        : state;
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
