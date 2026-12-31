//! Offline cryptographic verification and persistence of root-key-signed
//! epoch-1 `container.create` proofs (`personal_root_proofs`).
//!
//! A backup file can be modified by anyone who holds it, so nothing in the
//! engine trusts a `personal_root_proofs` row on faith. Every reader
//! re-verifies the ML-DSA-87 signature, canonical body hash, epoch-1 root
//! topology (`parentContainerId == null`, `systemSlot == null`,
//! `previousManifestHash == null`), root signer identity, personal-organization
//! binding (`organizationId == derive_registration_organization_id(rootId)`),
//! and non-superseded status against the active user's own root signing public
//! key.

use serde_json::Value;
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::checkpoints::get_access_manifest_checkpoint;
use tearleads_client::repos::containers::{
    PersonalRootProof, VerifiedSessionRoot, get_personal_root_proof,
    is_container_binding_superseded, upsert_personal_root_proof,
};
use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, get_trusted_user_identity_pin,
};
use tearleads_client::repos::verified_manifests::list_object_manifest_bundles;
use tearleads_core::canonical::{ArtifactSigner, StringMap, parse_artifact_signer};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_core::keying::container::access::{AccessEventBody, verify_signed_access_event};
use tearleads_core::keying::{Obligations, read_artifacts};
use tearleads_core::pqc::ML_DSA87_PUBLIC_KEY_BYTES;

use crate::sync::crawl::local_root_reconcile::{
    collect_projection_bundles_by_hash, is_personal_root, trace_create_manifest_bundle,
};
use crate::sync::proj::projections_wire::{
    complete_served_access_manifest_bundle, compute_access_manifest_bundle_digest,
};
use crate::sync::{SyncError, artifact_from_json, hex_lower, verify_obligations};

const MAX_ROOT_HISTORY: i64 = 2_048;

/// Outcome of trying to backfill `personal_root_proofs` from local manifests.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PersonalRootProofBackfill {
    /// A verifiable proof is stored (already present or extracted locally).
    Stored,
    /// The birth event is on record and was not signed by the user's root key.
    NotRootKeySigned,
    /// Stored manifest history does not reach epoch-1 `container.create`.
    BirthEventMissing,
}

/// Loads this device's verified manifest bundles for `(organization_id, container_id)`
/// alongside the pinned checkpoint head bundle, if present.
pub(crate) fn load_verified_container_manifest_bundles<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
    container_id: &str,
) -> Result<Option<(String, StringMap<Value>)>, SyncError> {
    let Some(pinned) =
        get_access_manifest_checkpoint(storage, "container", organization_id, container_id)?
    else {
        return Ok(None);
    };
    let rows = list_object_manifest_bundles(
        storage,
        organization_id,
        "container",
        container_id,
        MAX_ROOT_HISTORY,
    )?;
    let mut bundles: StringMap<Value> = StringMap::new();
    for row in rows {
        if let Ok(served) = serde_json::from_str::<Value>(&row.bundle_json)
            && compute_access_manifest_bundle_digest(&served)
                .is_ok_and(|digest| digest == row.bundle_digest)
            && let Ok(bundle) = complete_served_access_manifest_bundle(&served)
            && bundle.get("manifestHash").and_then(Value::as_str)
                == Some(row.manifest_hash.as_str())
        {
            let _ = bundles.insert(row.manifest_hash, bundle);
        }
    }
    Ok(bundles
        .contains_key(&pinned.manifest_hash)
        .then_some((pinned.manifest_hash, bundles)))
}

/// Cryptographically verifies a [`PersonalRootProof`] against
/// `root_signing_public_key`, returning the signed `signerUserId` on success.
#[must_use]
pub fn verify_personal_root_proof(
    proof: &PersonalRootProof,
    root_signing_public_key: &[u8],
) -> Option<String> {
    if root_signing_public_key.len() != ML_DSA87_PUBLIC_KEY_BYTES
        || !is_personal_root(&proof.organization_id, &proof.container_id)
        || proof.signer_user_id.is_empty()
    {
        return None;
    }
    let root_fp = hex_lower(&sha256_bytes(root_signing_public_key));
    if proof.signer_key_fingerprint != root_fp {
        return None;
    }
    let event: Value = serde_json::from_str(&proof.event_json).ok()?;
    let body: Value = serde_json::from_str(&proof.body_json).ok()?;
    let event_obj = event.as_object()?;
    let body_obj = body.as_object()?;
    let parsed_event = PersonalRootCreateEvent {
        signer_device_id: event_obj.get("signerDeviceId").and_then(Value::as_str)?,
        event_type: event_obj.get("eventType").and_then(Value::as_str),
        object_kind: event_obj.get("objectKind").and_then(Value::as_str),
        object_id: event_obj.get("objectId").and_then(Value::as_str),
        organization_id: event_obj.get("organizationId").and_then(Value::as_str),
        has_previous_manifest_hash: event_obj
            .get("previousManifestHash")
            .is_some_and(|v| !v.is_null()),
        signer_user_id: event_obj.get("signerUserId").and_then(Value::as_str),
        signer_key_fingerprint: event_obj
            .get("signerKeyFingerprint")
            .and_then(Value::as_str),
    };
    let parsed_body = PersonalRootCreateBody {
        event_type: body_obj.get("eventType").and_then(Value::as_str),
        has_parent_container_id: body_obj
            .get("parentContainerId")
            .is_some_and(|v| !v.is_null()),
        has_parent_manifest_hash: body_obj
            .get("parentManifestHash")
            .is_some_and(|v| !v.is_null()),
        has_system_slot: body_obj.get("systemSlot").is_some_and(|v| !v.is_null()),
    };
    if !matches_personal_root_event(&parsed_event, proof, &root_fp)
        || !matches_personal_root_body(&parsed_body)
    {
        return None;
    }
    let ev_art = artifact_from_json(&event).ok()?;
    let body_art = artifact_from_json(&body).ok()?;
    let mut obligations = Obligations::new();
    let verified = read_artifacts(
        [(Some(&body_art), "body"), (Some(&ev_art), "event")],
        |[body_val, ev_val]| {
            verify_signed_access_event(
                AccessEventBody::Value(body_val),
                ev_val,
                root_signing_public_key,
                &mut obligations,
            )
            .map(|_| ())
        },
    )
    .ok()?;
    verified.ok()?;
    verify_obligations(&obligations).ok()?;
    Some(proof.signer_user_id.clone())
}

struct PersonalRootCreateEvent<'a> {
    signer_device_id: &'a str,
    event_type: Option<&'a str>,
    object_kind: Option<&'a str>,
    object_id: Option<&'a str>,
    organization_id: Option<&'a str>,
    has_previous_manifest_hash: bool,
    signer_user_id: Option<&'a str>,
    signer_key_fingerprint: Option<&'a str>,
}

struct PersonalRootCreateBody<'a> {
    event_type: Option<&'a str>,
    has_parent_container_id: bool,
    has_parent_manifest_hash: bool,
    has_system_slot: bool,
}

fn matches_personal_root_event(
    event: &PersonalRootCreateEvent<'_>,
    proof: &PersonalRootProof,
    root_fp: &str,
) -> bool {
    let root_device_ok = parse_artifact_signer(event.signer_device_id) == ArtifactSigner::Root
        && event
            .signer_device_id
            .strip_prefix("signing-key:")
            .is_none_or(|suffix| suffix == root_fp);
    root_device_ok
        && event.event_type == Some("container.create")
        && event.object_kind == Some("container")
        && event.object_id == Some(proof.container_id.as_str())
        && event.organization_id == Some(proof.organization_id.as_str())
        && !event.has_previous_manifest_hash
        && event.signer_user_id == Some(proof.signer_user_id.as_str())
        && event.signer_key_fingerprint == Some(root_fp)
}

fn matches_personal_root_body(body: &PersonalRootCreateBody<'_>) -> bool {
    body.event_type == Some("container.create")
        && !body.has_parent_container_id
        && !body.has_parent_manifest_hash
        && !body.has_system_slot
}

/// Checks whether `(organization_id, container_id)` has a non-superseded
/// `personal_root_proofs` row that verifies cryptographically under either the
/// caller-supplied `root_signing_public_key` (offline before first sign-in) or
/// a local `SelfPin` in `trusted_user_identity_pins`.
///
/// # Errors
/// Returns [`SyncError`] on SQLite failure.
pub(super) fn verified_personal_root_proof_creator<S: StoragePort + ?Sized>(
    storage: &mut S,
    trust_domain: &str,
    organization_id: &str,
    container_id: &str,
    root_signing_public_key: Option<&[u8]>,
) -> Result<Option<String>, SyncError> {
    if !is_personal_root(organization_id, container_id)
        || is_container_binding_superseded(storage, container_id, organization_id)?
    {
        return Ok(None);
    }
    let Some(proof) = get_personal_root_proof(storage, organization_id, container_id)? else {
        return Ok(None);
    };
    if let Some(pk) = root_signing_public_key {
        let pk_fp = hex_lower(&sha256_bytes(pk));
        if let Some(pin) =
            get_trusted_user_identity_pin(storage, trust_domain, &proof.signer_user_id)?
            && pin.provenance == IdentityPinProvenance::SelfPin
            && pin.signing_key_fingerprint != pk_fp
        {
            return Ok(None);
        }
        return Ok(verify_personal_root_proof(&proof, pk));
    }
    let Some(pin) = get_trusted_user_identity_pin(storage, trust_domain, &proof.signer_user_id)?
    else {
        return Ok(None);
    };
    if pin.provenance != IdentityPinProvenance::SelfPin {
        return Ok(None);
    }
    let Some(pk) = decode_canonical_base64(&pin.signing_public_key) else {
        return Ok(None);
    };
    Ok(verify_personal_root_proof(&proof, &pk))
}

/// Builds and cryptographically verifies a [`PersonalRootProof`] when
/// `(event, body)` is a valid ML-DSA-87 root-key-signed epoch-1
/// `container.create` statement for the personal organization root
/// `(organization_id, container_id)`.
///
/// Non-personal organizations or device-key-signed replacement roots return
/// `Ok(None)`.
///
/// # Errors
/// Returns [`SyncError`] on JSON serialization failure.
fn build_verified_personal_root_proof(
    organization_id: &str,
    container_id: &str,
    root_signing_public_key: &[u8],
    event: &Value,
    body: &Value,
    now_iso: &str,
) -> Result<Option<PersonalRootProof>, SyncError> {
    if !is_personal_root(organization_id, container_id)
        || root_signing_public_key.len() != ML_DSA87_PUBLIC_KEY_BYTES
    {
        return Ok(None);
    }
    let Some(signer_user_id) = event
        .get("signerUserId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    else {
        return Ok(None);
    };
    let proof = PersonalRootProof {
        organization_id: organization_id.to_owned(),
        container_id: container_id.to_owned(),
        signer_user_id: signer_user_id.to_owned(),
        signer_key_fingerprint: hex_lower(&sha256_bytes(root_signing_public_key)),
        event_json: serde_json::to_string(event)
            .map_err(|err| SyncError::Protocol(format!("serialize root proof event: {err}")))?,
        body_json: serde_json::to_string(body)
            .map_err(|err| SyncError::Protocol(format!("serialize root proof body: {err}")))?,
        updated_at: now_iso.to_owned(),
    };
    Ok(verify_personal_root_proof(&proof, root_signing_public_key).map(|_| proof))
}

/// Persists `personal_root_proofs` from an authored or verified epoch-1
/// `container.create` `(event, body)` pair when it verifies against
/// `root_signing_public_key` and matches `is_personal_root`.
///
/// # Errors
/// Returns [`SyncError`] on JSON serialization or SQLite failure.
pub(crate) fn record_personal_root_proof_from_event_and_body<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
    container_id: &str,
    root_signing_public_key: &[u8],
    event: &Value,
    body: &Value,
    now_iso: &str,
) -> Result<(), SyncError> {
    if let Some(proof) = build_verified_personal_root_proof(
        organization_id,
        container_id,
        root_signing_public_key,
        event,
        body,
        now_iso,
    )? {
        upsert_personal_root_proof(storage, &proof)?;
    }
    Ok(())
}

fn load_own_root_signing_public_key<S: StoragePort + ?Sized>(
    storage: &mut S,
    trust_domain: &str,
    owner_user_id: &str,
) -> Result<Option<Vec<u8>>, SyncError> {
    let Some(pin) = get_trusted_user_identity_pin(storage, trust_domain, owner_user_id)? else {
        return Ok(None);
    };
    if pin.provenance != IdentityPinProvenance::SelfPin {
        return Ok(None);
    }
    Ok(decode_canonical_base64(&pin.signing_public_key))
}

/// Extracts a verified [`PersonalRootProof`] from an already-verified
/// `ContainerWriterProjection` without writing SQLite, so callers can commit it
/// atomically inside their own savepoint.
pub(crate) fn extract_personal_root_proof_from_projection<S: StoragePort + ?Sized>(
    storage: &mut S,
    trust_domain: &str,
    projection: &Value,
    organization_id: &str,
    root_id: &str,
    owner_user_id: &str,
    now_iso: &str,
) -> Result<Option<PersonalRootProof>, SyncError> {
    if !is_personal_root(organization_id, root_id) {
        return Ok(None);
    }
    let Some(pk) = load_own_root_signing_public_key(storage, trust_domain, owner_user_id)? else {
        return Ok(None);
    };
    let Some([root_bundle]) = projection
        .get("path")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
    else {
        return Ok(None);
    };
    let bundles_by_hash = collect_projection_bundles_by_hash(projection);
    let Ok(birth) = trace_create_manifest_bundle(root_bundle, &bundles_by_hash, root_id) else {
        return Ok(None);
    };
    let Some(event_obj) = birth.get("event") else {
        return Ok(None);
    };
    let (Some(event), Some(body)) = (event_obj.get("event"), event_obj.get("body")) else {
        return Ok(None);
    };
    build_verified_personal_root_proof(organization_id, root_id, &pk, event, body, now_iso)
}

/// Extracts and stores the root-key-signed epoch-1 `container.create` proof
/// from an already-verified `ContainerWriterProjection` for a personal root.
///
/// # Errors
/// Returns [`SyncError`] on SQLite failure.
pub(crate) fn record_personal_root_proof_from_projection<S: StoragePort + ?Sized>(
    storage: &mut S,
    trust_domain: &str,
    projection: &Value,
    organization_id: &str,
    root_id: &str,
    owner_user_id: &str,
    now_iso: &str,
) -> Result<(), SyncError> {
    if let Some(proof) = extract_personal_root_proof_from_projection(
        storage,
        trust_domain,
        projection,
        organization_id,
        root_id,
        owner_user_id,
        now_iso,
    )? {
        upsert_personal_root_proof(storage, &proof)?;
    }
    Ok(())
}

/// Extracts the personal-root proof when `verified` is a root folder (no parent
/// and no system slot) so [`crate::sync::crawl::local_root_reconcile_fold::fold_local_container`]
/// can commit it in the same savepoint as `verified_session_roots`.
pub(crate) fn extract_personal_root_proof_if_root<S: StoragePort + ?Sized>(
    storage: &mut S,
    trust_domain: &str,
    projection: &Value,
    verified: &VerifiedSessionRoot,
    owner_user_id: &str,
    now_iso: &str,
) -> Result<Option<PersonalRootProof>, SyncError> {
    if verified.parent_id.is_some() || verified.system_slot.is_some() {
        return Ok(None);
    }
    extract_personal_root_proof_from_projection(
        storage,
        trust_domain,
        projection,
        &verified.organization_id,
        &verified.container_id,
        owner_user_id,
        now_iso,
    )
}

/// Attempts to backfill `personal_root_proofs` from this device's stored
/// `verified_access_manifest_bundles` without making a network request.
///
/// # Errors
/// Returns [`SyncError`] on SQLite failure.
pub fn backfill_personal_root_proof_from_stored_manifests<S: StoragePort + ?Sized>(
    storage: &mut S,
    trust_domain: &str,
    organization_id: &str,
    root_id: &str,
    owner_user_id: &str,
    now_iso: &str,
) -> Result<PersonalRootProofBackfill, SyncError> {
    if !is_personal_root(organization_id, root_id) {
        return Ok(PersonalRootProofBackfill::NotRootKeySigned);
    }
    if verified_personal_root_proof_creator(storage, trust_domain, organization_id, root_id, None)?
        .as_deref()
        == Some(owner_user_id)
    {
        return Ok(PersonalRootProofBackfill::Stored);
    }
    let Some(pk) = load_own_root_signing_public_key(storage, trust_domain, owner_user_id)? else {
        return Ok(PersonalRootProofBackfill::BirthEventMissing);
    };
    let Some((head_hash, bundles)) =
        load_verified_container_manifest_bundles(storage, organization_id, root_id)?
    else {
        return Ok(PersonalRootProofBackfill::BirthEventMissing);
    };
    let Some(head) = bundles.get(&head_hash) else {
        return Ok(PersonalRootProofBackfill::BirthEventMissing);
    };
    let bundles_ref: StringMap<&Value> = bundles.iter().map(|(k, v)| (k.clone(), v)).collect();
    let Ok(birth) = trace_create_manifest_bundle(head, &bundles_ref, root_id) else {
        return Ok(PersonalRootProofBackfill::BirthEventMissing);
    };
    let Some(event_obj) = birth.get("event") else {
        return Ok(PersonalRootProofBackfill::BirthEventMissing);
    };
    let (Some(event), Some(body)) = (event_obj.get("event"), event_obj.get("body")) else {
        return Ok(PersonalRootProofBackfill::BirthEventMissing);
    };
    let Some(proof) =
        build_verified_personal_root_proof(organization_id, root_id, &pk, event, body, now_iso)?
    else {
        return Ok(PersonalRootProofBackfill::NotRootKeySigned);
    };
    upsert_personal_root_proof(storage, &proof)?;
    Ok(PersonalRootProofBackfill::Stored)
}

#[cfg(test)]
#[path = "session_root_proof_tests.rs"]
mod tests;
