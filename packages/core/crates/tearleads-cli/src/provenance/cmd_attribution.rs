//! `tearleads attribution <target> [--offline] [--json]` command implementation.

use serde_json::{Value, json};
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::blob_attribution::{
    list_blob_verified_attribution_by_blob_ids, list_blob_verified_attribution_for_document,
};
use tearleads_client::repos::container_attribution::{
    VerifiedAccessObjectKind, list_container_verified_attribution,
};
use tearleads_client::repos::document_attribution::{
    LocalUncommittedAuthor, VerifiedAttributionSpan,
};
use tearleads_client::repos::documents::find_document_by_server_id;
use tearleads_core::canonical::StringSet;
use tearleads_engine::editing::{
    CONTAINER_METADATA_APP_KIND, DocumentAttributionInterval, DocumentBlameReport,
    compute_document_blame_report, summarize_document_contributors,
};
use tearleads_engine::sync::document_attribution::{
    read_attribution_baseline_spans, read_document_attribution_ledger,
};
use tearleads_engine::sync::tail_settlement::reconstruct_document_from_storage;
use tearleads_host::keychain::KeychainBackend;

use crate::args::GlobalOptions;
use crate::error::CliError;
use crate::io_ctx::{
    CliEnv, CliIo, HttpPortFactory, open_account_store, open_sync_account_store, printable,
    resolve_api_origin, resolve_credential, with_authenticated_session,
};
use crate::online_sync::{OnlineSyncMode, OnlineSyncParams, sync_account_online};
use crate::online_sync_keys::DOCUMENTS_APP_KIND;
use crate::provenance::format::{
    DocumentReportData, LabelContext, access_event_json, blob_event_json, format_access_event_line,
    format_blob_event_line, format_document_report_lines, short_fp, span_json,
};
use crate::provenance::{AttributionTarget, load_own_device_labels, resolve_attribution_target};
use crate::trace::Tracer;

/// Executes `tearleads attribution <target> [--offline] [--json]`.
///
/// # Errors
/// Returns [`CliError`] on credential, sync, target lookup, SQLite, or I/O failure.
pub(crate) fn run_attribution<K: KeychainBackend, F: HttpPortFactory, I: CliIo>(
    env: &mut CliEnv<K, F>,
    global: &GlobalOptions,
    target: &str,
    offline: bool,
    json_out: bool,
    tracer: &Tracer,
    io: &mut I,
) -> Result<(), CliError> {
    let cred = resolve_credential(env, global, io)?;
    let api_origin = resolve_api_origin(env, global).to_owned();
    let report = if offline {
        let mut store = open_account_store(env, global, &cred)?;
        let own_user_id = cred
            .saved
            .as_ref()
            .map(|s| s.user_id.clone())
            .unwrap_or_default();
        let res = read_provenance_report(store.db_mut(), target, &api_origin, &own_user_id);
        store.close_now();
        res?
    } else {
        let expected_uid = cred.saved.as_ref().map(|s| s.user_id.clone());
        let now_iso = env.clock.now_iso();
        let mut store = open_sync_account_store(env, global, &cred)?;
        let res = with_authenticated_session(
            env,
            &api_origin,
            &cred.derived,
            expected_uid.as_deref(),
            tracer,
            io,
            |client, auth, rng| {
                let _ = sync_account_online(
                    &mut store,
                    client,
                    rng,
                    &OnlineSyncParams {
                        user_id: &auth.session.user_id,
                        derived: &cred.derived,
                        requested_org_id: global.org.as_deref(),
                        mode: OnlineSyncMode::FullBackup {
                            include_blobs: false,
                        },
                        now_iso: &now_iso,
                    },
                    tracer,
                )?;
                read_provenance_report(store.db_mut(), target, &api_origin, &auth.session.user_id)
            },
        );
        store.close_now();
        res?
    };

    if json_out {
        let encoded = serde_json::to_string_pretty(&report.json)
            .map_err(|e| CliError::Runtime(format!("failed to serialize attribution JSON: {e}")))?;
        io.write_stdout_line(&encoded)?;
    } else {
        for line in report.text_lines {
            io.write_stdout_line(&printable(&line))?;
        }
    }
    Ok(())
}

struct ProvenanceReport {
    json: Value,
    text_lines: Vec<String>,
}

fn read_provenance_report<S: StoragePort + ?Sized>(
    storage: &mut S,
    target: &str,
    api_origin: &str,
    own_user_id: &str,
) -> Result<ProvenanceReport, CliError> {
    let labels = LabelContext {
        device_labels: load_own_device_labels(storage, api_origin, own_user_id),
        own_user_id: own_user_id.to_owned(),
    };
    match resolve_attribution_target(storage, target)? {
        AttributionTarget::Container {
            container_id,
            display_name,
            metadata_document_id,
        } => build_container_report(
            storage,
            &container_id,
            display_name.as_deref(),
            metadata_document_id.as_deref(),
            &labels,
        ),
        AttributionTarget::Document {
            local_id,
            document_id,
        } => build_document_report(storage, &local_id, document_id.as_deref(), &labels),
        AttributionTarget::Blob {
            blob_id,
            local_id,
            slot_id,
        } => build_blob_report(
            storage,
            &blob_id,
            local_id.as_deref(),
            slot_id.as_deref(),
            &labels,
        ),
    }
}

fn build_container_report<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
    display_name: Option<&str>,
    metadata_document_id: Option<&str>,
    labels: &LabelContext,
) -> Result<ProvenanceReport, CliError> {
    let access_events = list_container_verified_attribution(
        storage,
        VerifiedAccessObjectKind::Container,
        container_id,
    )?;
    let meta_local = match metadata_document_id {
        Some(doc_id) if !doc_id.is_empty() => {
            find_document_by_server_id(storage, CONTAINER_METADATA_APP_KIND, doc_id)?
                .map(|d| d.local_id)
        }
        _ => None,
    }
    .unwrap_or_else(|| container_id.to_owned());
    let meta_spans: Vec<VerifiedAttributionSpan> = read_document_attribution_ledger(
        storage,
        CONTAINER_METADATA_APP_KIND,
        &meta_local,
        None,
        &LocalUncommittedAuthor::default(),
    )?
    .into_iter()
    .filter(|s| !s.writer_user_id.is_empty())
    .collect();
    let intervals = spans_to_intervals(&meta_spans);
    let contributors = summarize_document_contributors(&intervals);

    let mut lines = vec![
        "kind          container".to_owned(),
        format!("container_id  {container_id}"),
    ];
    if let Some(name) = display_name.filter(|s| !s.trim().is_empty()) {
        lines.push(format!("name          {name}"));
    }
    lines.push(format!("access_events ({}):", access_events.len()));
    for ev in &access_events {
        lines.push(format_access_event_line(ev, labels));
    }
    if !contributors.is_empty() {
        lines.push(format!("metadata_contributors ({}):", contributors.len()));
        for c in &contributors {
            lines.push(format!(
                "  {} ({})  {} op(s)",
                c.writer_user_id,
                short_fp(&c.writer_key_fingerprint),
                c.op_count
            ));
        }
    }

    let report_json = json!({
        "kind": "container",
        "containerId": container_id,
        "displayName": display_name,
        "accessEvents": access_events.iter().map(|ev| access_event_json(ev, labels)).collect::<Vec<_>>(),
        "metadataContributors": contributors.iter().map(|c| json!({
            "writerUserId": c.writer_user_id,
            "writerKeyFingerprint": c.writer_key_fingerprint,
            "opCount": c.op_count,
        })).collect::<Vec<_>>(),
        "metadataSpans": meta_spans.iter().map(|s| span_json(s, labels)).collect::<Vec<_>>(),
    });
    Ok(ProvenanceReport {
        json: report_json,
        text_lines: lines,
    })
}

fn build_document_report<S: StoragePort + ?Sized>(
    storage: &mut S,
    local_id: &str,
    document_id: Option<&str>,
    labels: &LabelContext,
) -> Result<ProvenanceReport, CliError> {
    let spans: Vec<VerifiedAttributionSpan> = read_document_attribution_ledger(
        storage,
        DOCUMENTS_APP_KIND,
        local_id,
        None,
        &LocalUncommittedAuthor::default(),
    )?
    .into_iter()
    .filter(|s| !s.writer_user_id.is_empty())
    .collect();
    let intervals = spans_to_intervals(&spans);
    let contributors = summarize_document_contributors(&intervals);
    let baseline = read_attribution_baseline_spans(storage, DOCUMENTS_APP_KIND, local_id)?;
    let mut baseline_set = StringSet::new();
    for b in baseline {
        if b.end_counter > b.start_counter && !b.peer_id.is_empty() {
            baseline_set.insert(b.peer_id);
        }
    }
    let baseline_peers: Vec<String> = baseline_set.into_iter().collect();
    let blame: Option<DocumentBlameReport> =
        reconstruct_document_from_storage(storage, DOCUMENTS_APP_KIND, local_id, 1)
            .ok()
            .and_then(|recon| {
                compute_document_blame_report(&recon.doc, &intervals, &baseline_peers, None).ok()
            });
    let link_events = match document_id {
        Some(doc_id) if !doc_id.is_empty() => list_container_verified_attribution(
            storage,
            VerifiedAccessObjectKind::Document,
            doc_id,
        )?,
        _ => Vec::new(),
    };
    let attachment_events =
        list_blob_verified_attribution_for_document(storage, document_id, Some(local_id))?;

    let lines = format_document_report_lines(
        &DocumentReportData {
            local_id,
            document_id,
            contributors: &contributors,
            spans: &spans,
            link_events: &link_events,
            attachment_events: &attachment_events,
            blame: blame.as_ref(),
        },
        labels,
    );
    let report_json = json!({
        "kind": "document",
        "localId": local_id,
        "documentId": document_id,
        "contributors": contributors.iter().map(|c| json!({
            "writerUserId": c.writer_user_id,
            "writerKeyFingerprint": c.writer_key_fingerprint,
            "opCount": c.op_count,
        })).collect::<Vec<_>>(),
        "spans": spans.iter().map(|s| span_json(s, labels)).collect::<Vec<_>>(),
        "linkEvents": link_events.iter().map(|ev| access_event_json(ev, labels)).collect::<Vec<_>>(),
        "attachmentEvents": attachment_events.iter().map(|ev| blob_event_json(ev, labels)).collect::<Vec<_>>(),
        "characterBlame": blame.and_then(|b| b.text_blame).map(|tb| json!({
            "totalCharacterCount": tb.character_blame.total_character_count,
            "unattributedCharacterCount": tb.character_blame.unattributed_character_count,
            "writers": tb.character_blame.writers.iter().map(|w| json!({
                "writerUserId": w.writer_user_id,
                "writerKeyFingerprint": w.writer_key_fingerprint,
                "characterCount": w.character_count,
            })).collect::<Vec<_>>(),
        })),
    });
    Ok(ProvenanceReport {
        json: report_json,
        text_lines: lines,
    })
}

fn build_blob_report<S: StoragePort + ?Sized>(
    storage: &mut S,
    blob_id: &str,
    local_id: Option<&str>,
    slot_id: Option<&str>,
    labels: &LabelContext,
) -> Result<ProvenanceReport, CliError> {
    let mut events = if blob_id.is_empty() {
        list_blob_verified_attribution_for_document(storage, None, local_id)?
    } else {
        list_blob_verified_attribution_by_blob_ids(storage, &[blob_id.to_owned()])?
    };
    if let Some(slot) = slot_id {
        events.retain(|ev| ev.slot_id == slot);
    }
    let mut lines = vec!["kind     blob".to_owned()];
    if !blob_id.is_empty() {
        lines.push(format!("blob_id  {blob_id}"));
    }
    if let Some(slot) = slot_id {
        lines.push(format!("slot_id  {slot}"));
    }
    lines.push(format!("events ({}):", events.len()));
    lines.push("  note: detach events reflect detaches performed on this device".to_owned());
    for ev in &events {
        lines.push(format_blob_event_line(ev, labels));
    }
    let report_json = json!({
        "kind": "blob",
        "blobId": (!blob_id.is_empty()).then_some(blob_id),
        "localId": local_id,
        "slotId": slot_id,
        "events": events.iter().map(|ev| blob_event_json(ev, labels)).collect::<Vec<_>>(),
    });
    Ok(ProvenanceReport {
        json: report_json,
        text_lines: lines,
    })
}

fn spans_to_intervals(spans: &[VerifiedAttributionSpan]) -> Vec<DocumentAttributionInterval> {
    spans
        .iter()
        .map(|s| DocumentAttributionInterval {
            peer_id: s.peer_id.clone(),
            start_counter: s.start_counter,
            end_counter: s.end_counter,
            writer_user_id: s.writer_user_id.clone(),
            writer_key_fingerprint: s.writer_key_fingerprint.clone(),
            authority_kind: s.authority_kind.as_str().to_owned(),
        })
        .collect()
}
