//! Refusals, and what the real API asks of a request before it looks anything up:
//! the fields that the schema of its body requires.

use serde_json::{Value, json};
use tearleads_client::ports::{HttpMethod, HttpResponse};

use crate::server_http::json_response;

/// A refusal without a code. The real API sends a code only where an app has to
/// tell refusals of one status apart, so a code that it never sends would hide
/// that an app waits for it in vain.
pub(crate) fn refusal(status: u16, error: &str) -> HttpResponse {
    json_response(status, &json!({ "error": error }))
}

/// What a body has to have for `path`. Not every field of the schemas is here,
/// but all that are required at the top.
fn required_fields(path: &str) -> &'static [&'static str] {
    let segments: Vec<&str> = path.trim_start_matches('/').split('/').collect();
    match segments.as_slice() {
        ["auth", "challenge"] => &["fingerprint"],
        ["auth", "verify"] => &["fingerprint", "signature"],
        ["containers", "parent-lanes" | "documents", "query"] => &["lanes"],
        ["documents", "pulls", "query"] => &["items"],
        ["documents", _, "sync"] => &[
            "contentKeyEpoch",
            "expectedLinkSetManifestHash",
            "expectedTargetHash",
            "localVersionVector",
            "outgoingUpdates",
            "supportsPullPagination",
        ],
        ["documents", _, "link" | "unlink"] => &["body", "event"],
        [
            "containers",
            _,
            "move" | "share" | "rekey" | "revoke" | "recite",
        ] => &[
            "body",
            "event",
            "expectedManifestHash",
            "keyEpoch",
            "keyring",
            "predecessorBridge",
            "principalPolicyRefs",
            "wraps",
        ],
        _ => &[],
    }
}

/// `body` with the fields that `path` requires and a test does not care about.
#[cfg(test)]
pub(crate) fn whole_body(path: &str, body: &Value) -> Value {
    let mut whole = body.clone();
    for name in required_fields(path) {
        if whole.get(name).is_none() {
            whole[*name] = match *name {
                "contentKeyEpoch" => json!(1),
                "supportsPullPagination" => json!(true),
                "outgoingUpdates" | "principalPolicyRefs" | "wraps" => json!([]),
                "expectedLinkSetManifestHash" | "expectedTargetHash" => json!("unread"),
                _ => Value::Null,
            };
        }
    }
    whole
}

/// Refuses a body that lacks a field, whoever sends it and whatever it is about.
pub(crate) fn refuse_malformed(
    method: HttpMethod,
    path: &str,
    body: &[u8],
) -> Result<(), HttpResponse> {
    let required = required_fields(path);
    if method != HttpMethod::Post || required.is_empty() {
        return Ok(());
    }
    let body: Value = serde_json::from_slice(body).unwrap_or(Value::Null);
    let has = |name: &&str| match (*name, body.get(*name)) {
        (_, None) => false,
        ("fingerprint" | "signature", Some(text)) => {
            text.as_str().is_some_and(|text| !text.is_empty())
        }
        ("lanes" | "items", Some(list)) => list.as_array().is_some_and(|list| !list.is_empty()),
        _ => true,
    };
    if required.iter().all(has) {
        Ok(())
    } else {
        Err(refusal(400, "Invalid request"))
    }
}
