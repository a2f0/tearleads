//! Extraction of verified `container.*` and `document.link|unlink|purge`
//! provenance records from already-verified manifest bundles, mutation plans,
//! deletion proofs, and purge proofs.

use serde_json::{Map, Value};
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::RepoError;
use tearleads_client::repos::container_attribution::{
    VerifiedAccessEventAttributionRecord, VerifiedAccessObjectKind,
    record_container_verified_attribution,
};
use tearleads_client::repos::document_attribution::TransparencyProofCoords;
use tearleads_core::canonical::StringSet;
use tearleads_core::keying::container::access::{AccessEvent, access_event_hash};
use tearleads_core::keying::read_artifact;

use crate::sync::mutations::ContainerMutationPlanHead;
use crate::sync::{artifact_from_json, hex_lower};

fn opt_nonempty<'a>(obj: &'a Value, key: &str) -> Option<&'a str> {
    obj.get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
}

fn summarize_event_detail(event_type: &str, body: Option<&Value>) -> String {
    let Some(body) = body.filter(|v| v.is_object()) else {
        return "{}".to_owned();
    };
    let mut out = Map::new();
    let mut copy_str = |src: &Value, key: &str| {
        if let Some(val) = opt_nonempty(src, key) {
            let _ = out.insert(key.to_owned(), Value::String(val.to_owned()));
        }
    };
    match event_type {
        "container.create" => {
            copy_str(body, "parentContainerId");
            copy_str(body, "systemSlot");
        }
        "container.move" => {
            copy_str(body, "parentContainerId");
        }
        "container.grant" => {
            let src = body.get("grant").unwrap_or(body);
            copy_str(src, "accessLevel");
            copy_str(src, "subjectId");
            copy_str(src, "subjectType");
        }
        "container.revoke" => {
            copy_str(body, "subjectId");
            copy_str(body, "subjectType");
        }
        "container.rekey" | "container.recite" => {
            copy_str(body, "containerKeyEpochId");
        }
        "document.link" | "document.unlink" => {
            copy_str(body, "containerId");
        }
        _ => {}
    }
    if out.is_empty() {
        "{}".to_owned()
    } else {
        serde_json::to_string(&Value::Object(out)).unwrap_or_else(|_| "{}".to_owned())
    }
}

/// Extracts a verified access-event provenance record from an already-verified
/// access manifest bundle (`{ event: { event, body, eventHash }, manifestHash, state }`).
#[must_use]
pub(crate) fn extract_access_event_from_bundle(
    bundle: &Value,
    expected_kind: VerifiedAccessObjectKind,
) -> Option<VerifiedAccessEventAttributionRecord> {
    let ev_wrap = bundle.get("event")?;
    let event = ev_wrap.get("event")?;
    let body = ev_wrap.get("body");
    let state = bundle.get("state")?;
    let event_hash =
        opt_nonempty(ev_wrap, "eventHash").or_else(|| opt_nonempty(state, "eventHash"))?;
    let object_kind = opt_nonempty(event, "objectKind")
        .and_then(VerifiedAccessObjectKind::parse)
        .unwrap_or(expected_kind);
    if object_kind != expected_kind {
        return None;
    }
    let id_field = match object_kind {
        VerifiedAccessObjectKind::Container => "containerId",
        VerifiedAccessObjectKind::Document => "documentId",
    };
    let object_id = opt_nonempty(event, "objectId").or_else(|| opt_nonempty(state, id_field))?;
    let organization_id =
        opt_nonempty(event, "organizationId").or_else(|| opt_nonempty(state, "organizationId"))?;
    let event_type = opt_nonempty(event, "eventType")
        .or_else(|| body.and_then(|b| opt_nonempty(b, "eventType")))?;
    let signer_user_id = opt_nonempty(event, "signerUserId")?;
    let signer_device_id = opt_nonempty(event, "signerDeviceId")?;
    let signer_key_fingerprint = opt_nonempty(event, "signerKeyFingerprint")?;
    let signed_at = opt_nonempty(event, "signedAt")?;
    let event_id = opt_nonempty(event, "eventId").unwrap_or_default();
    let epoch = state.get("epoch").and_then(Value::as_i64).unwrap_or(0);
    let manifest_hash = opt_nonempty(bundle, "manifestHash").map(str::to_owned);
    let previous_manifest_hash = opt_nonempty(event, "previousManifestHash")
        .or_else(|| opt_nonempty(state, "previousManifestHash"))
        .map(str::to_owned);

    Some(VerifiedAccessEventAttributionRecord {
        object_kind,
        object_id: object_id.to_owned(),
        event_hash: event_hash.to_owned(),
        organization_id: organization_id.to_owned(),
        epoch,
        manifest_hash,
        previous_manifest_hash,
        event_id: event_id.to_owned(),
        event_type: event_type.to_owned(),
        signer_user_id: signer_user_id.to_owned(),
        signer_device_id: signer_device_id.to_owned(),
        signer_key_fingerprint: signer_key_fingerprint.to_owned(),
        signed_at: signed_at.to_owned(),
        detail_json: summarize_event_detail(event_type, body),
        transparency: TransparencyProofCoords::default(),
    })
}

/// Extracts a verified container access-event record from an acknowledged
/// own-device [`ContainerMutationPlanHead`].
#[must_use]
pub(crate) fn extract_access_event_from_plan_head(
    plan: &ContainerMutationPlanHead,
) -> Option<VerifiedAccessEventAttributionRecord> {
    let event = &plan.event;
    let body = &plan.body;
    let event_type =
        opt_nonempty(event, "eventType").or_else(|| opt_nonempty(body, "eventType"))?;
    let signer_user_id = opt_nonempty(event, "signerUserId")?;
    let signer_device_id = opt_nonempty(event, "signerDeviceId")?;
    let signer_key_fingerprint = opt_nonempty(event, "signerKeyFingerprint")?;
    let signed_at = opt_nonempty(event, "signedAt")?;
    let event_id = opt_nonempty(event, "eventId").unwrap_or_default();
    let epoch = i64::try_from(plan.epoch).ok()?;
    let previous_manifest_hash = opt_nonempty(event, "previousManifestHash")
        .or_else(|| opt_nonempty(&plan.state, "previousManifestHash"))
        .map(str::to_owned);

    Some(VerifiedAccessEventAttributionRecord {
        object_kind: VerifiedAccessObjectKind::Container,
        object_id: plan.container_id.clone(),
        event_hash: plan.event_hash.clone(),
        organization_id: plan.organization_id.clone(),
        epoch,
        manifest_hash: Some(plan.manifest_hash.clone()),
        previous_manifest_hash,
        event_id: event_id.to_owned(),
        event_type: event_type.to_owned(),
        signer_user_id: signer_user_id.to_owned(),
        signer_device_id: signer_device_id.to_owned(),
        signer_key_fingerprint: signer_key_fingerprint.to_owned(),
        signed_at: signed_at.to_owned(),
        detail_json: summarize_event_detail(event_type, Some(body)),
        transparency: TransparencyProofCoords::default(),
    })
}

/// Borrowed fields for extracting a verified access-event record from raw
/// `(event, body)` JSON (epoch-1 registration or terminal delete/purge proofs).
pub(crate) struct RawAccessEventRef<'a> {
    pub(crate) object_kind: VerifiedAccessObjectKind,
    pub(crate) organization_id: &'a str,
    pub(crate) object_id: &'a str,
    pub(crate) epoch: i64,
    pub(crate) manifest_hash: Option<&'a str>,
    pub(crate) event_hash: Option<&'a str>,
    pub(crate) event: &'a Value,
    pub(crate) body: Option<&'a Value>,
}

fn compute_event_hash_from_json(event: &Value) -> Option<String> {
    let art = artifact_from_json(event).ok()?;
    let digest = read_artifact(Some(&art), "event", |ev_val| {
        let parsed = AccessEvent::normalize(ev_val)?;
        access_event_hash(&parsed)
    })
    .ok()
    .and_then(Result::ok)?;
    Some(hex_lower(&digest))
}

/// Extracts a verified access-event record from raw `(event, body)` JSON,
/// suitable for epoch-1 registration requests or terminal `container.delete` /
/// `document.purge` proofs.
#[must_use]
pub(crate) fn extract_access_event_from_raw(
    input: &RawAccessEventRef<'_>,
) -> Option<VerifiedAccessEventAttributionRecord> {
    let event = input.event;
    let body = input.body;
    let event_type = opt_nonempty(event, "eventType")
        .or_else(|| body.and_then(|b| opt_nonempty(b, "eventType")))?;
    let signer_user_id = opt_nonempty(event, "signerUserId")?;
    let signer_device_id = opt_nonempty(event, "signerDeviceId")?;
    let signer_key_fingerprint = opt_nonempty(event, "signerKeyFingerprint")?;
    let signed_at = opt_nonempty(event, "signedAt")?;
    let event_id = opt_nonempty(event, "eventId").unwrap_or_default();
    let previous_manifest_hash = opt_nonempty(event, "previousManifestHash").map(str::to_owned);
    let event_hash = match input.event_hash.filter(|s| !s.is_empty()) {
        Some(h) => h.to_owned(),
        None => compute_event_hash_from_json(event)?,
    };

    Some(VerifiedAccessEventAttributionRecord {
        object_kind: input.object_kind,
        object_id: input.object_id.to_owned(),
        event_hash,
        organization_id: input.organization_id.to_owned(),
        epoch: input.epoch,
        manifest_hash: input
            .manifest_hash
            .filter(|s| !s.is_empty())
            .map(str::to_owned),
        previous_manifest_hash,
        event_id: event_id.to_owned(),
        event_type: event_type.to_owned(),
        signer_user_id: signer_user_id.to_owned(),
        signer_device_id: signer_device_id.to_owned(),
        signer_key_fingerprint: signer_key_fingerprint.to_owned(),
        signed_at: signed_at.to_owned(),
        detail_json: summarize_event_detail(event_type, body),
        transparency: TransparencyProofCoords::default(),
    })
}

fn push_unique_bundle(
    out: &mut Vec<VerifiedAccessEventAttributionRecord>,
    seen: &mut StringSet,
    bundle: &Value,
    kind: VerifiedAccessObjectKind,
) {
    if let Some(rec) = extract_access_event_from_bundle(bundle, kind) {
        let key = format!(
            "{}:{}:{}",
            rec.object_kind.as_str(),
            rec.object_id,
            rec.event_hash
        );
        if seen.insert(key) {
            out.push(rec);
        }
    }
}

/// Extracts and persists a single verified access-manifest bundle's signed
/// access event into `container_verified_attribution` when present.
pub(crate) fn record_verified_bundle_event<S: StoragePort + ?Sized>(
    storage: &mut S,
    bundle: &Value,
    kind: VerifiedAccessObjectKind,
) -> Result<(), RepoError> {
    if let Some(rec) = extract_access_event_from_bundle(bundle, kind) {
        record_container_verified_attribution(storage, &[rec])?;
    }
    Ok(())
}

/// Persists verified container access-event records from a slice of verified
/// container manifest bundles (e.g. a container `path` or `containerManifestHistory`).
pub(crate) fn record_verified_container_bundles<S: StoragePort + ?Sized>(
    storage: &mut S,
    bundles: &[Value],
) -> Result<(), RepoError> {
    let mut records = Vec::new();
    let mut seen = StringSet::new();
    for bundle in bundles {
        push_unique_bundle(
            &mut records,
            &mut seen,
            bundle,
            VerifiedAccessObjectKind::Container,
        );
    }
    record_container_verified_attribution(storage, &records)
}

/// Persists verified container history bundles carried inside a verified
/// container projection's `containerKeks[*].containerManifestHistory`.
pub(crate) fn record_verified_container_projection_history<S: StoragePort + ?Sized>(
    storage: &mut S,
    projection: &Value,
) -> Result<(), RepoError> {
    let mut records = Vec::new();
    let mut seen = StringSet::new();
    if let Some(keks) = projection.get("containerKeks").and_then(Value::as_array) {
        for kek in keks {
            if let Some(hist) = kek
                .get("containerManifestHistory")
                .and_then(Value::as_array)
            {
                for bundle in hist {
                    push_unique_bundle(
                        &mut records,
                        &mut seen,
                        bundle,
                        VerifiedAccessObjectKind::Container,
                    );
                }
            }
        }
    }
    record_container_verified_attribution(storage, &records)
}

/// Persists verified `document.link` / `document.unlink` and container history
/// bundles from an already-verified document writer projection.
pub(crate) fn record_verified_document_projection_events<S: StoragePort + ?Sized>(
    storage: &mut S,
    doc_projection: &Value,
) -> Result<(), RepoError> {
    let mut records = Vec::new();
    let mut seen = StringSet::new();
    if let Some(manifest) = doc_projection.get("documentManifest") {
        push_unique_bundle(
            &mut records,
            &mut seen,
            manifest,
            VerifiedAccessObjectKind::Document,
        );
    }
    if let Some(hist) = doc_projection
        .get("documentManifestHistory")
        .and_then(Value::as_array)
    {
        for bundle in hist {
            push_unique_bundle(
                &mut records,
                &mut seen,
                bundle,
                VerifiedAccessObjectKind::Document,
            );
        }
    }
    if let Some(hist) = doc_projection
        .get("documentContainerManifestHistory")
        .and_then(Value::as_array)
    {
        for bundle in hist {
            push_unique_bundle(
                &mut records,
                &mut seen,
                bundle,
                VerifiedAccessObjectKind::Container,
            );
        }
    }
    record_container_verified_attribution(storage, &records)
}
