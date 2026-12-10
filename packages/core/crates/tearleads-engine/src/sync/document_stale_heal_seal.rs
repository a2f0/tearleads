//! Target-wrapping, predecessor-bridge/keyring sealing, and writer-signed
//! `DocumentContentKeyBundle` assembly for stale document content-key healing.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::{Value, json};
use tearleads_client::ports::{BulkCryptoPort, RngPort};
use tearleads_core::keying::base64::encode_canonical_base64;
use zeroize::Zeroizing;

use super::SyncError;
use super::crypto_dek_seal::{
    DocumentDekKeyringEntryInput, SealDocumentDekBridgeInput, seal_document_dek_keyring,
    seal_document_dek_predecessor_bridge,
};
use super::crypto_dek_wrap::{
    DocumentDekWrapTarget, compute_document_content_key_target_hash,
    compute_document_dek_bridge_hash, compute_document_dek_keyring_hash,
    sign_document_content_key_bundle, wrap_document_dek_for_container,
};
use super::crypto_kek::derive_container_kek_wrapping_key_pair;
use super::document_stale_heal::ResolvedStaleHealMaterial;
use super::document_stale_heal_support::VerifiedDocWrapTarget;
use super::mutations::author::ContainerMutationAuthor;
use super::projections::verify_signed_document_content_key_bundle;

pub(super) fn wrap_dek_for_targets<R: RngPort + ?Sized>(
    rng: &mut R,
    document_id: &str,
    next_epoch: u32,
    new_dek: &[u8; 32],
    verified_targets: &[VerifiedDocWrapTarget],
    collected_keks: &BTreeMap<String, Zeroizing<[u8; 32]>>,
    expected_target_hash: &str,
) -> Result<(Vec<Value>, Vec<String>, String), SyncError> {
    let mut target_envelopes = Vec::with_capacity(verified_targets.len());
    let mut target_refs = Vec::with_capacity(verified_targets.len());
    let mut opening_hashes = BTreeSet::new();
    for target in verified_targets {
        if let Some(kek) = collected_keks.get(&target.key_epoch_id) {
            let pair = derive_container_kek_wrapping_key_pair(&target.id, kek)?;
            if encode_canonical_base64(&pair.public_key) != target.key_public_key {
                return Err(SyncError::Crypto(format!(
                    "container {} public key disagrees with held KEK",
                    target.id
                )));
            }
        }
        let env = wrap_document_dek_for_container(
            rng,
            &DocumentDekWrapTarget {
                document_id,
                content_key_epoch: next_epoch,
                container_id: &target.id,
                container_manifest_hash: &target.manifest_hash,
                container_key_epoch_id: &target.key_epoch_id,
                container_key_epoch: target.key_epoch,
                container_public_key_b64: &target.key_public_key,
            },
            new_dek,
        )?;
        let _ = opening_hashes.insert(target.manifest_hash.clone());
        target_refs.push(env.target_ref_json());
        target_envelopes.push(env.to_json());
    }
    let computed_target_hash =
        compute_document_content_key_target_hash(&Value::Array(target_refs))?;
    if computed_target_hash != expected_target_hash {
        return Err(SyncError::Crypto(
            "document stale-heal targetHash disagrees with documentKekTargets".to_owned(),
        ));
    }
    Ok((
        target_envelopes,
        opening_hashes.into_iter().collect(),
        computed_target_hash,
    ))
}

pub(super) struct SealHealedBundleSpec<'a> {
    pub(super) document_id: String,
    pub(super) organization_id: &'a str,
    pub(super) link_set_manifest_hash: &'a str,
    pub(super) stale_epoch: u32,
    pub(super) stale_commitment: &'a str,
    pub(super) prior_dek: &'a [u8; 32],
    pub(super) prior_entries: &'a [DocumentDekKeyringEntryInput],
    pub(super) next_epoch: u32,
    pub(super) next_commitment: String,
    pub(super) new_dek: Zeroizing<[u8; 32]>,
    pub(super) computed_target_hash: String,
    pub(super) target_envelopes: Vec<Value>,
    pub(super) opening_hashes: Vec<String>,
    pub(super) auth_hashes: Vec<String>,
    pub(super) author: &'a ContainerMutationAuthor,
    pub(super) signed_at: &'a str,
}

pub(super) fn seal_and_sign_healed_bundle<C: BulkCryptoPort + ?Sized, R: RngPort + ?Sized>(
    crypto: &C,
    rng: &mut R,
    spec: SealHealedBundleSpec<'_>,
) -> Result<ResolvedStaleHealMaterial, SyncError> {
    let bridge = seal_document_dek_predecessor_bridge(
        crypto,
        rng,
        &SealDocumentDekBridgeInput {
            document_id: &spec.document_id,
            predecessor_epoch: spec.stale_epoch,
            predecessor_commitment: spec.stale_commitment,
            predecessor_dek: spec.prior_dek,
            successor_epoch: spec.next_epoch,
            successor_commitment: &spec.next_commitment,
            successor_dek: &spec.new_dek,
        },
    )?;
    let bridge_json = bridge.to_json();
    let bridge_hash = compute_document_dek_bridge_hash(&bridge_json)?;

    let keyring = seal_document_dek_keyring(
        crypto,
        rng,
        &spec.document_id,
        spec.next_epoch,
        &spec.next_commitment,
        &spec.new_dek,
        spec.prior_entries,
    )?;
    let keyring_json = keyring.to_json();
    let keyring_hash = compute_document_dek_keyring_hash(&keyring_json)?;

    let signed_bundle = sign_document_content_key_bundle(
        rng,
        &json!({
            "version": 1,
            "documentId": spec.document_id,
            "organizationId": spec.organization_id,
            "linkSetManifestHash": spec.link_set_manifest_hash,
            "openingContainerManifestHashes": spec.opening_hashes,
            "authorizingManifestHashes": spec.auth_hashes,
            "contentKeyEpoch": spec.next_epoch,
            "contentKeyCommitment": spec.next_commitment,
            "predecessorBridgeHash": bridge_hash,
            "sealedKeyringHash": keyring_hash,
            "signerUserId": spec.author.signer_user_id,
            "signerDeviceId": spec.author.signer_device_id,
            "signerKeyFingerprint": spec.author.signer_key_fingerprint(),
            "signedAt": spec.signed_at,
        }),
        &spec.author.signer_secret_key,
    )?;
    let request_bundle = json!({
        "contentKeyCommitment": spec.next_commitment,
        "contentKeyEpoch": spec.next_epoch,
        "linkSetManifestHash": spec.link_set_manifest_hash,
        "predecessorBridge": bridge_json,
        "sealedKeyring": keyring_json,
        "signedBundle": signed_bundle.signed_bundle,
        "targetHash": spec.computed_target_hash,
        "targets": spec.target_envelopes,
    });
    let mut response_bundle = request_bundle.clone();
    if let Some(obj) = response_bundle.as_object_mut() {
        obj.insert(
            "documentId".to_owned(),
            Value::String(spec.document_id.clone()),
        );
    }
    let _ = verify_signed_document_content_key_bundle(
        &response_bundle,
        &spec.author.signer_public_key,
        spec.organization_id,
        true,
    )?;
    Ok(ResolvedStaleHealMaterial {
        document_id: spec.document_id,
        new_dek: spec.new_dek,
        content_key_epoch: spec.next_epoch,
        content_key_commitment: spec.next_commitment,
        request_bundle,
        response_bundle,
    })
}
