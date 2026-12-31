//! Document-projection, peer-identity wire, and purge-plan JSON boundary
//! parsers for [`super::super`].

use serde_json::Value;
use tearleads_core::canonical::StringSet;
use zeroize::Zeroizing;

use crate::sync::SyncError;
use crate::sync::documents::document_stale_heal_seal::extract_doc_org_id;
use crate::sync::documents::document_stale_heal_support::req_field;
use crate::sync::held_placements::VerifiedDocumentHeadRef;
use crate::sync::mutations::author::{DerivedAccessManifestResult, SignedAccessEventResult};
use crate::sync::proj::projections_citations::{
    compute_access_manifest_bundle_digest, to_served_access_manifest_bundle,
};
use crate::sync::runner::executor_doc_ops::SignedDocumentCreatePlan;
use crate::sync::transport::manifest_epoch::ManifestEpoch;

/// Unverified `GET /auth/user-identity/{userId}` HTTP response JSON body.
#[derive(Debug, Clone, Copy)]
#[repr(transparent)]
pub(crate) struct UnverifiedPeerIdentityResponseWire<'a>(&'a Value);

impl<'a> UnverifiedPeerIdentityResponseWire<'a> {
    /// Wraps an unverified server peer-identity JSON response.
    #[must_use]
    pub(crate) const fn from_wire(response: &'a Value) -> Self {
        Self(response)
    }

    /// Exposes the underlying wire JSON for identity `PoP` and transparency verifiers.
    #[must_use]
    pub(crate) const fn as_value(self) -> &'a Value {
        self.0
    }
}

/// Verified purge-plan inputs extracted from a single-linked document head.
pub(crate) struct PurgePlanInputs<'a> {
    pub(crate) organization_id: String,
    pub(crate) container_id: String,
    pub(crate) document_manifest_hash: String,
    pub(crate) authorizing_hashes: Vec<String>,
    pub(crate) authorizing_path_refs: Vec<Value>,
    pub(crate) matched_path_entry: &'a Value,
}

/// Resolves `(expected_link_set_manifest_hash, expected_target_hash)` for a
/// read-only pull from a verified document projection.
#[inline(never)]
pub(crate) fn parse_pull_frontier_expectations(
    head: VerifiedDocumentHeadRef<'_>,
) -> Result<(String, String), SyncError> {
    let doc_projection = head.as_projection();
    let bundle = doc_projection
        .get("contentKeyBundle")
        .ok_or_else(|| SyncError::protocol("doc projection missing contentKeyBundle"))?;
    let bundle_ls = req_field(bundle, "linkSetManifestHash", "contentKeyBundle")?;
    let bundle_th = req_field(bundle, "targetHash", "contentKeyBundle")?;
    let head_mh = doc_projection
        .get("documentManifest")
        .and_then(|m| m.get("manifestHash"))
        .and_then(Value::as_str);
    let in_history = doc_projection
        .get("documentManifestHistory")
        .and_then(Value::as_array)
        .is_some_and(|history| {
            history
                .iter()
                .any(|entry| entry.get("manifestHash").and_then(Value::as_str) == Some(bundle_ls))
        });
    if head_mh != Some(bundle_ls) && !in_history {
        return Err(SyncError::Crypto(
            "contentKeyBundle linkSetManifestHash missing from verified document manifest history"
                .to_owned(),
        ));
    }
    Ok((bundle_ls.to_owned(), bundle_th.to_owned()))
}

/// Reads the positive `contentKeyEpoch` from a verified document projection.
#[inline(never)]
pub(crate) fn parse_bundle_epoch(head: VerifiedDocumentHeadRef<'_>) -> Result<u32, SyncError> {
    let ep_u64 = head
        .as_projection()
        .get("contentKeyBundle")
        .and_then(|b| b.get("contentKeyEpoch"))
        .and_then(Value::as_u64)
        .filter(|&e| e >= 1)
        .ok_or_else(|| {
            SyncError::protocol("doc projection contentKeyBundle missing contentKeyEpoch")
        })?;
    u32::try_from(ep_u64).map_err(|_| SyncError::protocol("contentKeyEpoch exceeds u32"))
}

/// Extracts `(ManifestEpoch, manifestHash)` from a verified document projection.
pub(crate) fn parse_access_manifest_meta(
    head: VerifiedDocumentHeadRef<'_>,
) -> Result<(ManifestEpoch, Option<String>), SyncError> {
    let doc_projection = head.as_projection();
    let epoch = ManifestEpoch::of_projection(doc_projection)?;
    let doc_mh = doc_projection
        .get("documentManifest")
        .and_then(|m| m.get("manifestHash"))
        .and_then(Value::as_str)
        .map(str::to_owned);
    Ok((epoch, doc_mh))
}

/// Extracts `documentManifest.state.linkedContainerIds` from a verified document projection.
#[must_use]
pub(crate) fn parse_linked_container_ids(head: VerifiedDocumentHeadRef<'_>) -> Vec<String> {
    head.as_projection()
        .get("documentManifest")
        .and_then(|m| m.get("state"))
        .and_then(|s| s.get("linkedContainerIds"))
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default()
}

/// Extracts `(linked_container_ids, access_epoch, access_hash)` for adoption/cache checks.
#[inline(never)]
#[must_use]
pub(crate) fn parse_adopted_manifest_meta(
    head: VerifiedDocumentHeadRef<'_>,
    fallback_container_id: &str,
) -> (Vec<String>, i64, Option<String>) {
    let doc_proj = head.as_projection();
    let manifest = doc_proj.get("documentManifest");
    let state = manifest.and_then(|m| m.get("state"));
    let current_linked: Vec<String> = state
        .and_then(|s| s.get("linkedContainerIds"))
        .and_then(Value::as_array)
        .map(|ids| {
            ids.iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .filter(|ids: &Vec<String>| !ids.is_empty())
        .unwrap_or_else(|| vec![fallback_container_id.to_owned()]);
    let access_epoch = state
        .and_then(|s| s.get("epoch"))
        .and_then(Value::as_i64)
        .or_else(|| {
            manifest
                .and_then(|m| m.get("epoch"))
                .and_then(Value::as_i64)
        })
        .unwrap_or(1);
    let access_hash = manifest
        .and_then(|m| m.get("manifestHash"))
        .and_then(Value::as_str)
        .map(str::to_owned);
    (current_linked, access_epoch, access_hash)
}

/// Collects every non-empty `containerId` referenced on a verified document
/// projection's linked containers and authorizing/public container paths.
#[must_use]
pub(crate) fn collect_doc_projection_path_container_ids(
    head: VerifiedDocumentHeadRef<'_>,
) -> StringSet {
    let projection = head.as_projection();
    let mut ids = StringSet::new();
    let (linked, _, _) = parse_adopted_manifest_meta(head, "");
    for cid in linked {
        if !cid.is_empty() {
            let _ = ids.insert(cid);
        }
    }
    for field in ["authorizingContainerPaths", "linkedContainerPublicPaths"] {
        let Some(entries) = projection.get(field).and_then(Value::as_array) else {
            continue;
        };
        for entry in entries {
            if let Some(cid) = entry.get("containerId").and_then(Value::as_str)
                && !cid.is_empty()
            {
                let _ = ids.insert(cid.to_owned());
            }
            if let Some(path) = entry.get("path").and_then(Value::as_array) {
                for bundle in path {
                    if let Some(cid) = bundle
                        .get("state")
                        .and_then(|s| s.get("containerId"))
                        .and_then(Value::as_str)
                        && !cid.is_empty()
                    {
                        let _ = ids.insert(cid.to_owned());
                    }
                }
            }
        }
    }
    ids
}

/// Extracts signed document purge inputs from a single-linked verified document head.
pub(crate) fn parse_purge_plan_inputs(
    head: VerifiedDocumentHeadRef<'_>,
) -> Result<PurgePlanInputs<'_>, SyncError> {
    let doc_projection = head.as_projection();
    let org_id = extract_doc_org_id(doc_projection)?;
    let doc_manifest = doc_projection
        .get("documentManifest")
        .ok_or_else(|| SyncError::protocol("doc projection missing documentManifest"))?;
    let doc_mh = req_field(doc_manifest, "manifestHash", "documentManifest")?.to_owned();
    let linked = doc_manifest
        .get("state")
        .and_then(|s| s.get("linkedContainerIds"))
        .and_then(Value::as_array)
        .filter(|a| a.len() == 1)
        .ok_or_else(|| {
            SyncError::protocol("document purge requires exactly one linked container")
        })?;
    let cid = linked
        .first()
        .and_then(Value::as_str)
        .ok_or_else(|| SyncError::protocol("invalid linked container id"))?
        .to_owned();
    let matched_entry = doc_projection
        .get("authorizingContainerPaths")
        .and_then(Value::as_array)
        .and_then(|arr| {
            arr.iter().find(|p| {
                p.get("path")
                    .and_then(Value::as_array)
                    .and_then(|nodes| nodes.last())
                    .and_then(|leaf| leaf.get("state"))
                    .and_then(|s| s.get("containerId"))
                    .and_then(Value::as_str)
                    == Some(cid.as_str())
            })
        })
        .ok_or_else(|| SyncError::protocol("document purge authorizing path unavailable"))?;
    let auth_path_arr = matched_entry
        .get("path")
        .and_then(Value::as_array)
        .ok_or_else(|| SyncError::protocol("document purge authorizing path unavailable"))?;
    let mut auth_hashes = Vec::with_capacity(auth_path_arr.len());
    let mut path_refs = Vec::with_capacity(auth_path_arr.len());
    for node in auth_path_arr {
        let mh = req_field(node, "manifestHash", "purge auth path bundle")?;
        let node_cid = req_field(
            node.get("state")
                .ok_or_else(|| SyncError::protocol("node missing state"))?,
            "containerId",
            "purge auth path state",
        )?;
        auth_hashes.push(mh.to_owned());
        path_refs.push(crate::json_obj! { "containerId": node_cid, "manifestHash": mh });
    }
    Ok(PurgePlanInputs {
        organization_id: org_id,
        container_id: cid,
        document_manifest_hash: doc_mh,
        authorizing_hashes: auth_hashes,
        authorizing_path_refs: path_refs,
        matched_path_entry: matched_entry,
    })
}

/// Inputs for assembling a `POST /documents` create request wire payload.
pub(crate) struct CreatePlanAssemblyInput<'a> {
    pub(crate) document_id: String,
    pub(crate) document_dek: Zeroizing<[u8; 32]>,
    pub(crate) commitment: &'a str,
    pub(crate) target_hash: String,
    pub(crate) envelope_json: &'a Value,
    pub(crate) body: &'a Value,
    pub(crate) signed: &'a SignedAccessEventResult,
    pub(crate) derived: &'a DerivedAccessManifestResult,
    pub(crate) signed_bundle: &'a Value,
    pub(crate) target_path_refs: &'a [Value],
}

/// Builds the wire JSON for an initial epoch-1 document `contentKeyBundle`.
#[must_use]
pub(crate) fn build_initial_content_key_bundle_json(
    commitment: &str,
    manifest_hash: &str,
    signed_bundle: &Value,
    target_hash: &str,
    envelope_json: &Value,
) -> Value {
    crate::json_obj! {
        "contentKeyCommitment": commitment,
        "contentKeyEpoch": 1,
        "linkSetManifestHash": manifest_hash,
        "predecessorBridge": Value::Null,
        "sealedKeyring": Value::Null,
        "signedBundle": signed_bundle,
        "targetHash": target_hash,
        "targets": crate::json_arr![envelope_json],
    }
}

/// Assembles the served manifest bundle and `POST /documents` request JSON from
/// signed create artifacts.
pub(crate) fn assemble_create_plan_request(
    input: CreatePlanAssemblyInput<'_>,
) -> Result<SignedDocumentCreatePlan, SyncError> {
    let manifest_bundle = crate::json_obj! {
        "event": crate::json_obj! {
            "body": input.body,
            "event": &input.signed.event,
            "eventHash": &input.signed.event_hash,
        },
        "manifest": &input.derived.manifest,
        "manifestHash": &input.derived.manifest_hash,
        "state": &input.derived.state,
    };
    let served_bundle = to_served_access_manifest_bundle(&manifest_bundle)?;
    let bundle_digest = compute_access_manifest_bundle_digest(&served_bundle)?;
    let content_key_bundle = build_initial_content_key_bundle_json(
        input.commitment,
        &input.derived.manifest_hash,
        input.signed_bundle,
        &input.target_hash,
        input.envelope_json,
    );
    let request = crate::json_obj! {
        "body": input.body,
        "event": &input.signed.event,
        "expectedManifestHash": &input.derived.manifest_hash,
        "targetContainerPathRefs": input.target_path_refs,
        "contentKeyBundle": content_key_bundle,
    };
    Ok(SignedDocumentCreatePlan {
        document_id: input.document_id,
        document_dek: input.document_dek,
        event_hash: input.signed.event_hash.clone(),
        manifest_hash: input.derived.manifest_hash.clone(),
        target_hash: input.target_hash,
        bundle_digest,
        served_bundle,
        request,
    })
}
