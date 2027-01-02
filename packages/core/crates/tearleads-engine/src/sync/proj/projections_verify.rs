//! Cryptographic verification of signed document content-key bundles via
//! `tearleads-core`, settling ML-DSA-87 obligations FIRST.

use serde_json::Value;
use tearleads_core::keying::document::{
    DocumentContentKeyBundleInput, SealedText, verify_document_content_key_bundle,
};
use tearleads_core::keying::{Obligations, read_artifacts};

use crate::sync::ids::{ManifestHash, OrganizationId};
use crate::sync::proj::projections_bundle_parse::DocumentContentKeyBundleWire;
use crate::sync::{SyncError, artifact_from_json, hex_lower, verify_obligations};

/// Verified summary of a signed document content-key bundle.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedDocumentKeyBundleSummary {
    /// Server document ID.
    pub document_id: String,
    /// Owning organization ID.
    pub organization_id: String,
    /// Positive content-key epoch.
    pub content_key_epoch: u32,
    /// 64-hex `contentKeyCommitment`.
    pub content_key_commitment: String,
    /// 64-hex `linkSetManifestHash`.
    pub link_set_manifest_hash: String,
    /// 64-hex bundle hash.
    pub bundle_hash: String,
}

/// Cryptographically verifies a signed `DocumentContentKeyBundleResponse`
/// (including `signedBundle`, `predecessorBridge`, `sealedKeyring`, and
/// ML-DSA-87 signature obligations settled FIRST). It does not say who may sign
/// the bundle: use it on a bundle that this device signed itself.
///
/// # Errors
/// Returns [`SyncError`] on shape, signature, commitment, bridge, or keyring refusal.
pub(crate) fn verify_signed_document_content_key_bundle(
    bundle: &DocumentContentKeyBundleWire<'_>,
    signer_public_key: &[u8],
    expected_organization_id: OrganizationId<'_>,
    require_sealed_keyring: bool,
) -> Result<VerifiedDocumentKeyBundleSummary, SyncError> {
    verify_content_key_bundle_signature(
        bundle,
        signer_public_key,
        expected_organization_id,
        None,
        require_sealed_keyring,
    )
}

/// Verifies what a bundle's signature covers, not who may sign it: a served
/// bundle has to pass `verify_content_key_bundle`. A bundle that a non-rotating
/// `document.link` carried was signed for `expected_opening_manifest_hash`.
///
/// # Errors
/// Returns [`SyncError`] on shape, signature, commitment, bridge, or keyring refusal.
pub(in crate::sync) fn verify_content_key_bundle_signature(
    bundle: &DocumentContentKeyBundleWire<'_>,
    signer_public_key: &[u8],
    expected_organization_id: OrganizationId<'_>,
    expected_opening_manifest_hash: Option<ManifestHash<'_>>,
    require_sealed_keyring: bool,
) -> Result<VerifiedDocumentKeyBundleSummary, SyncError> {
    let expected_signed_hash = expected_opening_manifest_hash
        .unwrap_or(bundle.link_set_manifest_hash)
        .as_str();

    let expected = crate::json_obj! {
        "expectedDocumentId": bundle.document_id.as_str(),
        "expectedOrganizationId": expected_organization_id.as_str(),
        "expectedContentKeyCommitment": bundle.content_key_commitment,
        "expectedLinkSetManifestHash": expected_signed_hash,
    };
    let bundle_art = artifact_from_json(bundle.signed_bundle)?;
    let expected_art = artifact_from_json(&expected)?;
    let bridge_art = artifact_from_json(bundle.predecessor_bridge.unwrap_or(&Value::Null))?;
    let keyring_art = artifact_from_json(bundle.sealed_keyring.unwrap_or(&Value::Null))?;
    let req_kr_art = artifact_from_json(&Value::Bool(require_sealed_keyring))?;

    let mut obligations = Obligations::new();
    let res = read_artifacts(
        [
            (Some(&bundle_art), "signedBundle"),
            (Some(&expected_art), "expected"),
            (Some(&bridge_art), "predecessorBridge"),
            (Some(&keyring_art), "sealedKeyring"),
            (Some(&req_kr_art), "requireSealedKeyring"),
        ],
        |[bundle_v, exp_v, bridge_v, kr_v, req_kr_v]| {
            let verified = verify_document_content_key_bundle(
                &DocumentContentKeyBundleInput {
                    bundle: bundle_v,
                    signer_public_key,
                    expected: exp_v,
                    expected_content_key_epoch: f64::from(bundle.content_key_epoch),
                    predecessor_bridge: bridge_v,
                    sealed_keyring: kr_v,
                    require_sealed_keyring: req_kr_v,
                    sealed_text: SealedText::Whole,
                },
                &mut obligations,
            )?;
            Ok(hex_lower(&verified.bundle_hash))
        },
    )?;
    // Settle ML-DSA-87 obligations BEFORE surfacing post-signature bridge/keyring refusals.
    verify_obligations(&obligations)?;
    let bundle_hash = res?;

    Ok(VerifiedDocumentKeyBundleSummary {
        document_id: bundle.document_id.as_str().to_owned(),
        organization_id: expected_organization_id.as_str().to_owned(),
        content_key_epoch: bundle.content_key_epoch,
        content_key_commitment: bundle.content_key_commitment.to_owned(),
        link_set_manifest_hash: bundle.link_set_manifest_hash.as_str().to_owned(),
        bundle_hash,
    })
}
