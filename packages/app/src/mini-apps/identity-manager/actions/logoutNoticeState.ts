export type LogoutNoticeState =
  | { readonly status: "none" }
  | {
      readonly fingerprint: string | null;
      readonly message: string;
      readonly samePostLogout: () => boolean;
      readonly status: "revoke-unconfirmed";
    };

export type LogoutNoticeEvent =
  | { readonly type: "logout-started" }
  | {
      readonly fingerprint: string | null;
      readonly message: string;
      readonly samePostLogout: () => boolean;
      readonly type: "revoke-unconfirmed";
    }
  | { readonly type: "signed-in" }
  | { readonly fingerprint: string | null; readonly type: "identity-changed" };

export const INITIAL_LOGOUT_NOTICE_STATE: LogoutNoticeState = {
  status: "none",
};

export function transitionLogoutNotice(
  state: LogoutNoticeState,
  event: LogoutNoticeEvent,
): LogoutNoticeState {
  if (event.type === "revoke-unconfirmed") {
    return {
      fingerprint: event.fingerprint,
      message: event.message,
      samePostLogout: event.samePostLogout,
      status: "revoke-unconfirmed",
    };
  }
  if (
    event.type === "identity-changed" &&
    state.status === "revoke-unconfirmed" &&
    state.fingerprint === event.fingerprint
  ) {
    return state;
  }
  return state.status === "none" ? state : INITIAL_LOGOUT_NOTICE_STATE;
}
