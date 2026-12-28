//! Server-side cryptographic verification and replica-lag (`minLsn`) checks
//! for [`SimServer`].
//!
//! Uses the production `tearleads-core` and `tearleads-engine` verifiers so
//! simulated auth challenges, `WriteHeader` signatures, and WAL LSN checks
//! match the real API's wire rules.

use serde_json::{Value, json};
use tearleads_client::ports::HttpResponse;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_core::keying::document::header::WriteHeader;
use tearleads_core::keying::enums::ContentObjectKind;
use tearleads_core::keying::{JsString, read_artifact};
use tearleads_core::pqc::{ML_DSA87_PUBLIC_KEY_BYTES, ml_dsa87_verify};
use tearleads_engine::sync::crypto::auth_challenge_signing_bytes;
use tearleads_engine::sync::crypto_records::{
    compute_document_content_record_ciphertext_hash, compute_document_content_record_metadata_hash,
};
use tearleads_engine::sync::{artifact_from_json, hex_lower};

use crate::server_http::json_response;
use crate::server_types::{SimServer, SimServerDocument};

/// Error message returned by the real API when a replica is behind `minLsn`.
pub(crate) const MIN_LSN_UNSATISFIED_ERROR: &str =
    "Requested minimum commit LSN has not been reached";

/// Parses a PostgreSQL WAL LSN (`"HI/LO"`, hex) into a monotonic `u64`,
/// matching `parseWalLsn` in `packages/api/src/documents/commitLsn.ts`.
#[must_use]
pub fn parse_wal_lsn(raw: &str) -> Option<u64> {
    let (hi_hex, lo_hex) = raw.split_once('/')?;
    if hi_hex.is_empty() || lo_hex.is_empty() || hi_hex.len() > 8 || lo_hex.len() > 8 {
        return None;
    }
    let hi = u32::from_str_radix(hi_hex, 16).ok()?;
    let lo = u32::from_str_radix(lo_hex, 16).ok()?;
    Some((u64::from(hi) << 32) | u64::from(lo))
}

/// Outcome of checking a request's `minLsn` precondition against the replica.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum MinLsnStatus {
    Satisfied,
    Lagging,
    Invalid,
}

/// Checks whether the simulated server's effective replica LSN satisfies
/// `min_lsn` for `device_id`, consuming one transient lag fault if configured.
pub(crate) fn check_min_lsn(
    srv: &mut SimServer,
    device_id: &str,
    min_lsn: Option<&str>,
) -> MinLsnStatus {
    let Some(min_lsn_raw) = min_lsn.filter(|s| !s.is_empty()) else {
        return MinLsnStatus::Satisfied;
    };
    let Some(required) = parse_wal_lsn(min_lsn_raw) else {
        return MinLsnStatus::Invalid;
    };
    if let Some(rem) = srv
        .faults
        .replica_lag_responses_remaining
        .get_mut(device_id)
        && *rem > 0
    {
        *rem -= 1;
        srv.audit.min_lsn_rejections = srv.audit.min_lsn_rejections.saturating_add(1);
        return MinLsnStatus::Lagging;
    }
    let effective = srv
        .faults
        .replica_lsn_ceiling
        .map_or(srv.next_seq, |ceiling| srv.next_seq.min(ceiling));
    if effective < required {
        srv.audit.min_lsn_rejections = srv.audit.min_lsn_rejections.saturating_add(1);
        return MinLsnStatus::Lagging;
    }
    MinLsnStatus::Satisfied
}

/// Builds the real API's `503` response for an unsatisfied `minLsn`.
pub(crate) fn min_lsn_unsatisfied_response() -> HttpResponse {
    json_response(503, &json!({ "error": MIN_LSN_UNSATISFIED_ERROR }))
}

/// Builds a `400` response for a malformed `minLsn` field.
pub(crate) fn invalid_min_lsn_response() -> HttpResponse {
    json_response(
        400,
        &json!({ "code": "invalid_request", "error": "invalid minLsn" }),
    )
}

/// Verifies a `POST /auth/verify` ML-DSA-87 signature against the canonical
/// `tearleads.auth.challenge.v2` signing bytes.
pub(crate) fn verify_auth_challenge_signature(
    api_origin: &str,
    challenge_hex: &str,
    fingerprint: &str,
    signature_b64: &str,
    public_key: &[u8],
) -> Result<(), &'static str> {
    if public_key.len() != ML_DSA87_PUBLIC_KEY_BYTES {
        return Err("invalid registered signing public key");
    }
    if hex_lower(&sha256_bytes(public_key)) != fingerprint {
        return Err("signing key fingerprint mismatch");
    }
    let signing_bytes = auth_challenge_signing_bytes(api_origin, challenge_hex, fingerprint)
        .map_err(|_| "invalid auth challenge payload")?;
    let sig_bytes =
        decode_canonical_base64(signature_b64).ok_or("signature is not canonical base64")?;
    if !ml_dsa87_verify(&sig_bytes, &signing_bytes, public_key, &[]) {
        return Err("ML-DSA-87 auth challenge signature verification failed");
    }
    Ok(())
}

/// Checks whether `authed_user` has write access to `doc` through at least one
/// non-revoked linked container.
fn user_can_write_document(srv: &SimServer, doc: &SimServerDocument, authed_user: &str) -> bool {
    let active_containers: Vec<&str> = doc
        .linked_container_ids
        .iter()
        .filter(|cid| srv.containers.get(cid.as_str()).is_some_and(|c| !c.revoked))
        .map(String::as_str)
        .collect();
    if active_containers.is_empty() {
        return false;
    }
    let any_grants_tracked = active_containers
        .iter()
        .any(|cid| srv.container_write_grants.contains_key(*cid));
    if any_grants_tracked {
        return active_containers.iter().any(|cid| {
            srv.container_write_grants
                .get(*cid)
                .is_some_and(|users| users.contains(authed_user))
        });
    }
    if !srv.accounts.is_empty() {
        return srv.has_active_org_membership(authed_user, &doc.organization_id);
    }
    true
}

/// Verifies access rights and every outgoing update's ML-DSA-87 `WriteHeader`
/// signature, actor binding, ciphertext hash, and metadata hash when
/// [`SimServer::enforce_write_verification`] is enabled.
pub(crate) fn verify_outgoing_updates_auth_and_headers(
    srv: &mut SimServer,
    doc_id: &str,
    authed_user: &str,
    outgoing: &[Value],
) -> Result<(), HttpResponse> {
    if outgoing.is_empty() || !srv.enforce_write_verification {
        return Ok(());
    }
    let Some(doc) = srv.documents.get(doc_id) else {
        return Err(json_response(
            404,
            &json!({ "code": "document_not_found", "error": "missing doc" }),
        ));
    };
    if !user_can_write_document(srv, doc, authed_user) {
        srv.audit.write_header_rejections = srv.audit.write_header_rejections.saturating_add(1);
        return Err(json_response(
            403,
            &json!({ "code": "forbidden", "error": "user lacks write access to document" }),
        ));
    }
    for upd in outgoing {
        if let Err(err_msg) = verify_one_update_write_header(srv, doc, authed_user, upd) {
            srv.audit.write_header_rejections = srv.audit.write_header_rejections.saturating_add(1);
            return Err(json_response(
                400,
                &json!({ "code": "invalid_write_header", "error": err_msg }),
            ));
        }
    }
    Ok(())
}

struct ParsedWriteHeader {
    signing_bytes: Vec<u8>,
    sig_b64: String,
    writer_fp: String,
    writer_user_id: String,
    object_kind: ContentObjectKind,
    object_id: String,
    org_id: String,
    content_record_id: String,
    ciphertext_hash: String,
    metadata_hash: String,
}

fn parse_write_header(wh_val: &Value) -> Result<ParsedWriteHeader, String> {
    let wh_art =
        artifact_from_json(wh_val).map_err(|e| format!("invalid writeHeader JSON: {e}"))?;
    read_artifact(Some(&wh_art), "writeHeader", |val| {
        let hdr = WriteHeader::normalize(val)?;
        hdr.assert_nonce_domain_hash()?;
        Ok::<_, tearleads_core::keying::KeyingRefusal>(ParsedWriteHeader {
            signing_bytes: hdr.signing_bytes()?,
            sig_b64: hdr
                .signature
                .and_then(JsString::well_formed)
                .unwrap_or("")
                .to_owned(),
            writer_fp: hdr.writer_key_fingerprint.to_owned(),
            writer_user_id: hdr.writer_user_id.well_formed().unwrap_or("").to_owned(),
            object_kind: hdr.object_kind,
            object_id: hdr.object_id.well_formed().unwrap_or("").to_owned(),
            org_id: hdr.organization_id.well_formed().unwrap_or("").to_owned(),
            content_record_id: hdr.content_record_id,
            ciphertext_hash: hdr.ciphertext_hash.to_owned(),
            metadata_hash: hdr.metadata_hash.to_owned(),
        })
    })
    .map_err(|e| format!("writeHeader artifact read failed: {e}"))?
    .map_err(|e| format!("writeHeader normalization failed: {e}"))
}

fn verify_one_update_write_header(
    srv: &SimServer,
    doc: &SimServerDocument,
    authed_user: &str,
    upd: &Value,
) -> Result<(), String> {
    let update_id = upd
        .get("id")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "missing outgoing update id".to_owned())?;
    let wh_val = upd
        .get("writeHeader")
        .ok_or_else(|| format!("missing writeHeader on update {update_id}"))?;
    let parsed = parse_write_header(wh_val)?;

    if parsed.object_kind != ContentObjectKind::Document {
        return Err("writeHeader objectKind must be document".to_owned());
    }
    if parsed.object_id != doc.id {
        return Err(format!(
            "writeHeader objectId {} does not match document {}",
            parsed.object_id, doc.id
        ));
    }
    if parsed.org_id != doc.organization_id {
        return Err("writeHeader organizationId mismatch".to_owned());
    }
    if parsed.content_record_id != update_id {
        return Err("writeHeader contentRecordId does not match update id".to_owned());
    }
    if parsed.writer_user_id != authed_user {
        return Err(format!(
            "writeHeader writerUserId {} does not match session user {authed_user}",
            parsed.writer_user_id
        ));
    }

    let owner = srv
        .user_by_fingerprint
        .get(&parsed.writer_fp)
        .ok_or_else(|| format!("unknown writerKeyFingerprint {}", parsed.writer_fp))?;
    if owner != authed_user {
        return Err("writerKeyFingerprint does not belong to authenticated user".to_owned());
    }
    let public_key = srv
        .signing_public_keys
        .get(&parsed.writer_fp)
        .ok_or_else(|| format!("no signing public key registered for {}", parsed.writer_fp))?;
    let sig_bytes = decode_canonical_base64(&parsed.sig_b64)
        .ok_or_else(|| "writeHeader signature is not canonical base64".to_owned())?;
    if !ml_dsa87_verify(&sig_bytes, &parsed.signing_bytes, public_key, &[]) {
        return Err("writeHeader ML-DSA-87 signature verification failed".to_owned());
    }

    if let Some(encrypted_data) = upd.get("encryptedData").and_then(Value::as_str) {
        let computed = compute_document_content_record_ciphertext_hash(encrypted_data);
        if computed != parsed.ciphertext_hash {
            return Err("writeHeader ciphertextHash does not match encryptedData".to_owned());
        }
    }
    if let (Some(p_start), Some(p_end), Some(dep), Some(pt_hash)) = (
        upd.get("partialStartVersionVector").and_then(Value::as_str),
        upd.get("partialEndVersionVector").and_then(Value::as_str),
        upd.get("dependencyVersionVector").and_then(Value::as_str),
        upd.get("plaintextHash").and_then(Value::as_str),
    ) {
        let computed = compute_document_content_record_metadata_hash(
            &doc.id, update_id, p_start, p_end, dep, pt_hash,
        )
        .map_err(|e| format!("metadataHash compute failed: {e}"))?;
        if computed != parsed.metadata_hash {
            return Err("writeHeader metadataHash does not match update metadata".to_owned());
        }
    }

    Ok(())
}
