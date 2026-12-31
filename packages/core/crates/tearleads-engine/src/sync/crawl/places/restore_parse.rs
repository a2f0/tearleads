//! Wire-boundary parsers for container lane watermarks, batched restoration
//! responses, and restored container leaf/group extraction.

use serde_json::{Map, Value};
use tearleads_client::ports::HttpResponse;
use tearleads_core::canonical::StringSet;

use crate::sync::SyncError;
use crate::sync::crawl::container_restorations::container_restore_answer::Queried;
use crate::sync::crawl::containers_types::SyncWatermarkWire;
use crate::sync::proj::projections_bundle_parse::parse_batch_failure;
use crate::sync::proj::projections_citations::ProjectionBatchFailure;
use crate::sync::runner::executor_principal_signers::{
    ReferencedGroupTarget, collect_bundle_group_refs,
};

/// Parses an optional `{ id, updatedAt }` lane watermark object from a wire page.
///
/// # Errors
/// Returns [`SyncError::Protocol`] if a non-null watermark omits `id` or `updatedAt`.
#[inline(never)]
pub(crate) fn parse_watermark_opt(
    val: Option<&Value>,
    label: &str,
) -> Result<Option<SyncWatermarkWire>, SyncError> {
    match val {
        None | Some(Value::Null) => Ok(None),
        Some(v) => {
            let id = v
                .get("id")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| SyncError::Protocol(format!("{label} watermark missing id")))?
                .to_owned();
            let updated_at = v
                .get("updatedAt")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| SyncError::Protocol(format!("{label} watermark missing updatedAt")))?
                .to_owned();
            Ok(Some(SyncWatermarkWire { id, updated_at }))
        }
    }
}

/// The part of `answer` about `id`, as the answer to a query for that one alone.
///
/// # Errors
/// Returns the server's refusal of it as [`SyncError::HttpStatus`], and
/// [`SyncError::Protocol`] if the answer does not say one thing about it.
#[inline(never)]
pub(in crate::sync) fn answer_about(
    answer: &Value,
    queried: Queried,
    id: &str,
) -> Result<HttpResponse, SyncError> {
    let field = queried.id_field();
    let mut items = answer
        .get("results")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(|item| item.get(field).and_then(Value::as_str) == Some(id));
    let (Some(item), None) = (items.next(), items.next()) else {
        return Err(SyncError::protocol(
            "the answer does not name what was asked for exactly once",
        ));
    };
    if let Some(failure) = item.get("failure") {
        let ProjectionBatchFailure {
            status,
            code,
            error,
        } = parse_batch_failure(failure, "projection")?;
        return Err(SyncError::http_status(status, code, error, None, None));
    }
    let body = serde_json::to_vec(&Value::Object(part_of(answer, item)))
        .map_err(|err| SyncError::Protocol(format!("part of a projection answer: {err}")))?;
    Ok(HttpResponse {
        status: 200,
        headers: Vec::new(),
        body,
    })
}

/// `answer` with `item` as its only result and only the bundles that it names.
fn part_of(answer: &Value, item: &Value) -> Map<String, Value> {
    let mut named = StringSet::new();
    collect_strings(item, &mut named);
    let mut part = Map::new();
    for (field, value) in answer.as_object().into_iter().flatten() {
        let own = match (field.as_str(), value) {
            ("results", _) => Value::Array(vec![item.clone()]),
            // The query sent no knownCitations, so the omitted hashes of another
            // one must not reach this part.
            ("omittedBundles", Value::Array(_)) => Value::Array(Vec::new()),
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

fn collect_strings(value: &Value, found: &mut StringSet) {
    match value {
        Value::String(text) => {
            let _ = found.insert_str(text);
        }
        Value::Array(items) => items.iter().for_each(|item| collect_strings(item, found)),
        Value::Object(fields) => fields
            .values()
            .for_each(|field| collect_strings(field, found)),
        _ => {}
    }
}

/// Borrowed leaf-state fields decoded from a container projection during
/// restoration verdict checks. Does not imply signature verification on its own.
#[cfg_attr(test, derive(Debug, PartialEq, Eq))]
#[derive(Clone, Copy)]
pub(in crate::sync) struct ParsedRestoredFolderLeaf<'a> {
    pub(in crate::sync) container_id: Option<&'a str>,
    pub(in crate::sync) organization_id: Option<&'a str>,
    pub(in crate::sync) parent_id: Option<&'a str>,
    pub(in crate::sync) metadata_document_id: Option<&'a str>,
    pub(in crate::sync) system_slot: Option<&'a str>,
}

/// Decoded container projection for restoration checks, pairing extracted leaf
/// fields with a borrowed reference to the underlying JSON value required by
/// `tearleads-core` path access resolution.
#[derive(Clone, Copy)]
pub(in crate::sync) struct ParsedRestoredFolder<'a> {
    pub(in crate::sync) leaf: ParsedRestoredFolderLeaf<'a>,
    raw: &'a Value,
}

impl<'a> ParsedRestoredFolder<'a> {
    #[must_use]
    pub(in crate::sync) const fn raw(self) -> &'a Value {
        self.raw
    }
}

/// Extracts leaf container fields from a container projection.
///
/// # Errors
/// Returns [`SyncError::Protocol`] if the projection has no leaf `state`.
#[inline(never)]
pub(in crate::sync) fn parse_restored_folder(
    projection: &Value,
) -> Result<ParsedRestoredFolder<'_>, SyncError> {
    let state = projection
        .get("path")
        .and_then(Value::as_array)
        .and_then(|path| path.last())
        .and_then(|bundle| bundle.get("state"))
        .ok_or_else(|| SyncError::protocol("verified folder has no state"))?;
    let signed = |name| state.get(name).and_then(Value::as_str);
    Ok(ParsedRestoredFolder {
        leaf: ParsedRestoredFolderLeaf {
            container_id: signed("containerId"),
            organization_id: signed("organizationId"),
            parent_id: signed("parentContainerId"),
            metadata_document_id: signed("metadataDocumentId"),
            system_slot: signed("systemSlot"),
        },
        raw: projection,
    })
}

/// Collects every referenced group principal target along `projection.path`.
#[inline(never)]
pub(in crate::sync) fn parse_path_group_refs(projection: &Value) -> Vec<ReferencedGroupTarget> {
    let mut cited = Vec::new();
    for bundle in projection
        .get("path")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        collect_bundle_group_refs(
            crate::sync::runner::parse::ServedManifestBundleRef::from_wire(bundle),
            &mut cited,
        );
    }
    cited
}
