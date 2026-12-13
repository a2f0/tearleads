//! Verified remote purge-proof checking and local terminal checkpoint pinning
//! for online Continuity seeding (`seedPurgedDocument` parity).

use serde_json::{Value, json};
use tearleads_client::ports::{ClockPort, HttpPort, StoragePort};

use crate::sync::document_sync_wire::WriterKeyIdentity;
use crate::sync::http::SyncHttpClient;
use crate::sync::mutations::{ContainerMutationContext, verify_container_manifest_path_bundles};
use crate::sync::purge::{fetch_document_purge_proof, verify_and_commit_document_purge_proof};
use crate::sync::{SyncError, build_optional_policies, extract_verified_container_path_json};

use super::SeedError;

/// Fetches `GET /documents/{document_id}/purge`, cryptographically verifies
/// the authorizing container path and ML-DSA-87 purge signature against
/// `mutation_ctx.signer_public_keys`, and commits the terminal
/// `document_purge_checkpoints` pin in SQLite.
///
/// Fails closed if the purge proof is absent, malformed, forged, or signed by
/// an untrusted or non-admin signer.
#[allow(clippy::too_many_arguments)]
pub(super) fn verify_and_pin_purged_online_document<S, H, K>(
    storage: &mut S,
    sync_client: &mut SyncHttpClient<'_, H, K>,
    document_id: &str,
    organization_id: &str,
    fallback_container_proj: &Value,
    mutation_ctx: &ContainerMutationContext<'_>,
    now_iso: &str,
) -> Result<(), SeedError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let proof = fetch_document_purge_proof(sync_client, document_id, None)?;
    let raw_event = proof
        .pointer("/purgeEvent/event")
        .ok_or_else(|| SyncError::Protocol("purge proof missing purgeEvent.event".to_owned()))?;
    let uid = req_event_str(raw_event, "signerUserId")?;
    let did = req_event_str(raw_event, "signerDeviceId")?;
    let fp = req_event_str(raw_event, "signerKeyFingerprint")?;
    let signer_pk = mutation_ctx
        .signer_public_keys
        .get(&WriterKeyIdentity::new(uid, did, fp))
        .ok_or_else(|| {
            SyncError::Crypto(format!(
                "missing trusted signer public key for purge signer {uid}/{did}/{fp}"
            ))
        })?;
    let verified_path = resolve_verified_purge_path(&proof, fallback_container_proj, mutation_ctx)?;
    let policies = build_optional_policies(mutation_ctx.group_policies);
    let _ = verify_and_commit_document_purge_proof(
        storage,
        &proof,
        document_id,
        organization_id,
        signer_pk,
        &verified_path,
        policies.as_ref(),
        None,
        "documents",
        now_iso,
    )?;
    Ok(())
}

fn resolve_verified_purge_path(
    proof: &Value,
    fallback_container_proj: &Value,
    mutation_ctx: &ContainerMutationContext<'_>,
) -> Result<Value, SyncError> {
    if let Some(path_arr) = proof
        .get("authorizingContainerPath")
        .and_then(Value::as_array)
        .filter(|arr| !arr.is_empty())
    {
        verify_container_manifest_path_bundles(
            path_arr,
            mutation_ctx.signer_public_keys,
            mutation_ctx.group_policies,
        )?;
        let synthetic = json!({ "path": path_arr });
        return extract_verified_container_path_json(&synthetic);
    }
    extract_verified_container_path_json(fallback_container_proj)
}

fn req_event_str<'a>(raw_event: &'a Value, field: &str) -> Result<&'a str, SyncError> {
    raw_event
        .get(field)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| SyncError::Protocol(format!("purge event missing {field}")))
}
