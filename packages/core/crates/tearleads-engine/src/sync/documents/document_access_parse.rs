//! Explicit JSON parsing boundary for verified document/folder access Get Info
//! projections and folder direct-grant lookups.

use serde_json::Value;
use tearleads_core::canonical::{compare_canonical_strings, sort_stable_by};
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};

use crate::sync::SyncError;
use crate::sync::crawl::places::places_parse::json_array as list;
use crate::sync::documents::document_stale_heal_support::{
    VerifiedHeadMap, collect_verified_container_heads,
};
use crate::sync::mutations::stale_levels::path_states;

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

/// Signed folder state fields displayed for one path level.
#[derive(Clone, Copy)]
pub(in crate::sync) struct FolderLevelState<'a> {
    pub(in crate::sync) container_id: Option<&'a str>,
    pub(in crate::sync) event_hash: Option<&'a str>,
    pub(in crate::sync) parent_container_id: Option<&'a str>,
    pub(in crate::sync) parent_manifest_hash: Option<&'a str>,
}

/// Folder KEK level metadata displayed for one path level.
#[derive(Clone, Copy)]
pub(in crate::sync) struct FolderLevelKey<'a> {
    pub(in crate::sync) epoch: Option<i64>,
    pub(in crate::sync) epoch_id: Option<&'a str>,
    pub(in crate::sync) epoch_hash: Option<&'a str>,
    pub(in crate::sync) target_hash: Option<&'a str>,
    pub(in crate::sync) parent_epoch_id: Option<&'a str>,
}

/// Summary counts displayed for one path level.
#[derive(Clone, Copy)]
pub(in crate::sync) struct FolderLevelCounts {
    pub(in crate::sync) direct_grants: usize,
    pub(in crate::sync) manifest_history: usize,
    pub(in crate::sync) recipient_targets: usize,
    pub(in crate::sync) referenced_principals: usize,
    pub(in crate::sync) wraps: usize,
}

/// Borrowed view of one folder level along a verified folder path for Get Info.
pub(in crate::sync) struct FolderAccessLevelView<'a> {
    pub(in crate::sync) manifest_hash: Option<&'a str>,
    pub(in crate::sync) state: FolderLevelState<'a>,
    pub(in crate::sync) key: FolderLevelKey<'a>,
    pub(in crate::sync) counts: FolderLevelCounts,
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
    pub(in crate::sync) fn to_json(&self) -> Value {
        let (st, k, c) = (self.state, self.key, self.counts);
        crate::json_obj! {
            "containerId": st.container_id,
            "containerKeyEpoch": k.epoch,
            "containerKeyEpochId": k.epoch_id,
            "directGrantCount": c.direct_grants,
            "eventHash": st.event_hash,
            "keyEpochHash": k.epoch_hash,
            "keyTargetHash": k.target_hash,
            "manifestHash": self.manifest_hash,
            "manifestHistoryCount": c.manifest_history,
            "parentContainerId": st.parent_container_id,
            "parentContainerKeyEpochId": k.parent_epoch_id,
            "parentManifestHash": st.parent_manifest_hash,
            "recipientTargetCount": c.recipient_targets,
            "referencedPrincipalCount": c.referenced_principals,
            "wrapCount": c.wraps,
        }
    }
}

impl FolderAccessGrantView<'_> {
    pub(in crate::sync) fn to_json(self) -> Value {
        let Self {
            access_level,
            subject_id,
            subject_type,
            source_container_id,
            inherited,
        } = self;
        crate::json_obj! {
            "accessLevel": access_level,
            "inherited": inherited,
            "sourceContainerId": source_container_id,
            "subjectId": subject_id,
            "subjectType": subject_type,
        }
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
            state: FolderLevelState {
                container_id: source_container_id,
                event_hash: str_opt(state, "eventHash"),
                parent_container_id: str_opt(state, "parentContainerId"),
                parent_manifest_hash: str_opt(state, "parentManifestHash"),
            },
            key: FolderLevelKey {
                epoch: key.get("containerKeyEpoch").and_then(Value::as_i64),
                epoch_id: str_opt(key, "containerKeyEpochId"),
                epoch_hash: str_opt(key, "keyEpochHash"),
                target_hash: str_opt(key, "keyTargetHash"),
                parent_epoch_id: str_opt(key, "parentContainerKeyEpochId"),
            },
            counts: FolderLevelCounts {
                direct_grants: given.len(),
                manifest_history: list(key, "containerManifestHistory").len(),
                recipient_targets: list(key, "recipientTargets").len(),
                referenced_principals: list(state, "referencedPrincipalHeads").len(),
                wraps: list(key, "wraps").len(),
            },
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

fn hash_mismatch(message: &str) -> SyncError {
    SyncError::Keying(KeyingRefusal::verification(
        KeyingVerificationCode::HashMismatch,
        message,
    ))
}

fn sorted_served_strings(obj: &Value, field: &str) -> Result<Vec<String>, SyncError> {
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
        values.push(s.to_owned());
    }
    sort_stable_by(&mut values, |a, b| compare_canonical_strings(a, b));
    Ok(values)
}

/// Typed target entry parsed from `documentKekTargets.targets` or
/// `contentKeyBundle.targets`.
pub(in crate::sync) struct DocumentTargetRef {
    pub(in crate::sync) id: String,
    pub(in crate::sync) manifest_hash: String,
    pub(in crate::sync) key_epoch_id: String,
    pub(in crate::sync) key_epoch: u64,
}

impl DocumentTargetRef {
    pub(in crate::sync) fn to_json(&self) -> Value {
        crate::json_obj! {
            "containerId": self.id.as_str(),
            "containerManifestHash": self.manifest_hash.as_str(),
            "containerKeyEpochId": self.key_epoch_id.as_str(),
            "containerKeyEpoch": self.key_epoch,
        }
    }
}

fn parse_target_refs(value: &Value, label: &str) -> Result<Vec<DocumentTargetRef>, SyncError> {
    let arr = value
        .as_array()
        .ok_or_else(|| hash_mismatch(&format!("{label} must be an array")))?;
    let mut out = Vec::with_capacity(arr.len());
    for entry in arr {
        let Some(obj) = entry.as_object() else {
            return Err(hash_mismatch(&format!("{label} entry must be an object")));
        };
        let req = |k: &str| {
            obj.get(k)
                .and_then(Value::as_str)
                .map(str::to_owned)
                .ok_or_else(|| hash_mismatch(&format!("{label} missing {k}")))
        };
        let epoch = obj
            .get("containerKeyEpoch")
            .and_then(Value::as_u64)
            .ok_or_else(|| hash_mismatch(&format!("{label} missing containerKeyEpoch")))?;
        out.push(DocumentTargetRef {
            id: req("containerId")?,
            manifest_hash: req("containerManifestHash")?,
            key_epoch_id: req("containerKeyEpochId")?,
            key_epoch: epoch,
        });
    }
    Ok(out)
}

/// Parsed `documentKekTargets` summary fields from a verified document projection.
pub(in crate::sync) struct ParsedKekTargets {
    pub(in crate::sync) link_set_manifest_hash: Option<String>,
    pub(in crate::sync) document_key_target_hash: Option<String>,
    pub(in crate::sync) linked_manifest_hashes: Vec<String>,
    pub(in crate::sync) linked_key_epoch_ids: Vec<String>,
    pub(in crate::sync) targets: Vec<DocumentTargetRef>,
}

/// Parsed `contentKeyBundle` target summary fields from a verified document projection.
pub(in crate::sync) struct ParsedContentKeyTargets {
    pub(in crate::sync) target_hash: Option<String>,
    pub(in crate::sync) targets: Vec<DocumentTargetRef>,
}

/// Parsed fields of a verified document projection required to cross-check
/// `documentKekTargets` and `contentKeyBundle` summary hashes.
pub(in crate::sync) struct ParsedProjectionSummaryInputs {
    pub(in crate::sync) link_set_manifest_hash: String,
    pub(in crate::sync) linked_ids: Vec<String>,
    pub(in crate::sync) heads: VerifiedHeadMap,
    pub(in crate::sync) kek_targets: ParsedKekTargets,
    pub(in crate::sync) content_key: ParsedContentKeyTargets,
}

/// Parses verified document projection summary inputs at the JSON boundary.
///
/// # Errors
/// Returns [`SyncError::Protocol`] if `documentManifest.manifestHash` is
/// missing, or [`SyncError::Keying`] (`HashMismatch`) if required summary
/// sections or target entries are missing or malformed.
pub(in crate::sync) fn parse_projection_summary_inputs(
    doc_projection: &Value,
) -> Result<ParsedProjectionSummaryInputs, SyncError> {
    let link_set_manifest_hash = doc_projection
        .pointer("/documentManifest/manifestHash")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| SyncError::protocol("verified documentManifest missing manifestHash"))?
        .to_owned();
    let linked_ids = sorted_served_strings(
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
        link_set_manifest_hash: str_opt(kek_obj, "linkSetManifestHash").map(str::to_owned),
        document_key_target_hash: str_opt(kek_obj, "documentKeyTargetHash").map(str::to_owned),
        targets: parse_target_refs(
            kek_obj.get("targets").unwrap_or(&Value::Null),
            "documentKekTargets.targets",
        )?,
        linked_manifest_hashes: sorted_served_strings(kek_obj, "linkedContainerManifestHashes")?,
        linked_key_epoch_ids: sorted_served_strings(kek_obj, "linkedContainerKeyEpochIds")?,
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
        target_hash: str_opt(ckb_obj, "targetHash").map(str::to_owned),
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
    pub(in crate::sync) fn to_json(self) -> Value {
        let Self {
            container_id,
            container_key_epoch,
            container_key_epoch_id,
            leaf_manifest_hash,
            organization_id,
            path_length,
        } = self;
        crate::json_obj! {
            "containerId": container_id,
            "containerKeyEpoch": container_key_epoch,
            "containerKeyEpochId": container_key_epoch_id,
            "leafManifestHash": leaf_manifest_hash,
            "organizationId": organization_id,
            "pathLength": path_length,
        }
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
                leaf_state
                    .get(key)
                    .or_else(|| entry.get(key))
                    .and_then(Value::as_str)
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
