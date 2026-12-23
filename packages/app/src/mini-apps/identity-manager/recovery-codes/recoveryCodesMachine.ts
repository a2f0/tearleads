/**
 * New recovery codes the person has not yet confirmed as saved. The server
 * tells codes only once, so they outlive the panel and the session that asked
 * for them, but never the identity they belong to.
 *
 * `change` is the newest answered request that replaced or voided the codes.
 * Requests are numbered as they start, so a late answer to an older one never
 * brings back codes that no longer work.
 */
export type RecoveryCodesState =
  | { readonly change: number; readonly status: "none" }
  | {
      readonly change: number;
      readonly fingerprint: string;
      readonly recoveryCodes: readonly string[];
      readonly status: "unsaved";
    };

export type RecoveryCodesEvent =
  | {
      readonly change: number;
      readonly fingerprint: string;
      readonly recoveryCodes: readonly string[];
      readonly type: "issued";
    }
  /** Two-factor was turned off, and its codes with it. */
  | { readonly change: number; readonly type: "voided" }
  /** The person saved the codes of this change. */
  | { readonly change: number; readonly type: "saved" }
  /** Switching, locking, or destroying; the last two leave no identity. */
  | { readonly fingerprint: string | null; readonly type: "identity-changed" };

export const INITIAL_RECOVERY_CODES_STATE: RecoveryCodesState = {
  change: 0,
  status: "none",
};

export function transitionRecoveryCodes(
  state: RecoveryCodesState,
  event: RecoveryCodesEvent,
): RecoveryCodesState {
  switch (event.type) {
    case "issued":
      return event.change > state.change
        ? {
            change: event.change,
            fingerprint: event.fingerprint,
            recoveryCodes: event.recoveryCodes,
            status: "unsaved",
          }
        : state;
    case "voided":
      return event.change > state.change
        ? { change: event.change, status: "none" }
        : state;
    case "saved":
      return state.status === "unsaved" && event.change === state.change
        ? { change: state.change, status: "none" }
        : state;
    case "identity-changed":
      return state.status === "unsaved" &&
        event.fingerprint !== state.fingerprint
        ? { change: state.change, status: "none" }
        : state;
  }
}
