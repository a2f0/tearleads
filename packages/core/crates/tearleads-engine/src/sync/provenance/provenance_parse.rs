//! Explicit JSON extraction boundary for verified access-event and blob
//! uploader provenance records (`#4643` Phase 4b).
//!
//! Every function here MUST be called ONLY AFTER cryptographic signature,
//! authorization, `VouchedUsers`, and anti-rollback verification have
//! succeeded; persistence helpers in `access_records.rs` and `blob_records.rs`
//! operate strictly on the typed records produced here.

use serde_json::{Map, Value};
use tearleads_client::repos::blob_attribution::{
    BlobAttributionEventType, BlobVerifiedAttributionRecord, VerifiedBlobUploader,
};
use tearleads_client::repos::container_attribution::{
    VerifiedAccessEventAttributionRecord, VerifiedAccessObjectKind,
};
use tearleads_client::repos::document_attribution::TransparencyProofCoords;
use tearleads_core::canonical::StringSet;
use tearleads_core::keying::container::access::{AccessEvent, access_event_hash};
use tearleads_core::keying::read_artifact;

use crate::sync::mutations::ContainerMutationPlanHead;
use crate::sync::mutations::projection_signers::Signatures;
use crate::sync::{artifact_from_json, hex_lower};

pub(super) fn opt_nonempty<'a>(obj: &'a Value, key: &str) -> Option<&'a str> {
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

/// Builds a verified access-event attribution record from borrowed event metadata,
/// hashing `input.event` when `input.event_hash` is absent or empty.
#[inline(never)]
fn build_access_event(
    input: &RawAccessEventRef<'_>,
    previous_manifest_hash: Option<&str>,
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
        previous_manifest_hash: previous_manifest_hash.map(str::to_owned),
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
    let epoch = state.get("epoch").and_then(Value::as_i64).unwrap_or(0);
    let manifest_hash = opt_nonempty(bundle, "manifestHash");
    let prev = opt_nonempty(event, "previousManifestHash")
        .or_else(|| opt_nonempty(state, "previousManifestHash"));
    build_access_event(
        &RawAccessEventRef {
            object_kind,
            organization_id,
            object_id,
            epoch,
            manifest_hash,
            event_hash: Some(event_hash),
            event,
            body,
        },
        prev,
    )
}

/// Extracts a verified container access-event record from an acknowledged
/// own-device [`ContainerMutationPlanHead`].
#[must_use]
pub(crate) fn extract_access_event_from_plan_head(
    plan: &ContainerMutationPlanHead,
) -> Option<VerifiedAccessEventAttributionRecord> {
    let epoch = i64::try_from(plan.epoch).ok()?;
    let prev = opt_nonempty(&plan.event, "previousManifestHash")
        .or_else(|| opt_nonempty(&plan.state, "previousManifestHash"));
    build_access_event(
        &RawAccessEventRef {
            object_kind: VerifiedAccessObjectKind::Container,
            organization_id: &plan.organization_id,
            object_id: &plan.container_id,
            epoch,
            manifest_hash: Some(&plan.manifest_hash),
            event_hash: Some(&plan.event_hash),
            event: &plan.event,
            body: Some(&plan.body),
        },
        prev,
    )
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
    build_access_event(input, opt_nonempty(input.event, "previousManifestHash"))
}

fn push_unique_record(
    out: &mut Vec<VerifiedAccessEventAttributionRecord>,
    seen: &mut StringSet,
    rec: VerifiedAccessEventAttributionRecord,
) {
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

fn push_unique_bundle(
    out: &mut Vec<VerifiedAccessEventAttributionRecord>,
    seen: &mut StringSet,
    bundle: &Value,
    kind: VerifiedAccessObjectKind,
) {
    if let Some(rec) = extract_access_event_from_bundle(bundle, kind) {
        push_unique_record(out, seen, rec);
    }
}

/// Extracts deduplicated container access-event records from verified folder
/// bundles held in `only_folders`.
pub(super) fn extract_signature_folder_events(
    only_folders: Option<&Signatures>,
    seen: &mut StringSet,
    out: &mut Vec<VerifiedAccessEventAttributionRecord>,
) {
    let Some(sigs) = only_folders else {
        return;
    };
    for raw_bundle in sigs.verified_folder_bundle_jsons() {
        if let Ok(bundle) = serde_json::from_str::<Value>(raw_bundle) {
            push_unique_bundle(out, seen, &bundle, VerifiedAccessObjectKind::Container);
        }
    }
}

/// Extracts deduplicated verified `document.link` / `document.unlink` access
/// events from an already-verified document writer projection (`documentManifest`
/// and `documentManifestHistory`) plus verified container history bundles held
/// inside `only_folders`.
#[must_use]
pub(in crate::sync) fn extract_document_projection_events(
    doc_projection: &Value,
    only_folders: Option<&Signatures>,
) -> Vec<VerifiedAccessEventAttributionRecord> {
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
    extract_signature_folder_events(only_folders, &mut seen, &mut records);
    records
}

/// Borrowed fields for constructing a verified blob attribution record from an
/// already-verified signed event JSON object.
pub(super) struct BlobRecordMeta<'a> {
    pub(super) blob_id: &'a str,
    pub(super) event_hash: &'a str,
    pub(super) document_id: &'a str,
    pub(super) local_id: Option<&'a str>,
    pub(super) slot_id: &'a str,
    pub(super) binding_id: &'a str,
    pub(super) previous_binding_id: Option<&'a str>,
    pub(super) event_type: BlobAttributionEventType,
    pub(super) document_manifest_hash: &'a str,
    pub(super) uploader: Option<VerifiedBlobUploader>,
}

/// Extracts signer metadata from `event` and builds a [`BlobVerifiedAttributionRecord`].
#[inline(never)]
#[must_use]
pub(super) fn build_blob_record(
    event: &Value,
    meta: BlobRecordMeta<'_>,
) -> Option<BlobVerifiedAttributionRecord> {
    let binder_user_id = opt_nonempty(event, "signerUserId")?;
    let binder_device_id = opt_nonempty(event, "signerDeviceId")?;
    let binder_key_fingerprint = opt_nonempty(event, "signerKeyFingerprint")?;
    let binder_signed_at = opt_nonempty(event, "signedAt")?;
    Some(BlobVerifiedAttributionRecord {
        blob_id: meta.blob_id.to_owned(),
        event_hash: meta.event_hash.to_owned(),
        document_id: meta.document_id.to_owned(),
        local_id: meta.local_id.filter(|s| !s.is_empty()).map(str::to_owned),
        slot_id: meta.slot_id.to_owned(),
        binding_id: meta.binding_id.to_owned(),
        previous_binding_id: meta.previous_binding_id.map(str::to_owned),
        event_type: meta.event_type,
        binder_user_id: binder_user_id.to_owned(),
        binder_device_id: binder_device_id.to_owned(),
        binder_key_fingerprint: binder_key_fingerprint.to_owned(),
        binder_signed_at: binder_signed_at.to_owned(),
        uploader: meta.uploader,
        document_manifest_hash: meta.document_manifest_hash.to_owned(),
        transparency: TransparencyProofCoords::default(),
    })
}

/// Extracts a verified blob uploader identity from an already-verified
/// `WriteHeader` JSON object.
#[must_use]
pub(super) fn extract_uploader_from_write_header(
    write_header: &Value,
    write_header_hash: Option<&str>,
) -> Option<VerifiedBlobUploader> {
    let user_id = opt_nonempty(write_header, "writerUserId")?;
    let device_id = opt_nonempty(write_header, "writerDeviceId")?;
    let key_fingerprint = opt_nonempty(write_header, "writerKeyFingerprint")?;
    let signed_at = opt_nonempty(write_header, "signedAt")?;
    Some(VerifiedBlobUploader {
        user_id: user_id.to_owned(),
        device_id: device_id.to_owned(),
        key_fingerprint: key_fingerprint.to_owned(),
        signed_at: signed_at.to_owned(),
        write_header_hash: write_header_hash
            .filter(|s| !s.is_empty())
            .map(str::to_owned),
    })
}
