//! Text and JSON formatters for `tearleads attribution` reports.

use serde_json::{Value, json};
use tearleads_client::repos::blob_attribution::BlobVerifiedAttributionRecord;
use tearleads_client::repos::container_attribution::VerifiedAccessEventAttributionRecord;
use tearleads_client::repos::document_attribution::VerifiedAttributionSpan;
use tearleads_core::canonical::StringMap;
use tearleads_core::keying::document::canonical_peer_owner_device_id;
use tearleads_engine::editing::{DocumentBlameReport, DocumentContributor};

use crate::error::CliError;
use crate::io_ctx::{CliIo, printable};
use crate::provenance::format_actor;

pub(super) struct LabelContext {
    pub(super) own_user_id: String,
    pub(super) device_labels: StringMap<String>,
}

impl LabelContext {
    /// Returns the label of one of the signed-in user's own devices.
    fn device_label(&self, user_id: &str, device_id: &str) -> Option<String> {
        if user_id.is_empty() || device_id.is_empty() || user_id != self.own_user_id {
            return None;
        }
        let canonical = canonical_peer_owner_device_id(device_id);
        self.device_labels.get(canonical).cloned()
    }
}

pub(super) struct DocumentReportData<'a> {
    pub(super) local_id: &'a str,
    pub(super) document_id: Option<&'a str>,
    pub(super) contributors: &'a [DocumentContributor],
    pub(super) spans: &'a [VerifiedAttributionSpan],
    pub(super) link_events: &'a [VerifiedAccessEventAttributionRecord],
    pub(super) attachment_events: &'a [BlobVerifiedAttributionRecord],
    pub(super) blame: Option<&'a DocumentBlameReport>,
}

pub(super) fn short_fp(fp: &str) -> String {
    fp.chars().take(12).collect()
}

pub(super) fn format_document_report_lines(
    data: &DocumentReportData<'_>,
    labels: &LabelContext,
) -> Vec<String> {
    let mut lines = vec![
        "kind         document".to_owned(),
        format!("local_id     {}", data.local_id),
    ];
    if let Some(doc_id) = data.document_id {
        lines.push(format!("document_id  {doc_id}"));
    }
    lines.push(format!("contributors ({}):", data.contributors.len()));
    for c in data.contributors {
        lines.push(format!(
            "  {} ({})  {} op(s)",
            c.writer_user_id,
            short_fp(&c.writer_key_fingerprint),
            c.op_count
        ));
    }
    if let Some(report) = data.blame
        && let Some(ref text_blame) = report.text_blame
    {
        let cb = &text_blame.character_blame;
        lines.push(format!(
            "character_blame  total={} unattributed={}",
            cb.total_character_count, cb.unattributed_character_count
        ));
        for w in &cb.writers {
            lines.push(format!(
                "  {} ({})  {} char(s)",
                w.writer_user_id,
                short_fp(&w.writer_key_fingerprint),
                w.character_count
            ));
        }
    }
    lines.push(format!("spans ({}):", data.spans.len()));
    for span in data.spans {
        let lbl = labels.device_label(&span.writer_user_id, &span.writer_device_id);
        lines.push(format!(
            "  peer {} [{}..{})  {}  {}  {}",
            span.peer_id,
            span.start_counter,
            span.end_counter,
            span.authority_kind.as_str(),
            format_actor(
                &span.writer_user_id,
                &span.writer_device_id,
                lbl.as_deref(),
                &span.writer_key_fingerprint
            ),
            span.signed_at
        ));
    }
    if !data.link_events.is_empty() {
        lines.push(format!("link_events ({}):", data.link_events.len()));
        for ev in data.link_events {
            lines.push(format_access_event_line(ev, labels));
        }
    }
    if !data.attachment_events.is_empty() {
        lines.push(format!(
            "attachment_events ({}):",
            data.attachment_events.len()
        ));
        lines.push("  note: detach events reflect detaches performed on this device".to_owned());
        for ev in data.attachment_events {
            lines.push(format_blob_event_line(ev, labels));
        }
    }
    lines
}

fn is_terminal_access_event(event_type: &str) -> bool {
    matches!(event_type, "container.delete" | "document.purge")
}

fn format_access_detail_summary(detail_json: &str) -> Option<String> {
    let parsed: Value = serde_json::from_str(detail_json).ok()?;
    let obj = parsed.as_object()?;
    if obj.is_empty() {
        return None;
    }
    let mut parts = Vec::new();
    let subject_type = obj.get("subjectType").and_then(Value::as_str);
    let subject_id = obj.get("subjectId").and_then(Value::as_str);
    match (subject_type, subject_id) {
        (Some(st), Some(sid)) => parts.push(format!("subject={st}:{sid}")),
        (None, Some(sid)) => parts.push(format!("subject={sid}")),
        _ => {}
    }
    if let Some(level) = obj.get("accessLevel").and_then(Value::as_str) {
        parts.push(format!("level={level}"));
    }
    if let Some(cid) = obj.get("containerId").and_then(Value::as_str) {
        parts.push(format!("container={cid}"));
    }
    if let Some(pid) = obj.get("parentContainerId").and_then(Value::as_str) {
        parts.push(format!("parent={pid}"));
    }
    if let Some(slot) = obj.get("systemSlot").and_then(Value::as_str) {
        parts.push(format!("slot={slot}"));
    }
    if let Some(key_id) = obj.get("containerKeyEpochId").and_then(Value::as_str) {
        parts.push(format!("key={key_id}"));
    }
    (!parts.is_empty()).then(|| parts.join(" "))
}

pub(super) fn format_access_event_line(
    ev: &VerifiedAccessEventAttributionRecord,
    labels: &LabelContext,
) -> String {
    let lbl = labels.device_label(&ev.signer_user_id, &ev.signer_device_id);
    let actor = format_actor(
        &ev.signer_user_id,
        &ev.signer_device_id,
        lbl.as_deref(),
        &ev.signer_key_fingerprint,
    );
    let epoch_part = if ev.epoch > 0 && !is_terminal_access_event(&ev.event_type) {
        format!("epoch {}  ", ev.epoch)
    } else {
        String::new()
    };
    let detail_part = format_access_detail_summary(&ev.detail_json)
        .map_or_else(String::new, |detail| format!("  [{detail}]"));
    format!(
        "  {epoch_part}{}  {actor}  {}{detail_part}",
        ev.event_type, ev.signed_at
    )
}

pub(super) fn format_blob_event_line(
    ev: &BlobVerifiedAttributionRecord,
    labels: &LabelContext,
) -> String {
    let binder_lbl = labels.device_label(&ev.binder_user_id, &ev.binder_device_id);
    let binder = format_actor(
        &ev.binder_user_id,
        &ev.binder_device_id,
        binder_lbl.as_deref(),
        &ev.binder_key_fingerprint,
    );
    let uploader_part = match ev.uploader.as_ref() {
        Some(up) => {
            let up_lbl = labels.device_label(&up.user_id, &up.device_id);
            format!(
                "  uploaded_by={}",
                format_actor(
                    &up.user_id,
                    &up.device_id,
                    up_lbl.as_deref(),
                    &up.key_fingerprint
                )
            )
        }
        None => String::new(),
    };
    format!(
        "  {}  doc={} slot={} blob={}  bound_by={}{}  {}",
        ev.event_type.as_str(),
        ev.document_id,
        ev.slot_id,
        ev.blob_id,
        binder,
        uploader_part,
        ev.binder_signed_at
    )
}

pub(super) fn span_json(span: &VerifiedAttributionSpan, labels: &LabelContext) -> Value {
    let writer_device_label = labels.device_label(&span.writer_user_id, &span.writer_device_id);
    let author_device_label = labels.device_label(&span.author_user_id, &span.author_device_id);
    json!({
        "peerId": span.peer_id,
        "startCounter": span.start_counter,
        "endCounter": span.end_counter,
        "updateId": span.update_id,
        "receiveOrder": span.receive_order,
        "writerUserId": span.writer_user_id,
        "writerDeviceId": span.writer_device_id,
        "writerDeviceLabel": writer_device_label,
        "writerKeyFingerprint": span.writer_key_fingerprint,
        "authorityKind": span.authority_kind.as_str(),
        "signedAt": span.signed_at,
        "serverCreatedAt": span.server_created_at,
        "authorUserId": (!span.author_user_id.is_empty()).then_some(&span.author_user_id),
        "authorDeviceId": (!span.author_device_id.is_empty()).then_some(&span.author_device_id),
        "authorDeviceLabel": author_device_label,
        "authorKeyFingerprint": (!span.author_key_fingerprint.is_empty()).then_some(&span.author_key_fingerprint),
    })
}

pub(super) fn access_event_json(
    ev: &VerifiedAccessEventAttributionRecord,
    labels: &LabelContext,
) -> Value {
    let device_label = labels.device_label(&ev.signer_user_id, &ev.signer_device_id);
    json!({
        "objectKind": ev.object_kind.as_str(),
        "objectId": ev.object_id,
        "eventHash": ev.event_hash,
        "organizationId": ev.organization_id,
        "epoch": ev.epoch,
        "manifestHash": ev.manifest_hash,
        "previousManifestHash": ev.previous_manifest_hash,
        "eventId": ev.event_id,
        "eventType": ev.event_type,
        "signerUserId": ev.signer_user_id,
        "signerDeviceId": ev.signer_device_id,
        "signerDeviceLabel": device_label,
        "signerKeyFingerprint": ev.signer_key_fingerprint,
        "signedAt": ev.signed_at,
        "detailJson": ev.detail_json,
    })
}

pub(super) fn blob_event_json(ev: &BlobVerifiedAttributionRecord, labels: &LabelContext) -> Value {
    let binder_lbl = labels.device_label(&ev.binder_user_id, &ev.binder_device_id);
    let uploader_lbl = ev
        .uploader
        .as_ref()
        .and_then(|up| labels.device_label(&up.user_id, &up.device_id));
    json!({
        "blobId": ev.blob_id,
        "eventHash": ev.event_hash,
        "documentId": ev.document_id,
        "localId": ev.local_id,
        "slotId": ev.slot_id,
        "bindingId": ev.binding_id,
        "previousBindingId": ev.previous_binding_id,
        "eventType": ev.event_type.as_str(),
        "binderUserId": ev.binder_user_id,
        "binderDeviceId": ev.binder_device_id,
        "binderDeviceLabel": binder_lbl,
        "binderKeyFingerprint": ev.binder_key_fingerprint,
        "binderSignedAt": ev.binder_signed_at,
        "uploaderUserId": ev.uploader.as_ref().map(|u| &u.user_id),
        "uploaderDeviceId": ev.uploader.as_ref().map(|u| &u.device_id),
        "uploaderDeviceLabel": uploader_lbl,
        "uploaderKeyFingerprint": ev.uploader.as_ref().map(|u| &u.key_fingerprint),
        "uploaderSignedAt": ev.uploader.as_ref().map(|u| &u.signed_at),
        "writeHeaderHash": ev.uploader.as_ref().and_then(|u| u.write_header_hash.as_deref()),
        "documentManifestHash": ev.document_manifest_hash,
    })
}

/// Writes `value` to stdout as pretty-printed JSON; `what` names it in the error.
///
/// # Errors
/// Returns [`CliError`] on serialization or stdout failure.
pub(super) fn write_json_report<I: CliIo>(
    io: &mut I,
    value: &Value,
    what: &str,
) -> Result<(), CliError> {
    let encoded = serde_json::to_string_pretty(value)
        .map_err(|e| CliError::Runtime(format!("failed to serialize {what}: {e}")))?;
    Ok(io.write_stdout_line(&encoded)?)
}

/// Writes each line to stdout with terminal control characters stripped.
///
/// # Errors
/// Returns [`CliError`] on stdout failure.
pub(super) fn write_printable_lines<I: CliIo>(
    io: &mut I,
    lines: Vec<String>,
) -> Result<(), CliError> {
    for line in lines {
        io.write_stdout_line(&printable(&line))?;
    }
    Ok(())
}
