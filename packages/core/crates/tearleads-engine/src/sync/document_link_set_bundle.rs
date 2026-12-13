//! Content-key bundle construction (DEK rotation vs envelope carry/wrap) for
//! [`super::document_link_set::mutate_document_link_set`].

use std::collections::BTreeMap;

use serde_json::{Value, json};
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort};
use zeroize::Zeroizing;

use super::SyncError;
use super::crypto_dek::{derive_document_content_key_commitment, unwrap_document_dek_from_targets};
use super::crypto_dek_wrap::{
    DocumentDekWrapTarget, compute_document_content_key_target_hash,
    wrap_document_dek_for_container,
};
use super::document_link_set::DocumentLinkSetOp;
use super::document_link_set_helpers::carry_existing_doc_target_envelope;
use super::document_stale_heal::is_content_key_bundle_stale;
use super::document_stale_heal_seal::{
    SealHealedBundleSpec, seal_and_sign_healed_bundle, wrap_dek_for_targets,
};
use super::document_stale_heal_support::{VerifiedDocWrapTarget, recover_prior_document_deks};
use super::http::SyncHttpClient;
use super::mutations::author::ContainerMutationAuthor;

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
    pub(super) collected_keks: &'a BTreeMap<String, Zeroizing<[u8; 32]>>,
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
        .ok_or_else(|| {
            SyncError::Crypto("missing prior document DEK for link-set rotation".to_owned())
        })?;
    let next_ck_epoch = spec
        .current_ck_epoch
        .checked_add(1)
        .ok_or_else(|| SyncError::Protocol("contentKeyEpoch overflow".to_owned()))?;
    let mut new_dek = Zeroizing::new([0_u8; 32]);
    rng.fill_bytes(&mut *new_dek)?;
    let next_commitment =
        derive_document_content_key_commitment(spec.document_id, next_ck_epoch, &new_dek)?;
    let expected_target_refs: Vec<Value> = spec
        .next_targets
        .iter()
        .map(|t| {
            json!({
                "containerId": t.id,
                "containerManifestHash": t.manifest_hash,
                "containerKeyEpochId": t.key_epoch_id,
                "containerKeyEpoch": t.key_epoch,
            })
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
    let current_dek = unwrap_document_dek_from_targets(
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
            wrap_document_dek_for_container(
                rng,
                &DocumentDekWrapTarget {
                    document_id: spec.document_id,
                    content_key_epoch: spec.current_ck_epoch,
                    container_id: &t.id,
                    container_manifest_hash: &t.manifest_hash,
                    container_key_epoch_id: &t.key_epoch_id,
                    container_key_epoch: t.key_epoch,
                    container_public_key_b64: &t.key_public_key,
                },
                &current_dek,
            )?
            .to_json()
        };
        refs.push(json!({
            "containerId": t.id,
            "containerManifestHash": t.manifest_hash,
            "containerKeyEpochId": t.key_epoch_id,
            "containerKeyEpoch": t.key_epoch,
        }));
        envelopes.push(env);
    }
    let target_hash = compute_document_content_key_target_hash(&Value::Array(refs))?;
    Ok((
        json!({
            "contentKeyCommitment": spec.current_commitment,
            "contentKeyEpoch": spec.current_ck_epoch,
            "linkSetManifestHash": spec.next_manifest_hash,
            "targetHash": target_hash,
            "targets": envelopes,
        }),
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
