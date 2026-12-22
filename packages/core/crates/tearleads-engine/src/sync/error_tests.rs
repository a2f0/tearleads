//! How failed requests are classified.

use super::*;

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
    assert!(matches!(expired, SyncError::HttpStatus { status: 401, .. }));

    let two_factor = classify_http_error(&resp(
        401,
        Some("application/json"),
        br#"{"code":"two_factor_required","error":"2FA code needed"}"#,
    ));
    assert!(!two_factor.is_transient_failure());
    assert!(matches!(two_factor, SyncError::TwoFactorRequired { .. }));
}

#[test]
fn classify_sync_error_handles_transient_and_refusal_variants() {
    use crate::sync::coordinator::classify_sync_error;
    use tearleads_client::sync::attention::SyncRefusalCode;

    let http = |status: u16, code: Option<&str>| SyncError::HttpStatus {
        status,
        code: code.map(str::to_owned),
        message: format!("HTTP {status}"),
        retry_after_ms: None,
        body: None,
    };
    for status in [401, 408, 429, 500, 502, 503, 504] {
        assert_eq!(classify_sync_error(&http(status, None)), None);
    }
    assert_eq!(
        classify_sync_error(&SyncError::Port(PortError::Network("drop".to_owned()))),
        None
    );
    assert_eq!(
        classify_sync_error(&SyncError::PreparationExhausted {
            attempts: 4,
            progress_token: None,
            retry_after_ms: None,
        }),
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
        classify_sync_error(&SyncError::TwoFactorRequired {
            code: "two_factor_required".to_owned(),
            message: "2FA".to_owned(),
            retry_after_ms: None,
        }),
        Some(SyncRefusalCode::TwoFactorRequired)
    );
    #[cfg(feature = "billing")]
    assert_eq!(
        classify_sync_error(&SyncError::PaymentRequired {
            organization_id: Some("org-1".to_owned()),
            message: "billing paused".to_owned(),
        }),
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
