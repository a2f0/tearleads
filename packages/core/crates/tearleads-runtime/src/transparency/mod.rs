use serde_json::Value;
use tearleads_client::ports::{HttpResponse, PortError};
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};
use tearleads_core::transparency::{TransparencyTrustManifest, parse_transparency_trust_manifest};
use tearleads_engine::sync::SyncError;
use tearleads_engine::transparency::TransparencyFollowupMachine;

use crate::sync::sync_effects::PendingHttpOp;

pub(crate) mod freshness_state;
pub(crate) mod sync_transparency;
#[cfg(test)]
mod tests_freshness_status;
#[cfg(test)]
pub(crate) mod tests_proto_transparency;
#[cfg(test)]
mod tests_transparency_tape_and_followup;

/// In-flight follow-up (`GET /transparency/logs/{logId}/proofs/...`) holding
/// `original_op` and `original_response` until proof verification succeeds.
#[derive(Debug)]
pub(crate) struct TransparencyFollowupOpState {
    pub(crate) request_id: u64,
    pub(crate) original_op: Box<PendingHttpOp>,
    pub(crate) original_response: HttpResponse,
    pub(crate) machine: Box<TransparencyFollowupMachine>,
}

/// Outcome of inbound transparency enforcement before `finish_http_op`.
pub(crate) enum InboundTransparencyOutcome {
    /// Verified (or not a transparency-wired route); deliver normally.
    Deliver {
        op: PendingHttpOp,
        response: Result<HttpResponse, PortError>,
    },
    /// Follow-up `/transparency/logs/...` sub-request scheduled; hold delivery.
    FollowupScheduled,
    /// Enforcement failed closed; operation already settled.
    Failed(Option<Value>),
}

pub(super) fn path_and_query_from_url(url: &str) -> &str {
    if let Some((_, rest)) = url.split_once("://") {
        rest.find('/').map_or("/", |idx| &rest[idx..])
    } else {
        url
    }
}

/// Parses an inbound 2xx JSON body for transparency enforcement.
/// Returns `Ok(None)` for `202 principal_history_preparation_pending` (retryable).
pub(super) fn parse_enforced_2xx_body(resp: &HttpResponse) -> Result<Option<Value>, SyncError> {
    let refuse = |code, msg: String| {
        Err(SyncError::TransparencyProofRefused(Box::new(
            KeyingRefusal::verification(code, msg),
        )))
    };
    if resp.body.is_empty() {
        return refuse(
            KeyingVerificationCode::MissingDependency,
            "empty 2xx response on transparency-enforced route omitted transparencyProof"
                .to_owned(),
        );
    }
    let parsed: Value = match serde_json::from_slice(&resp.body) {
        Ok(v) => v,
        Err(err) => {
            return refuse(
                KeyingVerificationCode::InvalidShape,
                format!("transparency-wired response is not valid JSON: {err}"),
            );
        }
    };
    if resp.status == 202 {
        return if parsed.get("code").and_then(Value::as_str)
            == Some("principal_history_preparation_pending")
        {
            Ok(None)
        } else {
            refuse(
                KeyingVerificationCode::InvalidShape,
                "unexpected 202 response on transparency-enforced route".to_owned(),
            )
        };
    }
    Ok(Some(parsed))
}

/// Parses an optional serialized `TransparencyTrustManifest` JSON payload.
pub(crate) fn parse_opt_transparency_manifest(
    raw: Option<&str>,
) -> Result<Option<TransparencyTrustManifest>, (&'static str, String)> {
    let Some(json_str) = raw.filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    let manifest = parse_transparency_trust_manifest(json_str).map_err(|refusal| {
        (
            "invalid_params",
            format!("invalid transparencyTrustManifestJson: {refusal}"),
        )
    })?;
    Ok(Some(manifest))
}

/// Fail-closed refusal when a transparency-classified 2xx response arrives
/// without its captured in-flight verification context.
pub(super) fn missing_flight_refusal() -> SyncError {
    SyncError::TransparencyProofRefused(Box::new(KeyingRefusal::verification(
        KeyingVerificationCode::MissingDependency,
        "transparency in-flight verification context missing for enforced route",
    )))
}
