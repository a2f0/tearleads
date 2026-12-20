//! Takes the answer to a query for many folders apart.
//!
//! What the server says about one folder must not decide about another, so each
//! one is verified from its own part, as if it had been asked for alone.

use std::collections::BTreeSet;

use serde_json::{Map, Value};
use tearleads_client::ports::HttpResponse;

use crate::sync::SyncError;
use crate::sync::projections_citations::{ProjectionBatchFailure, parse_batch_failure};

/// The part of `answer` about `container_id`, as the answer to a query for that
/// folder alone.
///
/// # Errors
/// Returns the server's refusal of the folder as [`SyncError::HttpStatus`], and
/// [`SyncError::Protocol`] if the answer does not say one thing about it.
pub(in crate::sync) fn answer_about(
    answer: &Value,
    container_id: &str,
) -> Result<HttpResponse, SyncError> {
    let mut items = answer
        .get("results")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(|item| item.get("containerId").and_then(Value::as_str) == Some(container_id));
    let (Some(item), None) = (items.next(), items.next()) else {
        return Err(SyncError::protocol(
            "the answer does not name the folder exactly once",
        ));
    };
    if let Some(failure) = item.get("failure") {
        let ProjectionBatchFailure {
            status,
            code,
            error,
        } = parse_batch_failure(failure, "container projection")?;
        return Err(SyncError::HttpStatus {
            status,
            code,
            message: error,
            retry_after_ms: None,
            body: None,
        });
    }
    let body = serde_json::to_vec(&Value::Object(part_of(answer, item)))
        .map_err(|err| SyncError::Protocol(format!("part of a folder answer: {err}")))?;
    Ok(HttpResponse {
        status: 200,
        headers: Vec::new(),
        body,
    })
}

/// Why a folder stays owed.
#[derive(Debug, Clone)]
pub(in crate::sync) struct Failure {
    pub(in crate::sync) why: String,
    pub(in crate::sync) kind: FailureKind,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(in crate::sync) enum FailureKind {
    /// It may pass by itself, so it costs the folder no try.
    Temporary,
    /// The server refused what was asked for (`403`, `404`).
    Refused,
    /// The answer does not hold.
    Wrong,
}

impl Failure {
    /// Another operation overtook the read twice.
    pub(in crate::sync) fn overtaken() -> Self {
        Self {
            why: "the folder changed twice while it was read".to_owned(),
            kind: FailureKind::Temporary,
        }
    }

    pub(in crate::sync) fn of(err: &SyncError) -> Self {
        let kind = match err {
            SyncError::HttpStatus {
                status: 403 | 404, ..
            } => FailureKind::Refused,
            _ if err.is_transient_failure() => FailureKind::Temporary,
            _ => FailureKind::Wrong,
        };
        let why = err.to_string();
        Self { why, kind }
    }
}

/// What a request to `url` reads, whichever page or earlier key of it.
pub(in crate::sync) fn subject_of(url: &str) -> &str {
    let path = url.split_once('?').map_or(url, |(path, _)| path);
    path.strip_suffix("/member-envelopes").unwrap_or(path)
}

/// `answer` with `item` as its only result and only the bundles that it names.
fn part_of(answer: &Value, item: &Value) -> Map<String, Value> {
    let mut named = BTreeSet::new();
    collect_strings(item, &mut named);
    let mut part = Map::new();
    for (field, value) in answer.as_object().into_iter().flatten() {
        let own = match (field.as_str(), value) {
            ("results", _) => Value::Array(vec![item.clone()]),
            ("bundles", Value::Object(bundles)) => {
                let mut own = Map::new();
                for (hash, bundle) in bundles {
                    if named.contains(hash.as_str()) {
                        let _ = own.insert(hash.clone(), bundle.clone());
                    }
                }
                Value::Object(own)
            }
            _ => value.clone(),
        };
        let _ = part.insert(field.clone(), own);
    }
    part
}

fn collect_strings<'a>(value: &'a Value, found: &mut BTreeSet<&'a str>) {
    match value {
        Value::String(text) => {
            let _ = found.insert(text);
        }
        Value::Array(items) => items.iter().for_each(|item| collect_strings(item, found)),
        Value::Object(fields) => fields
            .values()
            .for_each(|field| collect_strings(field, found)),
        _ => {}
    }
}
