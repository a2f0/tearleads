//! Strict bounded canonical-JSON parser for `.tlproof` v1 provenance bundles.

use std::collections::BTreeMap;

use super::bundle::{
    MAX_PROVENANCE_BUNDLE_BYTES, MAX_PROVENANCE_INCLUSIONS, MAX_PROVENANCE_UPDATES,
    PROVENANCE_BUNDLE_FORMAT, PROVENANCE_BUNDLE_VERSION, ProvenanceBundle, ProvenanceContentHead,
    ProvenanceHistoricalCheckpoint, ProvenancePrincipalPolicy, ProvenanceUpdateEntry,
    ProvenanceUserIdentity,
};
use crate::canonical::{CanonicalJson, CanonicalObject, parse_canonical_json_within};
use crate::keying::enums::ManagedPrincipalKind;
use crate::keying::{
    KeyingRefusal, KeyingResult, KeyingVerificationCode, is_canonical_signed_at, refuse,
};
use crate::transparency::{
    MAX_CONSISTENCY_PROOF_LEN, MAX_TRANSPARENCY_SAFE_INT, digest_from_hex,
    parse_signed_transparency_checkpoint_value, parse_transparency_proof_envelope_value_with_cap,
    parse_transparency_trust_manifest_value,
};

pub(super) const MAX_PROVENANCE_JSON_VALUES: usize = 1_048_576;
const MAX_IDENTITIES: usize = 1_024;
const MAX_POLICIES: usize = 512;
const MAX_CHAIN_ITEMS: usize = 4_096;
const MAX_MANIFESTS: usize = 4_096;
const MAX_CONTENT_KEY_BUNDLES: usize = 1_024;
const MAX_HISTORICAL_CHECKPOINTS: usize = 256;

const BUNDLE_LABEL: &str = "provenance bundle";
const IDENTITY_LABEL: &str = "provenance user identity";
const POLICY_LABEL: &str = "provenance principal policy";
const UPDATE_LABEL: &str = "provenance update";
const HEAD_LABEL: &str = "provenance content head";
const HIST_LABEL: &str = "provenance historical checkpoint";

const BUNDLE_KEYS: [&str; 16] = [
    "apiOrigin",
    "containerManifests",
    "contentKeyBundles",
    "contentKeys",
    "documentId",
    "documentManifests",
    "exportedAt",
    "format",
    "historicalCheckpoints",
    "organizationId",
    "principalPolicies",
    "transparencyProof",
    "trustManifest",
    "updates",
    "userIdentities",
    "version",
];
const IDENTITY_KEYS: [&str; 5] = [
    "deviceStateChain",
    "rootIdentityPop",
    "rootRecoveryPublicKey",
    "rootSigningPublicKey",
    "userId",
];
const POLICY_KEYS: [&str; 4] = [
    "organizationId",
    "principalId",
    "principalType",
    "stateChain",
];
const UPDATE_KEYS: [&str; 10] = [
    "contentHead",
    "createdAt",
    "dependencyVersionVector",
    "partialEndVersionVector",
    "partialStartVersionVector",
    "plaintextBase64",
    "plaintextHash",
    "sequence",
    "updateId",
    "writeHeader",
];
const HEAD_KEYS: [&str; 3] = ["committedVersionVectorHash", "prevHash", "sequence"];
const HIST_KEYS: [&str; 3] = ["checkpoint", "consistencyProof", "logId"];

fn expect_exact_object<'a>(
    value: &'a CanonicalJson<'a>,
    expected_keys: &[&str],
    label: &str,
) -> KeyingResult<&'a CanonicalObject<'a>> {
    let CanonicalJson::Object(record) = value else {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            format!("{label} must be an object"),
        );
    };
    if record.entries().len() != expected_keys.len()
        || !expected_keys.iter().all(|k| record.get(k).is_some())
    {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            format!("{label} must contain the exact required keys"),
        );
    }
    Ok(record)
}

fn req_str(r: &CanonicalObject<'_>, key: &str, label: &str) -> KeyingResult<String> {
    match r.get(key) {
        Some(CanonicalJson::String(s)) if !s.is_empty() => Ok(s.as_ref().to_owned()),
        _ => refuse(
            KeyingVerificationCode::InvalidShape,
            format!("{label}.{key} must be a non-empty string"),
        ),
    }
}

fn req_str_allow_empty(r: &CanonicalObject<'_>, key: &str, label: &str) -> KeyingResult<String> {
    match r.get(key) {
        Some(CanonicalJson::String(s)) => Ok(s.as_ref().to_owned()),
        _ => refuse(
            KeyingVerificationCode::InvalidShape,
            format!("{label}.{key} must be a string"),
        ),
    }
}

fn req_hash(r: &CanonicalObject<'_>, key: &str, label: &str) -> KeyingResult<String> {
    match r.get(key) {
        Some(CanonicalJson::String(s)) if digest_from_hex(s).is_some() => Ok(s.as_ref().to_owned()),
        _ => refuse(
            KeyingVerificationCode::HashMismatch,
            format!("{label}.{key} must be a 64-character lowercase hex hash"),
        ),
    }
}

fn opt_hash(r: &CanonicalObject<'_>, key: &str, label: &str) -> KeyingResult<Option<String>> {
    match r.get(key) {
        Some(CanonicalJson::Null) => Ok(None),
        Some(CanonicalJson::String(s)) if digest_from_hex(s).is_some() => {
            Ok(Some(s.as_ref().to_owned()))
        }
        _ => refuse(
            KeyingVerificationCode::HashMismatch,
            format!("{label}.{key} must be a 64-character lowercase hex hash or null"),
        ),
    }
}

#[allow(
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    clippy::cast_precision_loss
)]
fn req_pos_u64(r: &CanonicalObject<'_>, key: &str, label: &str) -> KeyingResult<u64> {
    let Some(CanonicalJson::Number(n)) = r.get(key) else {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            format!("{label}.{key} must be a positive safe integer"),
        );
    };
    let raw = n.get();
    if !raw.is_finite() || raw < 1.0 || raw.fract() != 0.0 || raw > MAX_TRANSPARENCY_SAFE_INT as f64
    {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            format!("{label}.{key} must be a positive safe integer"),
        );
    }
    Ok(raw as u64)
}

fn req_array<'a>(
    r: &'a CanonicalObject<'a>,
    key: &str,
    max_len: usize,
    label: &str,
) -> KeyingResult<&'a [CanonicalJson<'a>]> {
    let Some(CanonicalJson::Array(items)) = r.get(key) else {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            format!("{label}.{key} must be an array"),
        );
    };
    if items.len() > max_len {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            format!("{label}.{key} exceeds maximum length of {max_len}"),
        );
    }
    Ok(items)
}

fn canonical_object_string(v: &CanonicalJson<'_>, label: &str) -> KeyingResult<String> {
    if !matches!(v, CanonicalJson::Object(_)) {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            format!("{label} must be a JSON object"),
        );
    }
    let mut out = String::new();
    v.write_canonical(&mut out);
    Ok(out)
}

fn parse_object_array(
    r: &CanonicalObject<'_>,
    key: &str,
    max_len: usize,
    label: &str,
) -> KeyingResult<Vec<String>> {
    let items = req_array(r, key, max_len, label)?;
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        out.push(canonical_object_string(item, label)?);
    }
    Ok(out)
}

fn parse_identity(v: &CanonicalJson<'_>) -> KeyingResult<ProvenanceUserIdentity> {
    let r = expect_exact_object(v, &IDENTITY_KEYS, IDENTITY_LABEL)?;
    let pop_val = r.get("rootIdentityPop").ok_or_else(|| {
        KeyingRefusal::verification(
            KeyingVerificationCode::InvalidShape,
            "provenance user identity.rootIdentityPop is missing",
        )
    })?;
    Ok(ProvenanceUserIdentity {
        user_id: req_str(r, "userId", IDENTITY_LABEL)?,
        root_signing_public_key: req_str(r, "rootSigningPublicKey", IDENTITY_LABEL)?,
        root_recovery_public_key: req_str(r, "rootRecoveryPublicKey", IDENTITY_LABEL)?,
        root_identity_pop_json: canonical_object_string(pop_val, "rootIdentityPop")?,
        device_state_chain: parse_object_array(
            r,
            "deviceStateChain",
            MAX_CHAIN_ITEMS,
            IDENTITY_LABEL,
        )?,
    })
}

fn parse_policy(v: &CanonicalJson<'_>) -> KeyingResult<ProvenancePrincipalPolicy> {
    let r = expect_exact_object(v, &POLICY_KEYS, POLICY_LABEL)?;
    let raw_kind = req_str(r, "principalType", POLICY_LABEL)?;
    let principal_type = match raw_kind.as_str() {
        "organization" => ManagedPrincipalKind::Organization,
        "group" => ManagedPrincipalKind::Group,
        _ => {
            return refuse(
                KeyingVerificationCode::InvalidDomain,
                "provenance principal policy.principalType must be organization or group",
            );
        }
    };
    Ok(ProvenancePrincipalPolicy {
        organization_id: req_str(r, "organizationId", POLICY_LABEL)?,
        principal_type,
        principal_id: req_str(r, "principalId", POLICY_LABEL)?,
        state_chain: parse_object_array(r, "stateChain", MAX_CHAIN_ITEMS, POLICY_LABEL)?,
    })
}

fn parse_content_head(v: &CanonicalJson<'_>) -> KeyingResult<ProvenanceContentHead> {
    let r = expect_exact_object(v, &HEAD_KEYS, HEAD_LABEL)?;
    Ok(ProvenanceContentHead {
        sequence: req_pos_u64(r, "sequence", HEAD_LABEL)?,
        prev_hash: opt_hash(r, "prevHash", HEAD_LABEL)?,
        committed_version_vector_hash: req_hash(r, "committedVersionVectorHash", HEAD_LABEL)?,
    })
}

fn parse_update(v: &CanonicalJson<'_>) -> KeyingResult<ProvenanceUpdateEntry> {
    let r = expect_exact_object(v, &UPDATE_KEYS, UPDATE_LABEL)?;
    let header_val = r.get("writeHeader").ok_or_else(|| {
        KeyingRefusal::verification(
            KeyingVerificationCode::InvalidShape,
            "provenance update.writeHeader is missing",
        )
    })?;
    let head_val = r.get("contentHead").ok_or_else(|| {
        KeyingRefusal::verification(
            KeyingVerificationCode::InvalidShape,
            "provenance update.contentHead is missing",
        )
    })?;
    Ok(ProvenanceUpdateEntry {
        update_id: req_str(r, "updateId", UPDATE_LABEL)?,
        sequence: req_pos_u64(r, "sequence", UPDATE_LABEL)?,
        created_at: req_str_allow_empty(r, "createdAt", UPDATE_LABEL)?,
        plaintext_base64: req_str(r, "plaintextBase64", UPDATE_LABEL)?,
        plaintext_hash: req_hash(r, "plaintextHash", UPDATE_LABEL)?,
        partial_start_version_vector: req_str_allow_empty(
            r,
            "partialStartVersionVector",
            UPDATE_LABEL,
        )?,
        partial_end_version_vector: req_str(r, "partialEndVersionVector", UPDATE_LABEL)?,
        dependency_version_vector: req_str_allow_empty(r, "dependencyVersionVector", UPDATE_LABEL)?,
        write_header_json: canonical_object_string(header_val, "writeHeader")?,
        content_head: parse_content_head(head_val)?,
    })
}

fn parse_historical_checkpoint(
    v: &CanonicalJson<'_>,
) -> KeyingResult<ProvenanceHistoricalCheckpoint> {
    let r = expect_exact_object(v, &HIST_KEYS, HIST_LABEL)?;
    let cp_val = r.get("checkpoint").ok_or_else(|| {
        KeyingRefusal::verification(
            KeyingVerificationCode::InvalidShape,
            "provenance historical checkpoint.checkpoint is missing",
        )
    })?;
    let raw_proof = req_array(r, "consistencyProof", MAX_CONSISTENCY_PROOF_LEN, HIST_LABEL)?;
    let mut consistency_proof = Vec::with_capacity(raw_proof.len());
    for entry in raw_proof {
        let CanonicalJson::String(s) = entry else {
            return refuse(
                KeyingVerificationCode::HashMismatch,
                "historical consistencyProof entries must be 64-hex hashes",
            );
        };
        if digest_from_hex(s).is_none() {
            return refuse(
                KeyingVerificationCode::HashMismatch,
                "historical consistencyProof entries must be 64-hex hashes",
            );
        }
        consistency_proof.push(s.as_ref().to_owned());
    }
    Ok(ProvenanceHistoricalCheckpoint {
        log_id: req_str(r, "logId", HIST_LABEL)?,
        checkpoint: parse_signed_transparency_checkpoint_value(cp_val)?,
        consistency_proof,
    })
}

fn parse_content_keys(
    r: &CanonicalObject<'_>,
) -> KeyingResult<BTreeMap<u64, zeroize::Zeroizing<String>>> {
    let Some(CanonicalJson::Object(raw_keys_obj)) = r.get("contentKeys") else {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            "provenance bundle.contentKeys must be an object",
        );
    };
    if raw_keys_obj.entries().len() > MAX_CONTENT_KEY_BUNDLES {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            "provenance bundle.contentKeys exceeds maximum count",
        );
    }
    let mut content_keys = BTreeMap::new();
    for (epoch_str, val) in raw_keys_obj.entries() {
        let Ok(epoch) = epoch_str.parse::<u64>() else {
            return refuse(
                KeyingVerificationCode::InvalidShape,
                "provenance bundle.contentKeys keys must be positive integer strings",
            );
        };
        if epoch == 0 || epoch.to_string() != epoch_str.as_ref() {
            return refuse(
                KeyingVerificationCode::InvalidShape,
                "provenance bundle.contentKeys keys must be canonical positive integer strings",
            );
        }
        let CanonicalJson::String(b64) = val else {
            return refuse(
                KeyingVerificationCode::InvalidShape,
                "provenance bundle.contentKeys values must be base64 strings",
            );
        };
        if content_keys
            .insert(epoch, zeroize::Zeroizing::new(b64.as_ref().to_owned()))
            .is_some()
        {
            return refuse(
                KeyingVerificationCode::DuplicateEntry,
                "duplicate epoch in provenance bundle.contentKeys",
            );
        }
    }
    Ok(content_keys)
}

fn parse_mapped_array<T>(
    r: &CanonicalObject<'_>,
    key: &str,
    max_len: usize,
    parse_item: fn(&CanonicalJson<'_>) -> KeyingResult<T>,
) -> KeyingResult<Vec<T>> {
    let raw = req_array(r, key, max_len, BUNDLE_LABEL)?;
    let mut out = Vec::with_capacity(raw.len());
    for item in raw {
        out.push(parse_item(item)?);
    }
    Ok(out)
}

/// Strictly parses a `.tlproof` v1 canonical JSON bundle.
///
/// # Errors
///
/// Refuses fail-closed on size cap violations, malformed JSON, unsupported
/// format/version, unexpected keys, or invalid field encodings.
pub fn parse_provenance_bundle(json: &str) -> KeyingResult<ProvenanceBundle> {
    if json.len() > MAX_PROVENANCE_BUNDLE_BYTES {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            "provenance bundle exceeds maximum byte limit",
        );
    }
    let parsed = parse_canonical_json_within(json, MAX_PROVENANCE_JSON_VALUES)?;
    let r = expect_exact_object(&parsed, &BUNDLE_KEYS, BUNDLE_LABEL)?;
    if req_str(r, "format", BUNDLE_LABEL)? != PROVENANCE_BUNDLE_FORMAT {
        return refuse(
            KeyingVerificationCode::InvalidDomain,
            "provenance bundle format is unsupported",
        );
    }
    if req_pos_u64(r, "version", BUNDLE_LABEL)? != u64::from(PROVENANCE_BUNDLE_VERSION) {
        return refuse(
            KeyingVerificationCode::InvalidDomain,
            "provenance bundle version is unsupported",
        );
    }
    let exported_at = req_str(r, "exportedAt", BUNDLE_LABEL)?;
    if !is_canonical_signed_at(&exported_at) {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            "provenance bundle.exportedAt must be a canonical UTC ISO-8601 timestamp",
        );
    }
    let trust_manifest = match r.get("trustManifest") {
        Some(CanonicalJson::Null) | None => None,
        Some(v) => Some(parse_transparency_trust_manifest_value(v)?),
    };
    let tp_val = r.get("transparencyProof").ok_or_else(|| {
        KeyingRefusal::verification(
            KeyingVerificationCode::InvalidShape,
            "provenance bundle.transparencyProof is missing",
        )
    })?;
    Ok(ProvenanceBundle {
        api_origin: req_str(r, "apiOrigin", BUNDLE_LABEL)?,
        document_id: req_str(r, "documentId", BUNDLE_LABEL)?,
        organization_id: req_str(r, "organizationId", BUNDLE_LABEL)?,
        exported_at,
        trust_manifest,
        user_identities: parse_mapped_array(r, "userIdentities", MAX_IDENTITIES, parse_identity)?,
        principal_policies: parse_mapped_array(r, "principalPolicies", MAX_POLICIES, parse_policy)?,
        container_manifests: parse_object_array(
            r,
            "containerManifests",
            MAX_MANIFESTS,
            BUNDLE_LABEL,
        )?,
        document_manifests: parse_object_array(
            r,
            "documentManifests",
            MAX_MANIFESTS,
            BUNDLE_LABEL,
        )?,
        content_key_bundles: parse_object_array(
            r,
            "contentKeyBundles",
            MAX_CONTENT_KEY_BUNDLES,
            BUNDLE_LABEL,
        )?,
        content_keys: parse_content_keys(r)?,
        updates: parse_mapped_array(r, "updates", MAX_PROVENANCE_UPDATES, parse_update)?,
        historical_checkpoints: parse_mapped_array(
            r,
            "historicalCheckpoints",
            MAX_HISTORICAL_CHECKPOINTS,
            parse_historical_checkpoint,
        )?,
        transparency_proof: parse_transparency_proof_envelope_value_with_cap(
            tp_val,
            MAX_PROVENANCE_INCLUSIONS,
        )?,
    })
}
