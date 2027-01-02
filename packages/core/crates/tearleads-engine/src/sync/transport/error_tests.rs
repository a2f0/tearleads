//! How failed requests are classified.

use super::*;
use tearleads_client::ports::{HttpHeader, HttpResponse};

fn resp(status: u16, content_type: Option<&str>, body: &[u8]) -> HttpResponse {
    HttpResponse {
        status,
        headers: content_type
            .map(|value| {
                vec![HttpHeader {
                    name: "Content-Type".to_owned(),
                    value: value.to_owned(),
                }]
            })
            .unwrap_or_default(),
        body: body.to_vec(),
    }
}

#[test]
fn captive_portal_html_and_redirects_classify_as_transient_network() {
    let html = resp(200, Some("text/html; charset=utf-8"), b"<html>login</html>");
    let err = parse_json_response_body(&html).unwrap_err();
    assert!(err.is_transport_failure());
    assert!(err.is_transient_failure());

    let redirect = resp(302, Some("text/html"), b"");
    let redirect_err = classify_http_error(&redirect);
    assert!(redirect_err.is_transport_failure());
    assert!(redirect_err.is_transient_failure());
}

#[test]
fn malformed_json_with_json_or_missing_content_type_stays_protocol_error() {
    let broken_json = resp(200, Some("application/json; charset=utf-8"), b"{bad");
    assert!(matches!(
        parse_json_response_body(&broken_json),
        Err(SyncError::Protocol(_))
    ));

    let broken_problem_json = resp(200, Some("application/problem+json"), b"{bad");
    assert!(matches!(
        parse_json_response_body(&broken_problem_json),
        Err(SyncError::Protocol(_))
    ));

    let missing_header = resp(200, None, b"{bad");
    assert!(matches!(
        parse_json_response_body(&missing_header),
        Err(SyncError::Protocol(_))
    ));
}

#[test]
fn unauthorized_401_vs_two_factor_401_classification() {
    let expired = classify_http_error(&resp(
        401,
        Some("application/json"),
        br#"{"error":"expired token"}"#,
    ));
    assert!(expired.is_transient_failure());
    assert!(matches!(expired, SyncError::HttpStatus(http) if http.status == 401));

    let two_factor = classify_http_error(&resp(
        401,
        Some("application/json"),
        br#"{"code":"two_factor_required","error":"2FA code needed"}"#,
    ));
    assert!(!two_factor.is_transient_failure());
    assert!(matches!(two_factor, SyncError::TwoFactorRequired(_)));

    let deleted = classify_http_error(&resp(
        403,
        Some("application/json"),
        br#"{"code":"account_deleted","error":"Account deleted"}"#,
    ));
    assert!(!deleted.is_transient_failure());
    assert!(deleted.is_temporary());
    assert!(matches!(
        deleted,
        SyncError::AccountDeleted(ref msg) if msg == "Account deleted"
    ));
    assert!(!crate::sync::transport::coordinator_types::is_http_access_loss(&deleted));
}

#[test]
fn a_failure_of_the_device_or_the_account_stops_every_request() {
    let account_or_device = [
        SyncError::Port(PortError::Unavailable("database is closed".to_owned())),
        SyncError::Repo(RepoError::InvalidInput("bad row".to_owned())),
        classify_http_error(&resp(
            401,
            Some("application/json"),
            br#"{"code":"two_factor_required","error":"2FA code needed"}"#,
        )),
        SyncError::AccountDeleted("deleted".to_owned()),
        SyncError::AccountSuspended("suspended".to_owned()),
        SyncError::SessionActorChanged(Box::new(SessionActorChangedError {
            expected_user_id: "alice".to_owned(),
            actual_user_id: "bob".to_owned(),
        })),
        SyncError::TransparencyWitnessFreshnessExpired("old witness".to_owned()),
        SyncError::TransparencyFollowupFailed(Box::new(SyncError::protocol("no proof"))),
    ];
    for err in account_or_device {
        assert!(err.blocks_best_effort_followup(), "{err:?}");
        assert!(err.is_temporary(), "{err:?}");
    }

    let false_policy = SyncError::Repo(RepoError::false_group_policy("org", "group"));
    assert!(false_policy.blocks_best_effort_followup());
    assert!(!false_policy.is_temporary());

    for err in [
        SyncError::protocol("bad answer"),
        SyncError::crypto("bad signature"),
    ] {
        assert!(!err.blocks_best_effort_followup(), "{err:?}");
        assert!(!err.is_temporary(), "{err:?}");
    }
}

#[test]
fn classify_sync_error_handles_transient_and_refusal_variants() {
    use crate::sync::coordinator::classify_sync_error;
    use tearleads_client::sync::attention::SyncRefusalCode;

    let http = |status: u16, code: Option<&str>| {
        SyncError::http_status(
            status,
            code.map(str::to_owned),
            format!("HTTP {status}"),
            None,
            None,
        )
    };
    for status in [401, 408, 429, 500, 502, 503, 504] {
        assert_eq!(classify_sync_error(&http(status, None)), None);
    }
    assert_eq!(
        classify_sync_error(&SyncError::Port(PortError::Network("drop".to_owned()))),
        None
    );
    assert_eq!(
        classify_sync_error(&SyncError::Port(PortError::StorageFull(
            "SQLITE_FULL".to_owned()
        ))),
        None
    );
    assert_eq!(
        classify_sync_error(&SyncError::Blob(crate::blobs::BlobError::StorageFull(
            "ENOSPC".to_owned()
        ))),
        None
    );
    assert_eq!(
        classify_sync_error(&SyncError::preparation_exhausted(4, None, None)),
        None
    );
    assert_eq!(
        classify_sync_error(&SyncError::AmbiguousPreparationOutcome(Box::new(http(
            503, None
        )))),
        None
    );
    // The next pass renews the folder's key and goes on.
    assert_eq!(
        classify_sync_error(&SyncError::ContainerKekRepairRequired {
            container_id: "folder-1".to_owned(),
        }),
        None
    );
    assert_eq!(
        classify_sync_error(&SyncError::two_factor_required(
            "two_factor_required".to_owned(),
            "2FA".to_owned(),
            None
        )),
        Some(SyncRefusalCode::TwoFactorRequired)
    );
    #[cfg(feature = "billing")]
    assert_eq!(
        classify_sync_error(&SyncError::payment_required(
            Some("org-1".to_owned()),
            "billing paused".to_owned()
        )),
        Some(SyncRefusalCode::BillingPaused)
    );
    assert_eq!(
        classify_sync_error(&http(403, Some("write_access_denied"))),
        Some(SyncRefusalCode::WriteAccessDenied)
    );
    assert_eq!(
        classify_sync_error(&http(400, None)),
        Some(SyncRefusalCode::ServerRejected)
    );
    assert!(!SyncError::EmptyDeviceChain.is_transient_failure());
    assert!(SyncError::MembersChanged.is_transient_failure());
    assert!(!SyncError::EmptyDeviceChain.is_transport_failure());
    assert!(
        !SyncError::EmptyDeviceChain
            .to_string()
            .starts_with("protocol error:")
    );
}
