//! Content-key bundle construction (DEK rotation vs envelope carry/wrap) for
//! [`crate::sync::documents::document_link_set::mutate_document_link_set`].

use std::fmt;

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort};
use zeroize::Zeroizing;

use super::document_link_set::DocumentLinkSetOp;
use super::document_link_set_helpers::carry_existing_doc_target_envelope;
use super::document_stale_heal::is_content_key_bundle_stale;
use super::document_stale_heal_seal::{
    SealHealedBundleSpec, extract_doc_org_id, seal_and_sign_healed_bundle, wrap_dek_for_targets,
};
use super::document_stale_heal_support::{
    VerifiedDocWrapTarget, collect_document_container_keks, recover_prior_document_deks, req_field,
};
use crate::sync::SyncError;
use crate::sync::keys::crypto_dek::{self, derive_document_content_key_commitment};
use crate::sync::keys::crypto_dek_wrap::{self, compute_document_content_key_target_hash};
use crate::sync::mutations::author::ContainerMutationAuthor;
use crate::sync::mutations::wraps::unwrap_container_kek_path_for_mutation;
use crate::sync::runner::executor::DefaultSyncLaneExecutor;
use crate::sync::steps::policy::step_projection_checkpoints::linked_folder_leaf_id;
use crate::sync::transport::http::SyncHttpClient;

/// Whether a change is still called for by this device's rows, once so many
/// requests were sent, and by a verified head.
type StillWanted<'a, S> = &'a dyn Fn(&mut S, usize, &Value) -> Result<bool, SyncError>;

/// A link change, with the condition that it is signed on.
pub struct DocumentLinkSetChange<'a, S: ?Sized> {
    pub(in crate::sync) op: DocumentLinkSetOp,
    still_wanted: Option<StillWanted<'a, S>>,
}

impl<S: ?Sized> fmt::Debug for DocumentLinkSetChange<'_, S> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DocumentLinkSetChange")
            .field("op", &self.op)
            .finish_non_exhaustive()
    }
}

impl<S: ?Sized> DocumentLinkSetChange<'_, S> {
    pub(in crate::sync) fn is_wanted_for(
        &self,
        storage: &mut S,
        requests: usize,
        head: &Value,
    ) -> Result<bool, SyncError> {
        self.still_wanted
            .map_or(Ok(true), |wanted| wanted(storage, requests, head))
    }
}

impl<S: ?Sized> From<DocumentLinkSetOp> for DocumentLinkSetChange<'_, S> {
    fn from(op: DocumentLinkSetOp) -> Self {
        Self {
            op,
            still_wanted: None,
        }
    }
}

impl DocumentLinkSetOp {
    /// Sends the change only for a head that `still_wanted` holds for, also after
    /// the reads that signing it takes. A refused attempt is followed by one for a
    /// newer head.
    pub(in crate::sync) fn only_if<S: ?Sized>(
        self,
        still_wanted: StillWanted<'_, S>,
    ) -> DocumentLinkSetChange<'_, S> {
        DocumentLinkSetChange {
            op: self,
            still_wanted: Some(still_wanted),
        }
    }

    pub(in crate::sync) const fn route(self) -> &'static str {
        match self {
            Self::Link => "link",
            Self::Unlink => "unlink",
        }
    }
}

pub(in crate::sync) struct ParsedDocLinkState<'a> {
    pub(in crate::sync) doc_state: &'a Value,
    pub(in crate::sync) prev_manifest_hash: &'a str,
    pub(in crate::sync) prev_epoch_u64: u64,
    pub(in crate::sync) org_id: String,
    pub(in crate::sync) current_linked: Vec<String>,
    pub(in crate::sync) bundle: &'a Value,
    pub(in crate::sync) current_ck_epoch: u32,
    pub(in crate::sync) current_commitment: &'a str,
}

pub(in crate::sync) fn parse_doc_link_state(
    doc_proj: &Value,
) -> Result<ParsedDocLinkState<'_>, SyncError> {
    let doc_manifest = doc_proj
        .get("documentManifest")
        .ok_or_else(|| SyncError::protocol("doc projection missing documentManifest"))?;
    let doc_state = doc_manifest
        .get("state")
        .ok_or_else(|| SyncError::protocol("documentManifest missing state"))?;
    let prev_manifest_hash = req_field(doc_manifest, "manifestHash", "documentManifest")?;
    let prev_epoch_u64 = doc_state
        .get("epoch")
        .and_then(Value::as_u64)
        .filter(|&e| e >= 1)
        .ok_or_else(|| SyncError::protocol("documentManifest missing positive epoch"))?;
    let org_id = extract_doc_org_id(doc_proj)?;
    let current_linked: Vec<String> = doc_state
        .get("linkedContainerIds")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    let bundle = doc_proj
        .get("contentKeyBundle")
        .ok_or_else(|| SyncError::protocol("doc projection missing contentKeyBundle"))?;
    let current_ck_epoch = u32::try_from(
        bundle
            .get("contentKeyEpoch")
            .and_then(Value::as_u64)
            .filter(|&e| e >= 1)
            .ok_or_else(|| SyncError::protocol("contentKeyBundle missing epoch"))?,
    )
    .map_err(|_| SyncError::protocol("contentKeyEpoch exceeds u32"))?;
    let current_commitment = req_field(bundle, "contentKeyCommitment", "contentKeyBundle")?;
    Ok(ParsedDocLinkState {
        doc_state,
        prev_manifest_hash,
        prev_epoch_u64,
        org_id,
        current_linked,
        bundle,
        current_ck_epoch,
        current_commitment,
    })
}

pub(super) struct LinkSetBundleSpec<'a> {
    pub(super) document_id: &'a str,
    pub(super) org_id: &'a str,
    pub(super) op: DocumentLinkSetOp,
    pub(super) doc_proj: &'a Value,
    pub(super) bundle: &'a Value,
    pub(super) current_ck_epoch: u32,
    pub(super) current_commitment: &'a str,
    pub(super) next_manifest_hash: &'a str,
    pub(super) next_targets: &'a [VerifiedDocWrapTarget],
    pub(super) collected_keks: &'a tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>,
    pub(super) auth_hashes: Vec<String>,
    pub(super) author: &'a ContainerMutationAuthor,
    pub(super) now_iso: &'a str,
}

fn rotate_link_set_bundle<H, K, C, R>(
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    spec: LinkSetBundleSpec<'_>,
) -> Result<(Value, u32), SyncError>
where
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let prior_entries = recover_prior_document_deks(
        client,
        crypto,
        spec.document_id,
        spec.current_ck_epoch,
        spec.current_commitment,
        spec.bundle,
        spec.collected_keks,
    )?;
    let prior_dek = prior_entries
        .last()
        .filter(|e| e.content_key_epoch == spec.current_ck_epoch)
        .map(|e| e.key_material.clone())
        .ok_or_else(|| SyncError::crypto("missing prior document DEK for link-set rotation"))?;
    let next_ck_epoch = spec
        .current_ck_epoch
        .checked_add(1)
        .ok_or_else(|| SyncError::protocol("contentKeyEpoch overflow"))?;
    let mut new_dek = Zeroizing::new([0_u8; 32]);
    rng.fill_bytes(&mut *new_dek)?;
    let next_commitment =
        derive_document_content_key_commitment(spec.document_id, next_ck_epoch, &new_dek)?;
    let expected_target_refs: Vec<Value> = spec
        .next_targets
        .iter()
        .map(|t| {
            crate::json_obj! {
                "containerId": &t.id,
                "containerManifestHash": &t.manifest_hash,
                "containerKeyEpochId": &t.key_epoch_id,
                "containerKeyEpoch": t.key_epoch,
            }
        })
        .collect();
    let expected_target_hash =
        compute_document_content_key_target_hash(&Value::Array(expected_target_refs))?;
    let (target_envelopes, opening_hashes, computed_target_hash) = wrap_dek_for_targets(
        rng,
        spec.document_id,
        next_ck_epoch,
        &new_dek,
        spec.next_targets,
        spec.collected_keks,
        &expected_target_hash,
    )?;
    let healed = seal_and_sign_healed_bundle(
        crypto,
        rng,
        SealHealedBundleSpec {
            document_id: spec.document_id.to_owned(),
            organization_id: spec.org_id,
            link_set_manifest_hash: spec.next_manifest_hash,
            stale_epoch: spec.current_ck_epoch,
            stale_commitment: spec.current_commitment,
            prior_dek: &prior_dek,
            prior_entries: &prior_entries,
            next_epoch: next_ck_epoch,
            next_commitment,
            new_dek,
            computed_target_hash,
            target_envelopes,
            opening_hashes,
            auth_hashes: spec.auth_hashes,
            author: spec.author,
            signed_at: spec.now_iso,
        },
    )?;
    Ok((healed.request_bundle, next_ck_epoch))
}

fn carry_link_set_bundle<R: RngPort + ?Sized>(
    rng: &mut R,
    spec: &LinkSetBundleSpec<'_>,
) -> Result<(Value, u32), SyncError> {
    let current_dek = crypto_dek::unwrap_document_dek_from_targets(
        spec.document_id,
        spec.current_ck_epoch,
        spec.current_commitment,
        spec.bundle.get("targets").and_then(Value::as_array),
        spec.collected_keks,
    )?
    .ok_or_else(|| {
        SyncError::Crypto(format!(
            "unable to unwrap document {} DEK for link",
            spec.document_id
        ))
    })?;
    let existing_targets = spec
        .bundle
        .get("targets")
        .and_then(Value::as_array)
        .map_or(&[][..], Vec::as_slice);
    let mut envelopes = Vec::with_capacity(spec.next_targets.len());
    let mut refs = Vec::with_capacity(spec.next_targets.len());
    for t in spec.next_targets {
        let env = if let Some(carried) = carry_existing_doc_target_envelope(existing_targets, t) {
            carried
        } else {
            crypto_dek_wrap::wrap_document_dek_for_container(
                rng,
                &crypto_dek_wrap::DocumentDekWrapTarget {
                    document_id: spec.document_id,
                    content_key_epoch: spec.current_ck_epoch,
                    container_id: &t.id,
                    container_manifest_hash: &t.manifest_hash,
                    container_key_epoch_id: &t.key_epoch_id,
                    container_key_epoch: t.key_epoch,
                    container_public_key_b64: t.public_key.for_wrapping()?,
                },
                &current_dek,
            )?
            .to_json()
        };
        refs.push(crate::json_obj! {
            "containerId": &t.id,
            "containerManifestHash": &t.manifest_hash,
            "containerKeyEpochId": &t.key_epoch_id,
            "containerKeyEpoch": t.key_epoch,
        });
        envelopes.push(env);
    }
    let target_hash = compute_document_content_key_target_hash(&Value::Array(refs))?;
    Ok((
        crate::json_obj! {
            "contentKeyCommitment": spec.current_commitment,
            "contentKeyEpoch": spec.current_ck_epoch,
            "linkSetManifestHash": spec.next_manifest_hash,
            "targetHash": target_hash,
            "targets": envelopes,
        },
        spec.current_ck_epoch,
    ))
}

pub(super) fn build_link_set_content_key_bundle<H, K, C, R>(
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    spec: LinkSetBundleSpec<'_>,
) -> Result<(Value, u32), SyncError>
where
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let must_rotate =
        spec.op == DocumentLinkSetOp::Unlink || is_content_key_bundle_stale(spec.doc_proj)?;
    if must_rotate {
        rotate_link_set_bundle(client, crypto, rng, spec)
    } else {
        carry_link_set_bundle(rng, &spec)
    }
}

fn merge_updated_content_key_bundle(
    document_id: &str,
    prev_doc_proj: &Value,
    request_bundle: &Value,
) -> Value {
    let mut ckb = request_bundle.clone();
    if let Some(obj) = ckb.as_object_mut() {
        obj.insert(
            "documentId".to_owned(),
            Value::String(document_id.to_owned()),
        );
        if let Some(prev_ckb) = prev_doc_proj
            .get("contentKeyBundle")
            .and_then(Value::as_object)
        {
            for carry_field in ["sealedKeyring", "predecessorBridge", "signedBundle"] {
                if !obj.contains_key(carry_field)
                    && let Some(val) = prev_ckb.get(carry_field)
                {
                    obj.insert(carry_field.to_owned(), val.clone());
                }
            }
        }
    }
    ckb
}

fn build_updated_kek_targets(
    document_id: &str,
    next_manifest_hash: &str,
    next_targets: &[VerifiedDocWrapTarget],
    request_bundle: &Value,
) -> Value {
    let target_hash = request_bundle
        .get("targetHash")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let linked_ke_ids: Vec<&str> = next_targets
        .iter()
        .map(|t| t.key_epoch_id.as_str())
        .collect();
    let linked_mhs: Vec<&str> = next_targets
        .iter()
        .map(|t| t.manifest_hash.as_str())
        .collect();
    let targets_json: Vec<Value> = next_targets
        .iter()
        .map(|t| {
            crate::json_obj! {
                "containerId": &t.id,
                "containerManifestHash": &t.manifest_hash,
                "containerKeyEpochId": &t.key_epoch_id,
                "containerKeyEpoch": t.key_epoch,
            }
        })
        .collect();
    crate::json_obj! {
        "documentId": document_id,
        "documentKeyTargetHash": target_hash,
        "linkSetManifestHash": next_manifest_hash,
        "linkedContainerKeyEpochIds": linked_ke_ids,
        "linkedContainerManifestHashes": linked_mhs,
        "targets": targets_json,
    }
}

#[allow(clippy::too_many_arguments)]
pub(in crate::sync) fn build_updated_doc_projection(
    document_id: &str,
    target_container_id: &str,
    op: DocumentLinkSetOp,
    prev_doc_proj: &Value,
    target_proj: &Value,
    next_manifest_bundle: &Value,
    next_manifest_hash: &str,
    next_targets: &[VerifiedDocWrapTarget],
    request_bundle: &Value,
) -> Value {
    let mut history: Vec<Value> = prev_doc_proj
        .get("documentManifestHistory")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    if let Some(prev_manifest) = prev_doc_proj.get("documentManifest") {
        history.push(prev_manifest.clone());
    }
    let folders = |list| {
        let folders = prev_doc_proj.get(list).and_then(Value::as_array);
        folders.cloned().unwrap_or_default()
    };
    let is_target = |folder: &Value| {
        linked_folder_leaf_id(folder).or_else(|| folder.get("containerId").and_then(Value::as_str))
            == Some(target_container_id)
    };
    let mut auth_paths: Vec<Value> = folders("authorizingContainerPaths");
    // The target may be among these if this user could not open it before.
    let mut public_paths: Vec<Value> = folders("linkedContainerPublicPaths");
    public_paths.retain(|folder| !is_target(folder));
    match op {
        DocumentLinkSetOp::Link => {
            if !auth_paths.iter().any(is_target) {
                auth_paths.push(target_proj.clone());
            }
        }
        DocumentLinkSetOp::Unlink => {
            auth_paths.retain(|folder| !is_target(folder));
        }
    }
    let mut manifest_paths: Vec<Value> = prev_doc_proj
        .get("documentManifestContainerPaths")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    if let Some(tp) = target_proj.get("path") {
        manifest_paths.push(tp.clone());
    }
    let ckb = merge_updated_content_key_bundle(document_id, prev_doc_proj, request_bundle);
    let kek_targets = build_updated_kek_targets(
        document_id,
        next_manifest_hash,
        next_targets,
        request_bundle,
    );
    let mut updated = prev_doc_proj.clone();
    if let Some(obj) = updated.as_object_mut() {
        obj.insert("documentManifest".to_owned(), next_manifest_bundle.clone());
        obj.insert("documentManifestHistory".to_owned(), Value::Array(history));
        obj.insert(
            "authorizingContainerPaths".to_owned(),
            Value::Array(auth_paths),
        );
        obj.insert(
            "linkedContainerPublicPaths".to_owned(),
            Value::Array(public_paths),
        );
        obj.insert(
            "documentManifestContainerPaths".to_owned(),
            Value::Array(manifest_paths),
        );
        obj.insert("contentKeyBundle".to_owned(), ckb);
        obj.insert("documentKekTargets".to_owned(), kek_targets);
    }
    updated
}

pub(in crate::sync) fn collect_keks_for_link_set<C: BulkCryptoPort + ?Sized>(
    exec: &DefaultSyncLaneExecutor,
    crypto: &C,
    doc_proj: &Value,
    target_proj: &Value,
) -> Result<tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>, SyncError> {
    let mut collected = collect_document_container_keks(
        crypto,
        doc_proj,
        exec.caller_keys(),
        exec.known_container_keks(),
    )?;
    if let Ok(target_keks) = unwrap_container_kek_path_for_mutation(
        crypto,
        target_proj,
        exec.caller_keys(),
        exec.known_container_keks(),
    ) {
        collected.extend(target_keks);
    }
    Ok(collected)
}
