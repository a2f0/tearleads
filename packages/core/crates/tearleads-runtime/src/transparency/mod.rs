use serde_json::Value;
use tearleads_client::ports::HttpResponse;
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};
use tearleads_engine::sync::SyncError;

pub(crate) mod sync_transparency;
#[cfg(test)]
pub(crate) mod tests_proto_transparency;
#[cfg(test)]
mod tests_transparency_tape_and_followup;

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
