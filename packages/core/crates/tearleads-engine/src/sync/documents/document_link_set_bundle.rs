//! Content-key bundle construction (DEK rotation vs envelope carry/wrap) for
//! [`crate::sync::documents::document_link_set::mutate_document_link_set`].

use std::fmt;

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use zeroize::Zeroizing;

use super::document_link_set::DocumentLinkSetOp;
use super::document_link_set_load::{VerifiedLinkSetContainer, VerifiedLinkSetDocument};
use super::document_link_set_parse::{
    carry_existing_doc_target_envelope, doc_content_key_bundle, wrap_target_ref_json,
};
use super::document_stale_heal::is_content_key_bundle_stale;
use super::document_stale_heal_parse::{parse_active_bundle, parse_stale_content_key_bundle};
use super::document_stale_heal_seal::{
    SealHealedBundleSpec, seal_and_sign_healed_bundle, wrap_dek_for_targets,
};
use super::document_stale_heal_support::{
    VerifiedDocWrapTarget, collect_document_container_keks, recover_prior_document_deks,
};
use crate::sync::SyncError;
use crate::sync::ids::DocumentId;
use crate::sync::keys::crypto_dek::{
    derive_document_content_key_commitment, unwrap_document_dek_from_parsed_targets,
};
use crate::sync::keys::crypto_dek_wrap::{self, compute_document_content_key_target_hash};
use crate::sync::mutations::author::ContainerMutationAuthor;
use crate::sync::mutations::wraps::unwrap_container_kek_path_for_mutation;
use crate::sync::mutations::{ContainerProjectionWire, DocumentProjectionWire};
use crate::sync::runner::executor::DefaultSyncLaneExecutor;
use crate::sync::transport::http::SyncHttpClient;

/// Whether a change is still called for by this device's rows, once so many
/// requests were sent, and by a verified head.
type StillWanted<'a, S> =
    &'a dyn Fn(&mut S, usize, &VerifiedLinkSetDocument) -> Result<bool, SyncError>;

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
        head: &VerifiedLinkSetDocument,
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

/// Assembled `contentKeyBundle` request payload and resulting content-key epoch.
pub(in crate::sync::documents) struct BuiltLinkSetBundle {
    pub(in crate::sync::documents) request_bundle: Value,
    pub(in crate::sync::documents) final_ck_epoch: u32,
}

pub(super) struct LinkSetBundleSpec<'a> {
    pub(super) document_id: &'a str,
    pub(super) org_id: &'a str,
    pub(super) op: DocumentLinkSetOp,
    pub(super) doc_proj: &'a VerifiedLinkSetDocument,
    pub(super) current_ck_epoch: u32,
    pub(super) current_commitment: &'a str,
    pub(super) next_manifest_hash: &'a str,
    pub(super) next_targets: &'a [VerifiedDocWrapTarget],
    pub(super) collected_keks: &'a tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>,
    pub(super) auth_hashes: Vec<String>,
    pub(super) author: &'a ContainerMutationAuthor,
    pub(super) now_iso: &'a str,
}

pub(super) fn build_link_set_content_key_bundle<S, H, K, C, R>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    spec: LinkSetBundleSpec<'_>,
) -> Result<BuiltLinkSetBundle, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let raw_doc = spec.doc_proj.as_raw();
    let must_rotate = spec.op == DocumentLinkSetOp::Unlink || is_content_key_bundle_stale(raw_doc)?;
    if !must_rotate {
        return carry_link_set_bundle(rng, &spec);
    }
    let bundle = doc_content_key_bundle(raw_doc)
        .ok_or_else(|| SyncError::protocol("doc projection missing contentKeyBundle"))?;
    let parsed_bundle = parse_stale_content_key_bundle(bundle)?;
    let prior_entries = recover_prior_document_deks(
        storage,
        client,
        crypto,
        (
            spec.document_id,
            spec.current_ck_epoch,
            spec.current_commitment,
        ),
        &parsed_bundle,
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
    let expected_target_refs: Vec<Value> =
        spec.next_targets.iter().map(wrap_target_ref_json).collect();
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
    Ok(BuiltLinkSetBundle {
        request_bundle: healed.request_bundle,
        final_ck_epoch: next_ck_epoch,
    })
}

fn carry_link_set_bundle<R: RngPort + ?Sized>(
    rng: &mut R,
    spec: &LinkSetBundleSpec<'_>,
) -> Result<BuiltLinkSetBundle, SyncError> {
    let raw_doc = spec.doc_proj.as_raw();
    let active = parse_active_bundle(raw_doc)?;
    let current_dek = unwrap_document_dek_from_parsed_targets(
        DocumentId::new(spec.document_id),
        active.epoch,
        active.commitment,
        &active.targets,
        spec.collected_keks,
    )?
    .ok_or_else(|| {
        SyncError::Crypto(format!(
            "unable to unwrap document {} DEK for link",
            spec.document_id
        ))
    })?;
    let mut envelopes = Vec::with_capacity(spec.next_targets.len());
    let mut refs = Vec::with_capacity(spec.next_targets.len());
    for t in spec.next_targets {
        let env = if let Some(carried) = carry_existing_doc_target_envelope(raw_doc, t) {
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
        refs.push(wrap_target_ref_json(t));
        envelopes.push(env);
    }
    let target_hash = compute_document_content_key_target_hash(&Value::Array(refs))?;
    Ok(BuiltLinkSetBundle {
        request_bundle: crate::json_obj! {
            "contentKeyCommitment": spec.current_commitment,
            "contentKeyEpoch": spec.current_ck_epoch,
            "linkSetManifestHash": spec.next_manifest_hash,
            "targetHash": target_hash,
            "targets": envelopes,
        },
        final_ck_epoch: spec.current_ck_epoch,
    })
}

pub(in crate::sync::documents) fn collect_keks_for_link_set<C: BulkCryptoPort + ?Sized>(
    exec: &DefaultSyncLaneExecutor,
    crypto: &C,
    doc_proj: &VerifiedLinkSetDocument,
    target_proj: &VerifiedLinkSetContainer,
) -> Result<tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>, SyncError> {
    let mut collected = collect_document_container_keks(
        crypto,
        DocumentProjectionWire::from_wire(doc_proj.as_raw()),
        exec.caller_keys(),
        exec.known_container_keks(),
    )?;
    if let Ok(target_keks) = unwrap_container_kek_path_for_mutation(
        crypto,
        ContainerProjectionWire::from_wire(target_proj.as_raw()),
        exec.caller_keys(),
        exec.known_container_keks(),
    ) {
        collected.extend(target_keks);
    }
    Ok(collected)
}
