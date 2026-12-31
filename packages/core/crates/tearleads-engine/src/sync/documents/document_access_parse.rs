//! Explicit JSON parsing boundary for verified document/folder access Get Info
//! projections and folder direct-grant lookups.

use serde_json::{Map, Value};
use tearleads_core::canonical::{compare_canonical_strings, sort_stable_by};
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};

use crate::sync::SyncError;
use crate::sync::crawl::places::places_parse::json_array as list;
use crate::sync::documents::document_stale_heal_support::{
    VerifiedHeadMap, collect_verified_container_heads,
};
use crate::sync::mutations::stale_levels::path_states;

const FOLDER_STATE_KEYS: [&str; 4] = [
    "containerId",
    "eventHash",
    "parentContainerId",
    "parentManifestHash",
];
const FOLDER_KEY_STR_KEYS: [&str; 4] = [
    "containerKeyEpochId",
    "keyEpochHash",
    "keyTargetHash",
    "parentContainerKeyEpochId",
];
const FOLDER_COUNT_KEYS: [&str; 5] = [
    "directGrantCount",
    "manifestHistoryCount",
    "recipientTargetCount",
    "referencedPrincipalCount",
    "wrapCount",
];

/// Looks up the direct grant access level for `(subject_type, subject_id)` on
/// the leaf folder state of a verified folder projection.
pub(in crate::sync) fn folder_direct_grant_access<'p>(
    projection: &'p Value,
    subject_type: &str,
    subject_id: &str,
) -> Option<&'p str> {
    let folder = path_states(projection).last()?;
    let mut grants = folder.get("directGrants")?.as_array()?.iter();
    grants.find_map(|grant| {
        let field = |name| grant.get(name).and_then(Value::as_str);
        let is_theirs =
            field("subjectType") == Some(subject_type) && field("subjectId") == Some(subject_id);
        is_theirs.then(|| field("accessLevel"))?
    })
}

#[inline(never)]
fn insert_opt_strs(map: &mut Map<String, Value>, pairs: &[(&str, Option<&str>)]) {
    for &(key, val) in pairs {
        let _ = map.insert(
            key.to_owned(),
            val.map_or(Value::Null, |s| Value::String(s.to_owned())),
        );
    }
}

#[inline(never)]
fn insert_opt_i64(map: &mut Map<String, Value>, key: &str, val: Option<i64>) {
    let _ = map.insert(key.to_owned(), val.map_or(Value::Null, Value::from));
}

#[inline(never)]
fn insert_counts(map: &mut Map<String, Value>, keys: &[&str], counts: &[usize]) {
    for (&key, &count) in keys.iter().zip(counts) {
        let _ = map.insert(key.to_owned(), Value::from(count));
    }
}

/// Borrowed view of one folder level along a verified folder path for Get Info.
pub(in crate::sync) struct FolderAccessLevelView<'a> {
    pub(in crate::sync) manifest_hash: Option<&'a str>,
    pub(in crate::sync) state_vals: [Option<&'a str>; 4],
    pub(in crate::sync) key_epoch: Option<i64>,
    pub(in crate::sync) key_str_vals: [Option<&'a str>; 4],
    pub(in crate::sync) counts: [usize; 5],
}

/// Borrowed view of one direct grant row on a verified folder path.
#[derive(Clone, Copy)]
pub(in crate::sync) struct FolderAccessGrantView<'a> {
    pub(in crate::sync) access_level: Option<&'a str>,
    pub(in crate::sync) subject_id: Option<&'a str>,
    pub(in crate::sync) subject_type: Option<&'a str>,
    pub(in crate::sync) source_container_id: Option<&'a str>,
    pub(in crate::sync) inherited: bool,
}

impl FolderAccessLevelView<'_> {
    #[inline(never)]
    pub(in crate::sync) fn to_json(&self) -> Value {
        let mut level = Map::new();
        for (&key, &val) in FOLDER_STATE_KEYS.iter().zip(&self.state_vals) {
            insert_opt_strs(&mut level, &[(key, val)]);
        }
        insert_opt_i64(&mut level, "containerKeyEpoch", self.key_epoch);
        for (&key, &val) in FOLDER_KEY_STR_KEYS.iter().zip(&self.key_str_vals) {
            insert_opt_strs(&mut level, &[(key, val)]);
        }
        insert_opt_strs(&mut level, &[("manifestHash", self.manifest_hash)]);
        insert_counts(&mut level, &FOLDER_COUNT_KEYS, &self.counts);
        Value::Object(level)
    }
}

impl FolderAccessGrantView<'_> {
    #[inline(never)]
    pub(in crate::sync) fn to_json(self) -> Value {
        let mut row = Map::new();
        insert_opt_strs(
            &mut row,
            &[
                ("accessLevel", self.access_level),
                ("sourceContainerId", self.source_container_id),
                ("subjectId", self.subject_id),
                ("subjectType", self.subject_type),
            ],
        );
        let _ = row.insert("inherited".to_owned(), Value::Bool(self.inherited));
        Value::Object(row)
    }
}

/// Parsed folder Get Info view derived from a verified folder projection.
pub(in crate::sync) struct FolderAccessView<'a> {
    pub(in crate::sync) levels: Vec<FolderAccessLevelView<'a>>,
    pub(in crate::sync) grants: Vec<FolderAccessGrantView<'a>>,
}

fn str_opt<'a>(obj: &'a Value, key: &str) -> Option<&'a str> {
    obj.get(key).and_then(Value::as_str)
}

/// Extracts folder levels and direct grants from a verified folder projection.
#[inline(never)]
pub(in crate::sync) fn parse_folder_access_view(folder: &Value) -> FolderAccessView<'_> {
    let path = list(folder, "path");
    let mut levels = Vec::with_capacity(path.len());
    let mut grants = Vec::new();
    for (index, (bundle, key)) in path.iter().zip(list(folder, "containerKeks")).enumerate() {
        let state = bundle.get("state").unwrap_or(&Value::Null);
        let given = list(state, "directGrants");
        let source_container_id = str_opt(state, "containerId");
        levels.push(FolderAccessLevelView {
            manifest_hash: str_opt(bundle, "manifestHash"),
            state_vals: FOLDER_STATE_KEYS.map(|k| str_opt(state, k)),
            key_epoch: key.get("containerKeyEpoch").and_then(Value::as_i64),
            key_str_vals: FOLDER_KEY_STR_KEYS.map(|k| str_opt(key, k)),
            counts: [
                given.len(),
                list(key, "containerManifestHistory").len(),
                list(key, "recipientTargets").len(),
                list(state, "referencedPrincipalHeads").len(),
                list(key, "wraps").len(),
            ],
        });
        let inherited = index + 1 < path.len();
        for grant in given {
            grants.push(FolderAccessGrantView {
                access_level: str_opt(grant, "accessLevel"),
                subject_id: str_opt(grant, "subjectId"),
                subject_type: str_opt(grant, "subjectType"),
                source_container_id,
                inherited,
            });
        }
    }
    FolderAccessView { levels, grants }
}

/// Returns `true` when `manifest_hash` appears as the current or historical
/// manifest hash of `doc_projection`.
pub(in crate::sync) fn projection_has_document_manifest(
    doc_projection: &Value,
    manifest_hash: &str,
) -> bool {
    if doc_projection
        .pointer("/documentManifest/manifestHash")
        .and_then(Value::as_str)
        == Some(manifest_hash)
    {
        return true;
    }
    list(doc_projection, "documentManifestHistory")
        .iter()
        .any(|entry| entry.get("manifestHash").and_then(Value::as_str) == Some(manifest_hash))
}

#[inline(never)]
pub(in crate::sync) fn hash_mismatch(message: &str) -> SyncError {
    SyncError::Keying(KeyingRefusal::verification(
        KeyingVerificationCode::HashMismatch,
        message,
    ))
}

#[inline(never)]
fn sorted_served_strs<'a>(obj: &'a Value, field: &str) -> Result<Vec<&'a str>, SyncError> {
    let arr = obj
        .get(field)
        .and_then(Value::as_array)
        .ok_or_else(|| hash_mismatch(&format!("documentKekTargets missing {field} array")))?;
    let mut values = Vec::with_capacity(arr.len());
    for entry in arr {
        let s = entry.as_str().ok_or_else(|| {
            hash_mismatch(&format!(
                "documentKekTargets.{field} entry must be a string"
            ))
        })?;
        values.push(s);
    }
    sort_stable_by(&mut values, |a, b| compare_canonical_strings(a, b));
    Ok(values)
}

#[inline(never)]
fn target_str_field<'a>(
    obj: &'a Map<String, Value>,
    key: &str,
    label: &str,
) -> Result<&'a str, SyncError> {
    obj.get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| hash_mismatch(&format!("{label} missing {key}")))
}

/// Borrowed typed target entry parsed from `documentKekTargets.targets` or
/// `contentKeyBundle.targets`.
#[derive(Clone, Copy)]
pub(in crate::sync) struct DocumentTargetRef<'a> {
    pub(in crate::sync) id: &'a str,
    pub(in crate::sync) manifest_hash: &'a str,
    pub(in crate::sync) key_epoch_id: &'a str,
    pub(in crate::sync) key_epoch: u64,
}

impl DocumentTargetRef<'_> {
    #[inline(never)]
    pub(in crate::sync) fn to_json(self) -> Value {
        let mut obj = Map::new();
        insert_opt_strs(
            &mut obj,
            &[
                ("containerId", Some(self.id)),
                ("containerKeyEpochId", Some(self.key_epoch_id)),
                ("containerManifestHash", Some(self.manifest_hash)),
            ],
        );
        let _ = obj.insert("containerKeyEpoch".to_owned(), Value::from(self.key_epoch));
        Value::Object(obj)
    }
}

#[inline(never)]
fn parse_target_refs<'a>(
    value: &'a Value,
    label: &str,
) -> Result<Vec<DocumentTargetRef<'a>>, SyncError> {
    let arr = value
        .as_array()
        .ok_or_else(|| hash_mismatch(&format!("{label} must be an array")))?;
    let mut out = Vec::with_capacity(arr.len());
    for entry in arr {
        let Some(obj) = entry.as_object() else {
            return Err(hash_mismatch(&format!("{label} entry must be an object")));
        };
        let epoch = obj
            .get("containerKeyEpoch")
            .and_then(Value::as_u64)
            .ok_or_else(|| hash_mismatch(&format!("{label} missing containerKeyEpoch")))?;
        out.push(DocumentTargetRef {
            id: target_str_field(obj, "containerId", label)?,
            manifest_hash: target_str_field(obj, "containerManifestHash", label)?,
            key_epoch_id: target_str_field(obj, "containerKeyEpochId", label)?,
            key_epoch: epoch,
        });
    }
    Ok(out)
}

/// Parsed `documentKekTargets` summary fields from a verified document projection.
pub(in crate::sync) struct ParsedKekTargets<'a> {
    pub(in crate::sync) link_set_manifest_hash: Option<&'a str>,
    pub(in crate::sync) document_key_target_hash: Option<&'a str>,
    pub(in crate::sync) linked_manifest_hashes: Vec<&'a str>,
    pub(in crate::sync) linked_key_epoch_ids: Vec<&'a str>,
    pub(in crate::sync) targets: Vec<DocumentTargetRef<'a>>,
}

/// Parsed `contentKeyBundle` target summary fields from a verified document projection.
pub(in crate::sync) struct ParsedContentKeyTargets<'a> {
    pub(in crate::sync) target_hash: Option<&'a str>,
    pub(in crate::sync) targets: Vec<DocumentTargetRef<'a>>,
}

/// Borrowed parsed fields of a verified document projection required to
/// cross-check `documentKekTargets` and `contentKeyBundle` summary hashes.
pub(in crate::sync) struct ParsedProjectionSummaryInputs<'a> {
    pub(in crate::sync) link_set_manifest_hash: &'a str,
    pub(in crate::sync) linked_ids: Vec<&'a str>,
    pub(in crate::sync) heads: VerifiedHeadMap,
    pub(in crate::sync) kek_targets: ParsedKekTargets<'a>,
    pub(in crate::sync) content_key: ParsedContentKeyTargets<'a>,
}

/// Parses verified document projection summary inputs at the JSON boundary.
///
/// # Errors
/// Returns [`SyncError::Protocol`] if `documentManifest.manifestHash` is
/// missing, or [`SyncError::Keying`] (`HashMismatch`) if required summary
/// sections or target entries are missing or malformed.
#[inline(never)]
pub(in crate::sync) fn parse_projection_summary_inputs(
    doc_projection: &Value,
) -> Result<ParsedProjectionSummaryInputs<'_>, SyncError> {
    let link_set_manifest_hash = doc_projection
        .pointer("/documentManifest/manifestHash")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| SyncError::protocol("verified documentManifest missing manifestHash"))?;
    let linked_ids = sorted_served_strs(
        doc_projection
            .pointer("/documentManifest/state")
            .unwrap_or(&Value::Null),
        "linkedContainerIds",
    )?;
    let heads = collect_verified_container_heads(doc_projection)?;

    let kek_obj = doc_projection
        .get("documentKekTargets")
        .filter(|v| v.is_object())
        .ok_or_else(|| hash_mismatch("projection missing documentKekTargets"))?;
    let kek_targets = ParsedKekTargets {
        link_set_manifest_hash: str_opt(kek_obj, "linkSetManifestHash"),
        document_key_target_hash: str_opt(kek_obj, "documentKeyTargetHash"),
        targets: parse_target_refs(
            kek_obj.get("targets").unwrap_or(&Value::Null),
            "documentKekTargets.targets",
        )?,
        linked_manifest_hashes: sorted_served_strs(kek_obj, "linkedContainerManifestHashes")?,
        linked_key_epoch_ids: sorted_served_strs(kek_obj, "linkedContainerKeyEpochIds")?,
    };

    let ckb_obj = doc_projection
        .get("contentKeyBundle")
        .filter(|v| v.is_object())
        .ok_or_else(|| hash_mismatch("projection missing contentKeyBundle"))?;
    let content_key = ParsedContentKeyTargets {
        targets: parse_target_refs(
            ckb_obj.get("targets").unwrap_or(&Value::Null),
            "contentKeyBundle.targets",
        )?,
        target_hash: str_opt(ckb_obj, "targetHash"),
    };

    Ok(ParsedProjectionSummaryInputs {
        link_set_manifest_hash,
        linked_ids,
        heads,
        kek_targets,
        content_key,
    })
}

/// Borrowed view of one authorizing container path shown in Document Get Info.
#[derive(Clone, Copy)]
pub(in crate::sync) struct AuthorizingPathDisplayView<'a> {
    pub(in crate::sync) container_id: &'a str,
    pub(in crate::sync) container_key_epoch: Option<i64>,
    pub(in crate::sync) container_key_epoch_id: Option<&'a str>,
    pub(in crate::sync) leaf_manifest_hash: Option<&'a str>,
    pub(in crate::sync) organization_id: &'a str,
    pub(in crate::sync) path_length: usize,
}

impl AuthorizingPathDisplayView<'_> {
    #[inline(never)]
    pub(in crate::sync) fn to_json(self) -> Value {
        let mut obj = Map::new();
        insert_opt_strs(
            &mut obj,
            &[
                ("containerId", Some(self.container_id)),
                ("containerKeyEpochId", self.container_key_epoch_id),
                ("leafManifestHash", self.leaf_manifest_hash),
                ("organizationId", Some(self.organization_id)),
            ],
        );
        insert_opt_i64(&mut obj, "containerKeyEpoch", self.container_key_epoch);
        let _ = obj.insert("pathLength".to_owned(), Value::from(self.path_length));
        Value::Object(obj)
    }
}

/// Borrowed document manifest metadata shown in Document Get Info.
#[derive(Clone, Copy)]
pub(in crate::sync) struct DocumentManifestDisplay<'a> {
    pub(in crate::sync) epoch: Option<i64>,
    pub(in crate::sync) previous_manifest_hash: Option<&'a str>,
    pub(in crate::sync) referenced_principal_count: Option<usize>,
}

/// History and path counts displayed in Document Get Info.
#[derive(Clone, Copy)]
pub(in crate::sync) struct DocumentHistoryCounts {
    pub(in crate::sync) container_manifest_history: usize,
    pub(in crate::sync) manifest_container_paths: usize,
    pub(in crate::sync) manifest_history: usize,
}

/// Borrowed view of verified document projection fields displayed in Document Get Info.
pub(in crate::sync) struct DocumentAccessDisplayView<'a> {
    pub(in crate::sync) authorizing_paths: Vec<AuthorizingPathDisplayView<'a>>,
    pub(in crate::sync) content_key_epoch: Option<i64>,
    pub(in crate::sync) manifest: DocumentManifestDisplay<'a>,
    pub(in crate::sync) history_counts: DocumentHistoryCounts,
}

/// Extracts typed display fields from a verified document projection for Get Info.
#[inline(never)]
pub(in crate::sync) fn parse_document_access_display(
    doc_projection: &Value,
) -> DocumentAccessDisplayView<'_> {
    let manifest_bundle = doc_projection
        .get("documentManifest")
        .unwrap_or(&Value::Null);
    let manifest = manifest_bundle.get("manifest").unwrap_or(&Value::Null);
    let state = manifest_bundle.get("state").unwrap_or(&Value::Null);
    let content_key = doc_projection
        .get("contentKeyBundle")
        .unwrap_or(&Value::Null);

    let authorizing_paths = list(doc_projection, "authorizingContainerPaths")
        .iter()
        .map(|entry| {
            let path = list(entry, "path");
            let leaf_bundle = path.last().unwrap_or(&Value::Null);
            let leaf_state = leaf_bundle.get("state").unwrap_or(&Value::Null);
            let leaf_kek = list(entry, "containerKeks").last().unwrap_or(&Value::Null);
            let pick = |key: &str| {
                str_opt(leaf_state, key)
                    .or_else(|| str_opt(entry, key))
                    .unwrap_or_default()
            };
            AuthorizingPathDisplayView {
                container_id: pick("containerId"),
                container_key_epoch: leaf_kek.get("containerKeyEpoch").and_then(Value::as_i64),
                container_key_epoch_id: str_opt(leaf_kek, "containerKeyEpochId"),
                leaf_manifest_hash: str_opt(leaf_bundle, "manifestHash"),
                organization_id: pick("organizationId"),
                path_length: path.len(),
            }
        })
        .collect();

    DocumentAccessDisplayView {
        authorizing_paths,
        content_key_epoch: content_key.get("contentKeyEpoch").and_then(Value::as_i64),
        manifest: DocumentManifestDisplay {
            epoch: state
                .get("epoch")
                .or_else(|| manifest.get("epoch"))
                .and_then(Value::as_i64),
            previous_manifest_hash: str_opt(state, "previousManifestHash")
                .filter(|s| !s.is_empty()),
            referenced_principal_count: manifest
                .get("referencedPrincipalHeads")
                .and_then(Value::as_array)
                .map(Vec::len),
        },
        history_counts: DocumentHistoryCounts {
            container_manifest_history: list(doc_projection, "documentContainerManifestHistory")
                .len(),
            manifest_container_paths: list(doc_projection, "documentManifestContainerPaths").len(),
            manifest_history: list(doc_projection, "documentManifestHistory").len(),
        },
    }
}
