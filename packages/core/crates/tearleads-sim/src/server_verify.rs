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
use tearleads_core::keying::container::access::{
    AccessEventBody, verify_signed_access_event as core_verify_access_event,
};
use tearleads_core::keying::document::header::WriteHeader;
use tearleads_core::keying::enums::ContentObjectKind;
use tearleads_core::keying::{JsString, Obligations, read_artifact, read_artifacts};
use tearleads_core::pqc::{ML_DSA87_PUBLIC_KEY_BYTES, ml_dsa87_verify};
use tearleads_engine::sync::crypto::auth_challenge_signing_bytes;
use tearleads_engine::sync::crypto_records::{
    compute_document_content_record_ciphertext_hash, compute_document_content_record_metadata_hash,
};
use tearleads_engine::sync::{artifact_from_json, hex_lower, verify_obligations};

use crate::server_access::{user_can_write_document, user_has_container_access};
use crate::server_http::json_response;
use crate::server_types::{SimServer, SimServerDocument};

/// Error message returned by the real API when a replica is behind `minLsn`.
pub(crate) const MIN_LSN_UNSATISFIED_ERROR: &str =
    "Requested minimum commit LSN has not been reached";

/// Parses a PostgreSQL WAL LSN (`"HI/LO"`, hex) into a monotonic `u64`,
/// matching `parseWalLsn` in `packages/validators/src/util/walLsn.ts`.
#[must_use]
pub fn parse_wal_lsn(raw: &str) -> Option<u64> {
    let (hi_hex, lo_hex) = raw.split_once('/')?;
    if hi_hex.is_empty()
        || lo_hex.is_empty()
        || hi_hex.len() > 8
        || lo_hex.len() > 8
        || !hi_hex.bytes().all(|b| b.is_ascii_hexdigit())
        || !lo_hex.bytes().all(|b| b.is_ascii_hexdigit())
    {
        return None;
    }
    let hi = u32::from_str_radix(hi_hex, 16).ok()?;
    let lo = u32::from_str_radix(lo_hex, 16).ok()?;
    Some((u64::from(hi) << 32) | u64::from(lo))
}

/// Validates an optional `minLsn` request field at schema-parse time, matching
/// `documentSyncSchema.ts` and `documentPullQuery.ts`: absent or `null` returns
/// `Ok(None)`, a valid WAL LSN returns `Ok(Some(u64))`, and an empty or malformed
/// value returns `Err(400 invalid_request)`.
pub(crate) fn validate_opt_min_lsn(container: &Value) -> Result<Option<u64>, HttpResponse> {
    match container.get("minLsn") {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(raw)) => parse_wal_lsn(raw)
            .map(Some)
            .ok_or_else(invalid_min_lsn_response),
        Some(_) => Err(invalid_min_lsn_response()),
    }
}

/// Consumes at most one per-request transient replica-lag fault for `device_id`
/// when a request carries at least one `minLsn` precondition.
pub(crate) fn consume_request_replica_lag(srv: &mut SimServer, device_id: &str) -> bool {
    if let Some(rem) = srv
        .faults
        .replica_lag_responses_remaining
        .get_mut(device_id)
        && *rem > 0
    {
        *rem -= 1;
        return true;
    }
    false
}

/// Returns `true` when the simulated replica is behind `required_lsn` (or hit a
/// transient replica-lag fault for this request).
pub(crate) fn is_min_lsn_lagging(srv: &SimServer, required_lsn: u64, transient_lag: bool) -> bool {
    if transient_lag {
        return true;
    }
    let effective = srv
        .faults
        .replica_lsn_ceiling
        .map_or(srv.next_seq, |ceiling| srv.next_seq.min(ceiling));
    effective < required_lsn
}

/// Evaluates one validated `minLsn` precondition for `POST /documents/:id/sync`,
/// returning `Err(503)` when lagging and incrementing `audit.min_lsn_rejections`.
pub(crate) fn enforce_sync_min_lsn(
    srv: &mut SimServer,
    device_id: &str,
    required_lsn: Option<u64>,
) -> Result<(), HttpResponse> {
    let Some(required) = required_lsn else {
        return Ok(());
    };
    let transient_lag = consume_request_replica_lag(srv, device_id);
    if is_min_lsn_lagging(srv, required, transient_lag) {
        srv.audit.min_lsn_rejections = srv.audit.min_lsn_rejections.saturating_add(1);
        return Err(min_lsn_unsatisfied_response());
    }
    Ok(())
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

/// Checks that an existing object's organization and manifest head match the
/// incoming signed `AccessEvent`.
pub(crate) fn require_org_and_manifest_head(
    srv: &mut SimServer,
    object_org_id: &str,
    event_org_id: &str,
    current_manifest_hash: &str,
    event_prev_hash: Option<&str>,
    stale_code: Option<&str>,
) -> Result<(), HttpResponse> {
    if object_org_id != event_org_id {
        srv.audit.access_event_rejections = srv.audit.access_event_rejections.saturating_add(1);
        return Err(json_response(
            409,
            &json!({ "code": "organization_mismatch", "error": "organization mismatch" }),
        ));
    }
    if event_prev_hash != Some(current_manifest_hash) {
        let body = match stale_code {
            Some(code) => json!({ "code": code, "error": "stale manifest head" }),
            None => json!({ "error": "Document manifest is stale" }),
        };
        return Err(json_response(409, &body));
    }
    Ok(())
}

/// Verifies that `container_id` exists, belongs to `expected_org_id`, `authed_user`
/// holds at least `min_level`, and `expected_manifest_hash` matches the container's
/// current manifest head.
pub(crate) fn require_container_access_and_head(
    srv: &mut SimServer,
    container_id: &str,
    expected_org_id: &str,
    authed_user: &str,
    min_level: Option<&str>,
    expected_manifest_hash: Option<&str>,
    for_document_route: bool,
) -> Result<(), HttpResponse> {
    let Some((ctr_org_id, current_hash)) = srv
        .containers
        .get(container_id)
        .map(|ctr| (ctr.organization_id.clone(), ctr.manifest_hash.clone()))
    else {
        let (st, code, err) = if for_document_route {
            (409, "container_unavailable", "container unavailable")
        } else {
            (404, "container_not_found", "missing container")
        };
        return Err(json_response(st, &json!({ "code": code, "error": err })));
    };
    if ctr_org_id != expected_org_id {
        srv.audit.access_event_rejections = srv.audit.access_event_rejections.saturating_add(1);
        return Err(json_response(
            409,
            &json!({ "code": "organization_mismatch", "error": "Container organization mismatch" }),
        ));
    }
    if let Some(level) = min_level
        && !user_has_container_access(srv, container_id, authed_user, level)
    {
        srv.audit.access_event_rejections = srv.audit.access_event_rejections.saturating_add(1);
        return Err(json_response(
            403,
            &json!({ "code": "forbidden", "error": "Forbidden" }),
        ));
    }
    if expected_manifest_hash != Some(current_hash.as_str()) {
        let code = if for_document_route {
            "document_sync_state_stale"
        } else {
            "container_mutation_state_stale"
        };
        return Err(json_response(
            409,
            &json!({ "code": code, "error": "stale container" }),
        ));
    }
    Ok(())
}

/// Verified metadata extracted from a client-signed `AccessEvent`.
pub(crate) struct VerifiedServerAccessEvent {
    pub(crate) event_hash: String,
    pub(crate) object_id: String,
    pub(crate) organization_id: String,
    pub(crate) previous_manifest_hash: Option<String>,
}

/// Verifies a client-signed `AccessEvent` (`container.*` / `document.*`) using
/// `tearleads-core`'s production verifier and real ML-DSA-87 signature checks.
pub(crate) fn verify_signed_access_event(
    srv: &mut SimServer,
    authed_user: &str,
    expected_object_kind: &str,
    expected_object_id: Option<&str>,
    expected_event_type: &str,
    event: &Value,
    body: &Value,
) -> Result<VerifiedServerAccessEvent, HttpResponse> {
    let reject = |srv: &mut SimServer, status: u16, code: &str, msg: String| {
        srv.audit.access_event_rejections = srv.audit.access_event_rejections.saturating_add(1);
        json_response(status, &json!({ "code": code, "error": msg }))
    };
    let Some(signer_fp) = event.get("signerKeyFingerprint").and_then(Value::as_str) else {
        return Err(reject(
            srv,
            400,
            "invalid_access_event",
            "missing signerKeyFingerprint".to_owned(),
        ));
    };
    let Some(public_key) = srv
        .user_by_fingerprint
        .get(signer_fp)
        .filter(|owner| owner.as_str() == authed_user)
        .and_then(|_| srv.signing_public_keys.get(signer_fp))
        .cloned()
    else {
        return Err(reject(srv, 403, "forbidden", "Forbidden".to_owned()));
    };
    let event_art = artifact_from_json(event)
        .map_err(|e| reject(srv, 400, "invalid_access_event", format!("event JSON: {e}")))?;
    let body_art = artifact_from_json(body)
        .map_err(|e| reject(srv, 400, "invalid_access_event", format!("body JSON: {e}")))?;
    let mut obligations = Obligations::new();
    let parsed = read_artifacts(
        [(Some(&body_art), "body"), (Some(&event_art), "event")],
        |[body_v, event_v]| {
            let v = core_verify_access_event(
                AccessEventBody::Value(body_v),
                event_v,
                &public_key,
                &mut obligations,
            )?;
            Ok::<_, tearleads_core::keying::KeyingRefusal>((
                hex_lower(&v.event_hash),
                v.event.unsigned.object_kind.as_str().to_owned(),
                v.event.unsigned.event_type.as_str().to_owned(),
                v.event
                    .unsigned
                    .object_id
                    .well_formed()
                    .unwrap_or("")
                    .to_owned(),
                v.event
                    .unsigned
                    .organization_id
                    .well_formed()
                    .unwrap_or("")
                    .to_owned(),
                v.event
                    .unsigned
                    .signer_user_id
                    .well_formed()
                    .unwrap_or("")
                    .to_owned(),
                v.event.unsigned.previous_manifest_hash.map(str::to_owned),
            ))
        },
    )
    .map_err(|e| reject(srv, 400, "invalid_access_event", format!("artifact: {e}")))?
    .map_err(|e| reject(srv, 400, "invalid_access_event", format!("refusal: {e}")))?;
    verify_obligations(&obligations)
        .map_err(|e| reject(srv, 400, "invalid_access_event", format!("signature: {e}")))?;

    let (event_hash, kind, ev_type, object_id, organization_id, signer_uid, prev_hash) = parsed;
    if kind != expected_object_kind
        || ev_type != expected_event_type
        || signer_uid != authed_user
        || expected_object_id.is_some_and(|want| want != object_id)
    {
        return Err(reject(
            srv,
            400,
            "invalid_access_event",
            "access event does not match route or authenticated signer".to_owned(),
        ));
    }
    Ok(VerifiedServerAccessEvent {
        event_hash,
        object_id,
        organization_id,
        previous_manifest_hash: prev_hash,
    })
}

/// Verifies access rights and every outgoing update's ML-DSA-87 `WriteHeader`
/// signature, actor binding, content-key epoch, ciphertext hash, and metadata
/// hash when [`SimServer::enforce_write_verification`] is enabled.
pub(crate) fn verify_outgoing_updates_auth_and_headers(
    srv: &mut SimServer,
    doc_id: &str,
    authed_user: &str,
    request_content_key_epoch: u64,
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
        srv.audit.write_access_denials = srv.audit.write_access_denials.saturating_add(1);
        return Err(json_response(
            403,
            &json!({ "code": "forbidden", "error": "user lacks write access to document" }),
        ));
    }
    for upd in outgoing {
        if let Err((status, code, err_msg)) =
            verify_one_update_write_header(srv, doc, authed_user, request_content_key_epoch, upd)
        {
            srv.audit.write_header_rejections = srv.audit.write_header_rejections.saturating_add(1);
            return Err(json_response(
                status,
                &json!({ "code": code, "error": err_msg }),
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
    content_key_epoch: f64,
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
            content_key_epoch: hdr.content_key_epoch,
            content_record_id: hdr.content_record_id,
            ciphertext_hash: hdr.ciphertext_hash.to_owned(),
            metadata_hash: hdr.metadata_hash.to_owned(),
        })
    })
    .map_err(|e| format!("writeHeader artifact read failed: {e}"))?
    .map_err(|e| format!("writeHeader normalization failed: {e}"))
}

fn req_update_str<'a>(upd: &'a Value, field: &str) -> Result<&'a str, (u16, &'static str, String)> {
    upd.get(field).and_then(Value::as_str).ok_or_else(|| {
        (
            400,
            "invalid_write_header",
            format!("missing or non-string {field}"),
        )
    })
}

fn verify_one_update_write_header(
    srv: &SimServer,
    doc: &SimServerDocument,
    authed_user: &str,
    request_content_key_epoch: u64,
    upd: &Value,
) -> Result<(), (u16, &'static str, String)> {
    let bad = |msg: String| (400_u16, "invalid_write_header", msg);
    let update_id = upd
        .get("id")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| bad("missing outgoing update id".to_owned()))?;
    let wh_val = upd
        .get("writeHeader")
        .ok_or_else(|| bad(format!("missing writeHeader on update {update_id}")))?;
    let parsed = parse_write_header(wh_val).map_err(bad)?;

    if parsed.object_kind != ContentObjectKind::Document
        || parsed.object_id != doc.id
        || parsed.org_id != doc.organization_id
        || parsed.content_record_id != update_id
        || parsed.writer_user_id != authed_user
        || !parsed.content_key_epoch.is_finite()
        || parsed.content_key_epoch < 1.0
        || parsed.content_key_epoch.fract() != 0.0
        || format!("{:.0}", parsed.content_key_epoch) != request_content_key_epoch.to_string()
    {
        return Err(bad("Write header does not match request".to_owned()));
    }

    let public_key = srv
        .user_by_fingerprint
        .get(&parsed.writer_fp)
        .filter(|owner| owner.as_str() == authed_user)
        .and_then(|_| srv.signing_public_keys.get(&parsed.writer_fp))
        .ok_or_else(|| (403_u16, "forbidden", "Forbidden".to_owned()))?;
    let sig_bytes = decode_canonical_base64(&parsed.sig_b64)
        .ok_or_else(|| bad("writeHeader signature is not canonical base64".to_owned()))?;
    if !ml_dsa87_verify(&sig_bytes, &parsed.signing_bytes, public_key, &[]) {
        return Err(bad(
            "writeHeader ML-DSA-87 signature verification failed".to_owned()
        ));
    }

    let encrypted_data = req_update_str(upd, "encryptedData")?;
    if compute_document_content_record_ciphertext_hash(encrypted_data) != parsed.ciphertext_hash {
        return Err(bad(
            "writeHeader ciphertextHash does not match encryptedData".to_owned(),
        ));
    }
    let computed_meta = compute_document_content_record_metadata_hash(
        &doc.id,
        update_id,
        req_update_str(upd, "partialStartVersionVector")?,
        req_update_str(upd, "partialEndVersionVector")?,
        req_update_str(upd, "dependencyVersionVector")?,
        req_update_str(upd, "plaintextHash")?,
    )
    .map_err(|e| bad(format!("metadataHash compute failed: {e}")))?;
    if computed_meta != parsed.metadata_hash {
        return Err(bad(
            "writeHeader metadataHash does not match update metadata".to_owned(),
        ));
    }

    Ok(())
}
