//! Pure collectors identifying unknown signer user IDs cited inside served
//! projections, principal policy bundles, pulled document updates, and
//! attachment bindings for on-demand peer chain warming.

use serde_json::Value;
use tearleads_core::canonical::{ArtifactSigner, StringMap, StringSet, parse_artifact_signer};

use crate::sync::attachments::BlobAttachmentSummaryWire;
use crate::sync::documents::document_sync_types::{DocumentSyncUpdateWire, WriterKeyIdentity};
use crate::sync::runner::executor_chains::TrustedUserChainHistory;
use crate::sync::validate_path_segment;

/// Collects user IDs whose signer identities appear inside a served
/// `ContainerWriterProjection` or `DocumentWriterProjection` and are not yet
/// present in `signers`.
#[must_use]
pub(crate) fn collect_missing_projection_signer_users(
    projection: &Value,
    signers: &crate::sync::WriterKeyMap,
) -> Vec<String> {
    let mut missing = StringSet::new();
    collect_projection_signer_users_inner(projection, signers, false, &mut missing);
    missing.into_iter().collect()
}

/// Subset of [`collect_missing_projection_signer_users`] whose missing signers
/// require a non-root enrolled device key (and therefore need `/auth/device-states`).
#[must_use]
pub(in crate::sync) fn collect_missing_projection_device_chain_users(
    projection: &Value,
    signers: &crate::sync::WriterKeyMap,
) -> StringSet {
    let mut missing = StringSet::new();
    collect_projection_signer_users_inner(projection, signers, true, &mut missing);
    missing
}

fn collect_projection_signer_users_inner(
    projection: &Value,
    signers: &crate::sync::WriterKeyMap,
    device_only: bool,
    out: &mut StringSet,
) {
    let mut visit_array = |arr: Option<&Vec<Value>>| {
        for bundle in arr.into_iter().flatten() {
            collect_bundle_event_signer(bundle, signers, device_only, out);
        }
    };
    for field in [
        "path",
        "documentManifestHistory",
        "documentContainerManifestHistory",
    ] {
        visit_array(projection.get(field).and_then(Value::as_array));
    }
    for level in projection
        .get("containerKeks")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        visit_array(
            level
                .get("containerManifestHistory")
                .and_then(Value::as_array),
        );
    }
    for p in projection
        .get("linkedContainerPublicPaths")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        visit_array(p.get("path").and_then(Value::as_array));
    }
    for p in projection
        .get("documentManifestContainerPaths")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        visit_array(p.as_array());
    }
    if let Some(m) = projection.get("documentManifest") {
        collect_bundle_event_signer(m, signers, device_only, out);
    }
    if let Some(deletion) = projection.get("deletion") {
        collect_bundle_event_signer(deletion, signers, device_only, out);
    }
    if let Some(signed_bundle) = projection
        .get("contentKeyBundle")
        .and_then(|b| b.get("signedBundle"))
    {
        record_missing_signer_triplet_filtered(
            signed_bundle,
            "signerUserId",
            "signerDeviceId",
            "signerKeyFingerprint",
            signers,
            device_only,
            out,
        );
    }
    for p in projection
        .get("authorizingContainerPaths")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        collect_projection_signer_users_inner(p, signers, device_only, out);
    }
}

fn collect_bundle_event_signer(
    bundle: &Value,
    signers: &crate::sync::WriterKeyMap,
    device_only: bool,
    out: &mut StringSet,
) {
    if let Some(ev) = bundle.get("event").and_then(|e| e.get("event")) {
        record_missing_signer_triplet_filtered(
            ev,
            "signerUserId",
            "signerDeviceId",
            "signerKeyFingerprint",
            signers,
            device_only,
            out,
        );
    }
}

/// Collects user IDs referenced as signers inside a principal policy bundle
/// (`previousStates` + `currentState`) that are not yet verified in `histories`
/// / `signers`.
#[must_use]
pub(in crate::sync) fn collect_missing_policy_bundle_signer_users(
    bundle: &Value,
    signers: &crate::sync::WriterKeyMap,
    histories: &StringMap<TrustedUserChainHistory>,
) -> Vec<String> {
    let mut missing = StringSet::new();
    let mut check_state = |state: &Value| {
        let (Some(uid), Some(did), Some(fp)) = (
            state.get("signerUserId").and_then(Value::as_str),
            state.get("signerDeviceId").and_then(Value::as_str),
            state
                .get("signerUserKeyFingerprint")
                .and_then(Value::as_str),
        ) else {
            return;
        };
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
    };
    if let Some(prev) = bundle.get("previousStates").and_then(Value::as_array) {
        for entry in prev {
            if let Some(st) = entry.get("state") {
                check_state(st);
            }
        }
    }
    if let Some(cur) = bundle.get("currentState") {
        check_state(cur);
    }
    missing.into_iter().collect()
}

/// Collects unknown writer user IDs from pulled document updates and served
/// historical content-key bundles.
#[must_use]
pub(in crate::sync) fn collect_missing_update_signer_users(
    updates: &[DocumentSyncUpdateWire],
    bundles: &[Value],
    signers: &crate::sync::WriterKeyMap,
) -> Vec<String> {
    let mut missing = StringSet::new();
    for update in updates {
        record_missing_signer_triplet(
            &update.write_header,
            "writerUserId",
            "writerDeviceId",
            "writerKeyFingerprint",
            signers,
            &mut missing,
        );
    }
    for bundle in bundles {
        if let Some(sb) = bundle.get("signedBundle") {
            record_missing_signer_triplet(
                sb,
                "signerUserId",
                "signerDeviceId",
                "signerKeyFingerprint",
                signers,
                &mut missing,
            );
        }
    }
    missing.into_iter().collect()
}

/// Collects unknown signer user IDs from one served attachment binding summary.
#[must_use]
pub(in crate::sync) fn collect_missing_attachment_signer_users(
    binding: &BlobAttachmentSummaryWire,
    signers: &crate::sync::WriterKeyMap,
) -> Vec<String> {
    let mut missing = StringSet::new();
    if let Some(ev) = binding.binding_event.get("event") {
        record_missing_signer_triplet(
            ev,
            "signerUserId",
            "signerDeviceId",
            "signerKeyFingerprint",
            signers,
            &mut missing,
        );
    }
    record_missing_signer_triplet(
        &binding.write_header,
        "writerUserId",
        "writerDeviceId",
        "writerKeyFingerprint",
        signers,
        &mut missing,
    );
    missing.into_iter().collect()
}

fn record_missing_signer_triplet(
    obj: &Value,
    user_field: &str,
    device_field: &str,
    fp_field: &str,
    signers: &crate::sync::WriterKeyMap,
    out: &mut StringSet,
) {
    record_missing_signer_triplet_filtered(
        obj,
        user_field,
        device_field,
        fp_field,
        signers,
        false,
        out,
    );
}

fn record_missing_signer_triplet_filtered(
    obj: &Value,
    user_field: &str,
    device_field: &str,
    fp_field: &str,
    signers: &crate::sync::WriterKeyMap,
    device_only: bool,
    out: &mut StringSet,
) {
    let (Some(uid), Some(did), Some(fp)) = (
        obj.get(user_field).and_then(Value::as_str),
        obj.get(device_field).and_then(Value::as_str),
        obj.get(fp_field).and_then(Value::as_str),
    ) else {
        return;
    };
    if uid.is_empty()
        || did.is_empty()
        || fp.is_empty()
        || validate_path_segment(uid, "userId").is_err()
    {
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
