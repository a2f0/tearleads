#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_engine::sync::auth::AuthenticatedSession;
use tearleads_engine::sync::http::SessionContext;

use crate::auth::commands_remote_auth_scratch::AuthSessionTransition;
use crate::auth::session_renewal::{
    CompletedRenewal, RenewalFailure, SessionEvent, SessionStanding, transition_session_standing,
};

const NEW_TOKEN: &str = "new-session-token-0123456789abcdef";

#[test]
fn repeated_refusals_back_off_and_unclear_failures_are_bounded() {
    let refused = |now_ms| SessionEvent::Refused { now_ms };
    let fresh = SessionStanding::Usable { last_renewal: None };
    let first = transition_session_standing(fresh, refused(100));
    assert_eq!(
        first,
        SessionStanding::Due {
            attempt: 0,
            at_ms: 100
        }
    );

    let renewed = SessionStanding::Usable {
        last_renewal: Some(CompletedRenewal::new(1_000, 2, 7)),
    };
    assert_eq!(
        transition_session_standing(renewed, refused(2_000)),
        SessionStanding::Due {
            attempt: 3,
            at_ms: 10_000
        }
    );
    assert_eq!(
        transition_session_standing(renewed, refused(61_000)),
        SessionStanding::Due {
            attempt: 0,
            at_ms: 61_000
        }
    );

    let mut state = first;
    let mut attempts = 0;
    while state != SessionStanding::HostSignInRequired {
        state = transition_session_standing(state, SessionEvent::Started { workflow_id: 1 });
        state = transition_session_standing(
            state,
            SessionEvent::Failed {
                failure: RenewalFailure::Unclear,
                now_ms: 0,
            },
        );
        attempts += 1;
        assert!(attempts <= 3);
    }
    assert_eq!(attempts, 3);
    assert_eq!(transition_session_standing(state, refused(5)), state);
}

#[test]
fn every_installed_sign_in_keeps_its_trusted_device_token() {
    let kept = |issued: Option<&str>, presented: Option<&str>| {
        let authed = AuthenticatedSession {
            session: SessionContext {
                user_id: "u-1".to_owned(),
                token: NEW_TOKEN.to_owned(),
                issued_at_ms: 1,
                login_ws_ticket: None,
            },
            organization_id: None,
            root_container_id: None,
            is_root: false,
            two_factor_device_token: issued.map(str::to_owned),
            user_device_head_version: None,
            user_device_head_state_hash: None,
        };
        match AuthSessionTransition::install(&authed, presented) {
            AuthSessionTransition::Install {
                two_factor_device_token,
                ..
            } => two_factor_device_token.map(|token| token.to_string()),
            _ => unreachable!("install always installs"),
        }
    };
    assert_eq!(
        kept(Some("issued"), Some("presented")).as_deref(),
        Some("issued")
    );
    assert_eq!(kept(None, Some("presented")).as_deref(), Some("presented"));
    assert_eq!(kept(None, None), None);
}

#[test]
fn retry_now_clears_due_renewal_wait_keeping_attempt() {
    let due = transition_session_standing(
        transition_session_standing(
            SessionStanding::Usable { last_renewal: None },
            SessionEvent::Refused { now_ms: 10 },
        ),
        SessionEvent::Failed {
            failure: RenewalFailure::Temporary,
            now_ms: 10,
        },
    );
    assert_eq!(
        due,
        SessionStanding::Due {
            attempt: 1,
            at_ms: 2_010
        }
    );
    assert_eq!(
        transition_session_standing(due, SessionEvent::RetryNow),
        SessionStanding::Due {
            attempt: 1,
            at_ms: 0
        }
    );
    assert_eq!(
        transition_session_standing(SessionStanding::HostSignInRequired, SessionEvent::RetryNow),
        SessionStanding::HostSignInRequired
    );
}

#[test]
fn captive_portal_html_and_redirects_classify_as_temporary_renewal_failures() {
    use crate::auth::session_renewal::classify_renewal_failure;
    use tearleads_client::ports::{HttpHeader, HttpResponse};

    let portal = HttpResponse {
        status: 200,
        headers: vec![HttpHeader {
            name: "Content-Type".to_owned(),
            value: "text/html; charset=utf-8".to_owned(),
        }],
        body: b"<html>Sign in to Wi-Fi</html>".to_vec(),
    };
    assert_eq!(
        classify_renewal_failure(&Ok(portal)),
        RenewalFailure::Temporary
    );

    let redirect = HttpResponse {
        status: 302,
        headers: vec![],
        body: Vec::new(),
    };
    assert_eq!(
        classify_renewal_failure(&Ok(redirect)),
        RenewalFailure::Temporary
    );

    // Non-JSON 403/404 (e.g. WAF HTML 403 or plain-text 404) stays Final so
    // renewal hands off to host sign-in rather than looping forever.
    for status in [403_u16, 404] {
        let refused_html = HttpResponse {
            status,
            headers: vec![HttpHeader {
                name: "Content-Type".to_owned(),
                value: "text/html".to_owned(),
            }],
            body: b"<html>denied</html>".to_vec(),
        };
        assert_eq!(
            classify_renewal_failure(&Ok(refused_html)),
            RenewalFailure::Final
        );
    }

    // Even repeated portal failures past MAX_UNCLEAR_ATTEMPTS stay Due (Temporary),
    // never escalating to HostSignInRequired.
    let mut state = transition_session_standing(
        SessionStanding::Usable { last_renewal: None },
        SessionEvent::Refused { now_ms: 10 },
    );
    for tick in 0..5_u64 {
        state = transition_session_standing(state, SessionEvent::RetryNow);
        state = transition_session_standing(
            state,
            SessionEvent::Failed {
                failure: RenewalFailure::Temporary,
                now_ms: 10 + tick,
            },
        );
        assert!(matches!(state, SessionStanding::Due { .. }), "{state:?}");
    }
}
