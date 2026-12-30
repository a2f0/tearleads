//! Deterministic canonical-JSON serializer for `.tlproof` v1 provenance bundles.

use std::borrow::Cow;

use super::bundle::{PROVENANCE_BUNDLE_FORMAT, PROVENANCE_BUNDLE_VERSION, ProvenanceBundle};
use super::parse::MAX_PROVENANCE_JSON_VALUES;
use crate::canonical::{CanonicalJson, CanonicalObject, parse_canonical_json_within};
use crate::keying::{Draft, KeyingResult, canonical_text};

fn to_owned_canonical(v: &CanonicalJson<'_>) -> KeyingResult<CanonicalJson<'static>> {
    match v {
        CanonicalJson::Null => Ok(CanonicalJson::Null),
        CanonicalJson::Bool(b) => Ok(CanonicalJson::Bool(*b)),
        CanonicalJson::Number(n) => Ok(CanonicalJson::Number(*n)),
        CanonicalJson::String(s) => Ok(CanonicalJson::String(Cow::Owned(s.as_ref().to_owned()))),
        CanonicalJson::Array(items) => {
            let mut out = Vec::with_capacity(items.len());
            for item in items {
                out.push(to_owned_canonical(item)?);
            }
            Ok(CanonicalJson::Array(out))
        }
        CanonicalJson::Object(obj) => {
            let mut entries = Vec::with_capacity(obj.entries().len());
            for (k, val) in obj.entries() {
                entries.push((Cow::Owned(k.as_ref().to_owned()), to_owned_canonical(val)?));
            }
            Ok(CanonicalJson::Object(CanonicalObject::from_entries(
                entries,
            )?))
        }
    }
}

fn owned_canonical(json: &str) -> KeyingResult<Draft<'static>> {
    let parsed = parse_canonical_json_within(json, MAX_PROVENANCE_JSON_VALUES)?;
    Ok(Draft::Json(to_owned_canonical(&parsed)?))
}

fn draft_json_array(items: &[String]) -> KeyingResult<Draft<'static>> {
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        out.push(owned_canonical(item)?);
    }
    Ok(Draft::Array(out))
}

#[allow(clippy::cast_precision_loss)]
fn u64_draft(v: u64) -> Draft<'static> {
    (v as f64).into()
}

fn draft_identities(bundle: &ProvenanceBundle) -> KeyingResult<Draft<'static>> {
    let mut identities = Vec::with_capacity(bundle.user_identities.len());
    for id in &bundle.user_identities {
        identities.push(Draft::object([
            (
                "deviceStateChain",
                draft_json_array(&id.device_state_chain)?,
            ),
            (
                "rootIdentityPop",
                owned_canonical(&id.root_identity_pop_json)?,
            ),
            (
                "rootRecoveryPublicKey",
                id.root_recovery_public_key.clone().into(),
            ),
            (
                "rootSigningPublicKey",
                id.root_signing_public_key.clone().into(),
            ),
            ("userId", id.user_id.clone().into()),
        ]));
    }
    Ok(Draft::Array(identities))
}

fn draft_policies(bundle: &ProvenanceBundle) -> KeyingResult<Draft<'static>> {
    let mut policies = Vec::with_capacity(bundle.principal_policies.len());
    for pol in &bundle.principal_policies {
        policies.push(Draft::object([
            ("organizationId", pol.organization_id.clone().into()),
            ("principalId", pol.principal_id.clone().into()),
            ("principalType", pol.principal_type.as_str().into()),
            ("stateChain", draft_json_array(&pol.state_chain)?),
        ]));
    }
    Ok(Draft::Array(policies))
}

fn draft_updates(bundle: &ProvenanceBundle) -> KeyingResult<Draft<'static>> {
    let mut updates = Vec::with_capacity(bundle.updates.len());
    for u in &bundle.updates {
        let prev = match &u.content_head.prev_hash {
            Some(h) => h.clone().into(),
            None => Draft::null(),
        };
        let head = Draft::object([
            (
                "committedVersionVectorHash",
                u.content_head.committed_version_vector_hash.clone().into(),
            ),
            ("prevHash", prev),
            ("sequence", u64_draft(u.content_head.sequence)),
        ]);
        updates.push(Draft::object([
            ("contentHead", head),
            ("createdAt", u.created_at.clone().into()),
            (
                "dependencyVersionVector",
                u.dependency_version_vector.clone().into(),
            ),
            (
                "partialEndVersionVector",
                u.partial_end_version_vector.clone().into(),
            ),
            (
                "partialStartVersionVector",
                u.partial_start_version_vector.clone().into(),
            ),
            ("plaintextBase64", u.plaintext_base64.clone().into()),
            ("plaintextHash", u.plaintext_hash.clone().into()),
            ("sequence", u64_draft(u.sequence)),
            ("updateId", u.update_id.clone().into()),
            ("writeHeader", owned_canonical(&u.write_header_json)?),
        ]));
    }
    Ok(Draft::Array(updates))
}

fn draft_historical(bundle: &ProvenanceBundle) -> KeyingResult<Draft<'static>> {
    let mut hist = Vec::with_capacity(bundle.historical_checkpoints.len());
    for h in &bundle.historical_checkpoints {
        let proof: Vec<Draft<'static>> = h
            .consistency_proof
            .iter()
            .map(|p| p.clone().into())
            .collect();
        let cp_json = h.checkpoint.to_canonical_json()?;
        hist.push(Draft::object([
            ("checkpoint", owned_canonical(&cp_json)?),
            ("consistencyProof", Draft::Array(proof)),
            ("logId", h.log_id.clone().into()),
        ]));
    }
    Ok(Draft::Array(hist))
}

/// Serializes `bundle` into deterministic canonical `.tlproof` v1 JSON.
///
/// # Errors
///
/// Refuses if any embedded artifact fails canonical validation.
pub fn serialize_provenance_bundle(bundle: &ProvenanceBundle) -> KeyingResult<String> {
    let trust_manifest = match &bundle.trust_manifest {
        Some(m) => {
            let raw = crate::transparency::serialize_transparency_trust_manifest(m)?;
            owned_canonical(&raw)?
        }
        None => Draft::null(),
    };
    let mut content_key_entries: Vec<(Cow<'static, str>, Draft<'static>)> =
        Vec::with_capacity(bundle.content_keys.len());
    for (epoch, b64) in &bundle.content_keys {
        content_key_entries.push((Cow::Owned(epoch.to_string()), (**b64).clone().into()));
    }
    let tp_json =
        crate::transparency::encode_transparency_proof_envelope_json(&bundle.transparency_proof)?;
    canonical_text(Draft::object([
        ("apiOrigin", bundle.api_origin.clone().into()),
        (
            "containerManifests",
            draft_json_array(&bundle.container_manifests)?,
        ),
        (
            "contentKeyBundles",
            draft_json_array(&bundle.content_key_bundles)?,
        ),
        ("contentKeys", Draft::Object(content_key_entries)),
        ("documentId", bundle.document_id.clone().into()),
        (
            "documentManifests",
            draft_json_array(&bundle.document_manifests)?,
        ),
        ("exportedAt", bundle.exported_at.clone().into()),
        ("format", PROVENANCE_BUNDLE_FORMAT.into()),
        ("historicalCheckpoints", draft_historical(bundle)?),
        ("organizationId", bundle.organization_id.clone().into()),
        ("principalPolicies", draft_policies(bundle)?),
        ("transparencyProof", owned_canonical(&tp_json)?),
        ("trustManifest", trust_manifest),
        ("updates", draft_updates(bundle)?),
        ("userIdentities", draft_identities(bundle)?),
        ("version", f64::from(PROVENANCE_BUNDLE_VERSION).into()),
    ]))
}
