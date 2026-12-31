//! Pure collectors identifying unknown signer user IDs cited inside served
//! projections, principal policy bundles, pulled document updates, and
//! attachment bindings for on-demand peer chain warming.

use tearleads_core::canonical::{ArtifactSigner, StringMap, StringSet, parse_artifact_signer};

use crate::sync::attachments::BlobAttachmentSummaryWire;
use crate::sync::documents::document_sync_types::{DocumentSyncUpdateWire, WriterKeyIdentity};
use crate::sync::runner::executor_chains::TrustedUserChainHistory;
use crate::sync::runner::parse::HistoricalContentKeyBundlesRef;
use crate::sync::runner::parse::trust_parse::{
    SignerTripletRef, for_each_attachment_binding_signer, for_each_policy_bundle_signer,
    for_each_projection_signer, for_each_update_and_bundle_signer,
};
use crate::sync::trust::parse::principal_policy_parse::PolicyBundleWire;
use crate::sync::trust::parse::served_org_parse::ServedProjectionRef;
use crate::sync::validate_path_segment;

/// Collects user IDs whose signer identities appear inside a served
/// `ContainerWriterProjection` or `DocumentWriterProjection` and are not yet
/// present in `signers`.
#[must_use]
pub(crate) fn collect_missing_projection_signer_users(
    projection: ServedProjectionRef<'_>,
    signers: &crate::sync::WriterKeyMap,
) -> Vec<String> {
    collect_missing_projection_signer_users_set(projection, signers, false)
        .into_iter()
        .collect()
}

/// Subset of [`collect_missing_projection_signer_users`] whose missing signers
/// require a non-root enrolled device key (and therefore need `/auth/device-states`).
#[must_use]
pub(in crate::sync) fn collect_missing_projection_device_chain_users(
    projection: ServedProjectionRef<'_>,
    signers: &crate::sync::WriterKeyMap,
) -> StringSet {
    collect_missing_projection_signer_users_set(projection, signers, true)
}

#[inline(never)]
fn collect_missing_projection_signer_users_set(
    projection: ServedProjectionRef<'_>,
    signers: &crate::sync::WriterKeyMap,
    device_only: bool,
) -> StringSet {
    let mut missing = StringSet::new();
    for_each_projection_signer(projection, &mut |triplet| {
        record_missing_signer_triplet_filtered(triplet, signers, device_only, &mut missing);
    });
    missing
}

/// Collects user IDs referenced as signers inside a principal policy bundle
/// (`previousStates` + `currentState`) that are not yet verified in `histories`
/// / `signers`.
#[must_use]
pub(in crate::sync) fn collect_missing_policy_bundle_signer_users(
    bundle: PolicyBundleWire<'_>,
    signers: &crate::sync::WriterKeyMap,
    histories: &StringMap<TrustedUserChainHistory>,
) -> Vec<String> {
    let mut missing = StringSet::new();
    for_each_policy_bundle_signer(bundle, |triplet| {
        let (uid, did, fp) = (triplet.user_id, triplet.device_id, triplet.key_fingerprint);
        if validate_path_segment(uid, "userId").is_err() {
            return;
        }
        let known = match parse_artifact_signer(did) {
            ArtifactSigner::Root => {
                histories.contains_key(uid)
                    || signers.contains_key(&WriterKeyIdentity::new(uid, did, fp))
                    || signers.contains_key(&WriterKeyIdentity::new(uid, "root", fp))
                    || signers.contains_key(&WriterKeyIdentity::new(
                        uid,
                        &format!("signing-key:{fp}"),
                        fp,
                    ))
            }
            ArtifactSigner::Device {
                device_id,
                state_hash,
            } => histories
                .get(uid)
                .and_then(|h| h.resolve_device_citation(device_id, state_hash, fp))
                .is_some(),
        };
        if !known {
            let _ = missing.insert(uid.to_owned());
        }
    });
    missing.into_iter().collect()
}

/// Collects unknown writer user IDs from pulled document updates and served
/// historical content-key bundles.
#[must_use]
pub(in crate::sync) fn collect_missing_update_signer_users(
    updates: &[DocumentSyncUpdateWire],
    bundles: HistoricalContentKeyBundlesRef<'_>,
    signers: &crate::sync::WriterKeyMap,
) -> Vec<String> {
    let mut missing = StringSet::new();
    for_each_update_and_bundle_signer(updates, bundles, |triplet| {
        record_missing_signer_triplet_filtered(triplet, signers, false, &mut missing);
    });
    missing.into_iter().collect()
}

/// Collects unknown signer user IDs from one served attachment binding summary.
#[must_use]
pub(in crate::sync) fn collect_missing_attachment_signer_users(
    binding: &BlobAttachmentSummaryWire,
    signers: &crate::sync::WriterKeyMap,
) -> Vec<String> {
    let mut missing = StringSet::new();
    for_each_attachment_binding_signer(binding, |triplet| {
        record_missing_signer_triplet_filtered(triplet, signers, false, &mut missing);
    });
    missing.into_iter().collect()
}

fn record_missing_signer_triplet_filtered(
    triplet: SignerTripletRef<'_>,
    signers: &crate::sync::WriterKeyMap,
    device_only: bool,
    out: &mut StringSet,
) {
    let (uid, did, fp) = (triplet.user_id, triplet.device_id, triplet.key_fingerprint);
    if validate_path_segment(uid, "userId").is_err() {
        return;
    }
    if device_only && matches!(parse_artifact_signer(did), ArtifactSigner::Root) {
        return;
    }
    let known = signers.contains_key(&WriterKeyIdentity::new(uid, did, fp))
        || (matches!(parse_artifact_signer(did), ArtifactSigner::Root)
            && signers.contains_key(&WriterKeyIdentity::new(uid, "root", fp)));
    if !known {
        let _ = out.insert(uid.to_owned());
    }
}
