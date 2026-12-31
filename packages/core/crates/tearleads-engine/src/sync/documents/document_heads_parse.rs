//! Explicit JSON parsing boundary for verified document container heads,
//! wrap targets, authorizing container paths, and link-set manifest hashes.

use serde_json::Value;
use tearleads_core::canonical::{StringMap, StringSet, compare_canonical_strings};

use crate::sync::SyncError;
use crate::sync::documents::document_access_parse::DocumentTargetRef;
use crate::sync::folders::folder_key_currency::FolderPublicKey;
pub(in crate::sync) use crate::sync::proj::projections_bundle_parse::req_non_empty_str as req_field;

#[derive(Clone)]
pub(in crate::sync) struct VerifiedDocWrapTarget {
    pub(in crate::sync) id: String,
    pub(in crate::sync) manifest_hash: String,
    pub(in crate::sync) key_epoch_id: String,
    pub(in crate::sync) key_epoch: u32,
    pub(in crate::sync) public_key: FolderPublicKey,
}

pub(in crate::sync) type VerifiedHeadMap = StringMap<(String, String, u32, FolderPublicKey)>;

/// Verified container-head target entry (without public key) used to check
/// bundle staleness and compute canonical target hashes.
pub(in crate::sync) struct VerifiedTargetEntry<'a> {
    pub(in crate::sync) id: &'a str,
    pub(in crate::sync) manifest_hash: String,
    pub(in crate::sync) key_epoch_id: String,
    pub(in crate::sync) key_epoch: u32,
}

impl VerifiedTargetEntry<'_> {
    #[inline]
    pub(in crate::sync) fn to_json(&self) -> Value {
        DocumentTargetRef {
            id: self.id,
            manifest_hash: &self.manifest_hash,
            key_epoch_id: &self.key_epoch_id,
            key_epoch: u64::from(self.key_epoch),
        }
        .to_json()
    }
}

pub(in crate::sync) fn resolve_verified_wrap_targets(
    doc_projection: &Value,
    doc_state: &Value,
    kek_targets: &Value,
) -> Result<Vec<VerifiedDocWrapTarget>, SyncError> {
    let linked_ids: StringSet = StringSet::from_iter(
        doc_state
            .get("linkedContainerIds")
            .and_then(Value::as_array)
            .filter(|a| !a.is_empty())
            .ok_or_else(|| SyncError::protocol("documentManifest missing linkedContainerIds"))?
            .iter()
            .filter_map(Value::as_str)
            .map(str::to_owned),
    );
    let head_by_container = collect_verified_container_heads(doc_projection)?;
    let server_targets = kek_targets
        .get("targets")
        .and_then(Value::as_array)
        .filter(|a| !a.is_empty())
        .ok_or_else(|| SyncError::protocol("documentKekTargets missing targets"))?;
    let mut out = Vec::with_capacity(server_targets.len());
    let mut seen_ids: StringSet = StringSet::new();
    for st in server_targets {
        let cid = req_field(st, "containerId", "documentKekTargets.target")?;
        if !linked_ids.contains(cid) {
            return Err(SyncError::Crypto(format!(
                "documentKekTargets names unlinked container {cid}"
            )));
        }
        if !seen_ids.insert(cid.to_owned()) {
            return Err(SyncError::Crypto(format!(
                "duplicate container {cid} in documentKekTargets"
            )));
        }
        let (mh, ep_id, ep, pk) = head_by_container.get(cid).ok_or_else(|| {
            SyncError::Protocol(format!("missing verified container head for linked {cid}"))
        })?;
        if st.get("containerManifestHash").and_then(Value::as_str) != Some(mh.as_str())
            || st.get("containerKeyEpochId").and_then(Value::as_str) != Some(ep_id.as_str())
            || st.get("containerKeyEpoch").and_then(Value::as_u64) != Some(u64::from(*ep))
        {
            return Err(SyncError::Crypto(format!(
                "documentKekTargets entry for {cid} disagrees with verified container head"
            )));
        }
        out.push(VerifiedDocWrapTarget {
            id: cid.to_owned(),
            manifest_hash: mh.clone(),
            key_epoch_id: ep_id.clone(),
            key_epoch: *ep,
            public_key: pk.clone(),
        });
    }
    if seen_ids != linked_ids {
        return Err(SyncError::crypto(
            "documentKekTargets container set disagrees with linkedContainerIds",
        ));
    }
    tearleads_core::canonical::sort_stable_by(&mut out, |a, b| {
        compare_canonical_strings(&a.id, &b.id)
    });
    Ok(out)
}

/// The document's linked folders, each at its verified head, as typed targets.
pub(in crate::sync) fn verified_target_entries(
    doc_projection: &Value,
) -> Result<Vec<VerifiedTargetEntry<'_>>, SyncError> {
    let heads = collect_verified_container_heads(doc_projection)?;
    let linked = doc_projection
        .pointer("/documentManifest/state/linkedContainerIds")
        .and_then(Value::as_array)
        .ok_or_else(|| SyncError::protocol("documentManifest missing linkedContainerIds"))?;
    let mut targets = Vec::with_capacity(linked.len());
    for folder in linked {
        let folder = folder
            .as_str()
            .ok_or_else(|| SyncError::protocol("linkedContainerIds entry must be a string"))?;
        let (manifest_hash, key_epoch_id, key_epoch, _) = heads.get(folder).ok_or_else(|| {
            SyncError::Protocol(format!(
                "missing verified container head for linked {folder}"
            ))
        })?;
        targets.push(VerifiedTargetEntry {
            id: folder,
            manifest_hash: manifest_hash.clone(),
            key_epoch_id: key_epoch_id.clone(),
            key_epoch: *key_epoch,
        });
    }
    Ok(targets)
}

pub(in crate::sync) fn req_positive_u32(
    val: &Value,
    key: &str,
    missing_msg: &str,
    overflow_msg: &str,
) -> Result<u32, SyncError> {
    let raw = val
        .get(key)
        .and_then(Value::as_u64)
        .filter(|&e| e >= 1)
        .ok_or_else(|| SyncError::protocol(missing_msg))?;
    u32::try_from(raw).map_err(|_| SyncError::protocol(overflow_msg))
}

pub(in crate::sync) fn parse_path_bundle_ref(bundle: &Value) -> Result<(&str, &str), SyncError> {
    let cid = bundle
        .get("state")
        .and_then(|s| s.get("containerId"))
        .and_then(Value::as_str)
        .ok_or_else(|| SyncError::protocol("path bundle missing containerId"))?;
    let mh = req_field(bundle, "manifestHash", "path bundle")?;
    Ok((cid, mh))
}

pub(in crate::sync) fn collect_verified_container_heads(
    doc_projection: &Value,
) -> Result<VerifiedHeadMap, SyncError> {
    let mut head_by_container: VerifiedHeadMap = StringMap::new();
    if let Some(paths) = doc_projection
        .get("authorizingContainerPaths")
        .and_then(Value::as_array)
    {
        for p in paths {
            let (Some(path_arr), Some(keks_arr)) = (
                p.get("path").and_then(Value::as_array),
                p.get("containerKeks").and_then(Value::as_array),
            ) else {
                continue;
            };
            let (Some(leaf_m), Some(leaf_k)) = (path_arr.last(), keks_arr.last()) else {
                continue;
            };
            let st = leaf_m.get("state");
            if let (Some(cid), Some(mh), Some(ep_id), Some(ep_u64)) = (
                st.and_then(|s| s.get("containerId"))
                    .and_then(Value::as_str),
                leaf_m.get("manifestHash").and_then(Value::as_str),
                leaf_k.get("containerKeyEpochId").and_then(Value::as_str),
                leaf_k.get("containerKeyEpoch").and_then(Value::as_u64),
            ) && let Ok(ep) = u32::try_from(ep_u64)
            {
                let public_key = FolderPublicKey::of_path(path_arr, keks_arr)?;
                let entry = (mh.to_owned(), ep_id.to_owned(), ep, public_key);
                if let Some(prev) = head_by_container.get(cid) {
                    if *prev != entry {
                        return Err(SyncError::Crypto(format!(
                            "conflicting authorizingContainerPaths heads for {cid}"
                        )));
                    }
                } else {
                    let _ = head_by_container.insert(cid.to_owned(), entry);
                }
            }
        }
    }
    if let Some(public_paths) = doc_projection
        .get("linkedContainerPublicPaths")
        .and_then(Value::as_array)
    {
        for p in public_paths {
            let cid = req_field(p, "containerId", "linkedContainerPublicPaths entry")?;
            let ep = req_positive_u32(
                p,
                "containerKeyEpoch",
                "linkedContainerPublicPaths missing positive containerKeyEpoch",
                "containerKeyEpoch exceeds u32",
            )?;
            let path = p
                .get("path")
                .and_then(Value::as_array)
                .map_or(&[][..], Vec::as_slice);
            let leaf_m = path.last().ok_or_else(|| {
                SyncError::protocol("linkedContainerPublicPaths missing path leaf")
            })?;
            let st = leaf_m
                .get("state")
                .ok_or_else(|| SyncError::protocol("public path leaf missing state"))?;
            let mh = req_field(leaf_m, "manifestHash", "public path leaf")?;
            let ep_id = req_field(st, "containerKeyEpochId", "public path leaf")?;
            let public_key = FolderPublicKey::of_public_path(path, doc_projection)?;
            if head_by_container.contains_key(cid) {
                return Err(SyncError::Crypto(format!(
                    "linkedContainerPublicPaths duplicates container {cid}"
                )));
            }
            let _ = head_by_container.insert(
                cid.to_owned(),
                (mh.to_owned(), ep_id.to_owned(), ep, public_key),
            );
        }
    }
    Ok(head_by_container)
}

pub(in crate::sync) fn verified_link_set_manifest_hash<'a>(
    doc_projection: &'a Value,
    kek_targets: &'a Value,
) -> Result<&'a str, SyncError> {
    let verified_doc_mh = req_field(
        doc_projection
            .get("documentManifest")
            .ok_or_else(|| SyncError::protocol("doc projection missing documentManifest"))?,
        "manifestHash",
        "documentManifest",
    )?;
    let cited_mh = req_field(kek_targets, "linkSetManifestHash", "documentKekTargets")?;
    if cited_mh != verified_doc_mh {
        return Err(SyncError::Crypto(
            "documentKekTargets linkSetManifestHash disagrees with verified documentManifest"
                .to_owned(),
        ));
    }
    Ok(cited_mh)
}

pub(in crate::sync) fn build_authorizing_path_refs(
    doc_projection: &Value,
) -> Result<Value, SyncError> {
    let paths = doc_projection
        .get("authorizingContainerPaths")
        .and_then(Value::as_array)
        .ok_or_else(|| SyncError::protocol("doc projection missing authorizingContainerPaths"))?;
    let mut all_refs = Vec::with_capacity(paths.len());
    for auth in paths {
        let arr = auth
            .get("path")
            .and_then(Value::as_array)
            .ok_or_else(|| SyncError::protocol("authorizing path missing path"))?;
        let mut refs = Vec::with_capacity(arr.len());
        for b in arr {
            let (cid, mh) = parse_path_bundle_ref(b)?;
            refs.push(crate::json_obj! { "containerId": cid, "manifestHash": mh });
        }
        all_refs.push(Value::Array(refs));
    }
    Ok(Value::Array(all_refs))
}

pub(in crate::sync) fn collect_authorizing_manifest_hashes(
    doc_projection: &Value,
) -> Result<Vec<String>, SyncError> {
    let mut set = StringSet::new();
    let paths = doc_projection
        .get("authorizingContainerPaths")
        .and_then(Value::as_array)
        .ok_or_else(|| SyncError::protocol("doc projection missing authorizingContainerPaths"))?;
    for auth in paths {
        if let Some(arr) = auth.get("path").and_then(Value::as_array) {
            for b in arr {
                let mh = req_field(b, "manifestHash", "auth path bundle")?;
                let _ = set.insert(mh.to_owned());
            }
        }
    }
    Ok(set.into_iter().collect())
}

pub(crate) fn extract_doc_org_id(doc_projection: &Value) -> Result<String, SyncError> {
    doc_projection
        .get("documentManifest")
        .and_then(|m| m.get("state"))
        .and_then(|s| s.get("organizationId"))
        .and_then(Value::as_str)
        .map(str::to_owned)
        .ok_or_else(|| SyncError::protocol("doc projection missing organizationId"))
}
