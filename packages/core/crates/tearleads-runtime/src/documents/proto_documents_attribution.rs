//! SQLite-backed document attribution ledger reader and Protobuf encoders for
//! `ListDocumentAttribution`, `InspectDocumentBlame`, `InspectDocumentHistory`,
//! and the `document-session` / `document-history` `ViewModel` slices.

use std::collections::HashMap;

use tearleads_client::repos::blob_attribution::list_blob_verified_attribution_for_document;
use tearleads_client::repos::container_attribution::{
    VerifiedAccessObjectKind, list_container_verified_attribution,
};
use tearleads_client::repos::document_attribution::{
    LocalUncommittedAuthor, VerifiedAttributionSpan,
};
use tearleads_client::repos::documents::get_document;
use tearleads_client::repos::own_device_labels::list_own_device_labels;
use tearleads_core::canonical::{StringMap, StringSet, compare_canonical_strings};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::document::canonical_peer_owner_device_id;
use tearleads_core::transparency::serialize_transparency_trust_manifest;
use tearleads_engine::editing::{
    DOCUMENTS_APP_KIND, DocumentAttributionInterval, summarize_document_contributors,
    writer_by_peer_id,
};
use tearleads_engine::provenance::{
    verify_provenance_bundle_offline, verify_provenance_report_to_json,
};
use tearleads_engine::sync::document_attribution::{
    read_attribution_baseline_spans, read_document_attribution_ledger,
};
use tearleads_engine::sync::hex_lower;
use tearleads_engine::sync::peer_claim::format_own_device_label;
use tearleads_proto::engine::v1::{
    DocumentBlameContributor, DocumentVerifiedAttributionSpan, ListDocumentAttributionRequest,
    ListDocumentAttributionResponse, PeerWriterAttribution, VerifyProvenanceBundleRequest,
    VerifyProvenanceBundleResponse,
};

use crate::blobs::proto_provenance::{
    encode_access_event_attribution_proto, encode_blob_attribution_event_proto,
};
use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};
use crate::proto_dispatch::{
    EngineDispatchCtx, EngineProtoError, require_non_empty, validate_opt_non_empty,
};
use crate::session_state::WasmEngineState;

/// Reads the offline-first verified attribution ledger for `(app_kind, local_id)`
/// from SQLite, overlaying unsynced own-peer edits (`local_uncommitted`) when
/// the active sync executor holds a signed-in identity.
pub(crate) fn read_runtime_document_attribution_spans<H: EngineHostCallbacks>(
    host: &H,
    state: &WasmEngineState,
    app_kind: &str,
    local_id: &str,
) -> Result<Vec<VerifiedAttributionSpan>, (&'static str, String)> {
    let mut storage = HostStoragePort::new(host);
    let (own_peer_id, local_author) =
        if let Some(exec) = state.sync.as_ref().and_then(|rt| rt.executor.as_ref()) {
            let author = exec.author();
            let own_peer = exec
                .peer_id_for_document(&mut storage, app_kind, local_id)
                .ok();
            let fp = if author.signer_public_key.is_empty() {
                String::new()
            } else {
                hex_lower(&sha256_bytes(&author.signer_public_key))
            };
            (
                own_peer,
                LocalUncommittedAuthor {
                    writer_user_id: author.signer_user_id.clone(),
                    writer_device_id: author.signer_device_id.clone(),
                    writer_key_fingerprint: fp,
                },
            )
        } else {
            (None, LocalUncommittedAuthor::default())
        };
    let spans = read_document_attribution_ledger(
        &mut storage,
        app_kind,
        local_id,
        own_peer_id,
        &local_author,
    )
    .map_err(|err| ("storage_error", err.to_string()))?;
    // Omit unattributed signed-out provisional spans so callers never display a
    // blank writer identity.
    Ok(spans
        .into_iter()
        .filter(|span| !span.writer_user_id.is_empty())
        .collect())
}

/// Projects SQLite [`VerifiedAttributionSpan`] rows into the counter intervals
/// consumed by Rust blame, contributor, and peer-writer summarizers.
///
/// Credits the cryptographically verified `WriteHeader` uploader (`writer_user_id`
/// / `writer_key_fingerprint`) because `PeerClaim` binds the peer key to the
/// document rather than signing individual relayed operation payloads; `"relayed"`
/// spans expose the claimed peer holder separately via `author_*` fields.
#[must_use]
pub(crate) fn spans_to_attribution_intervals(
    spans: &[VerifiedAttributionSpan],
) -> Vec<DocumentAttributionInterval> {
    spans
        .iter()
        .map(|span| DocumentAttributionInterval {
            peer_id: span.peer_id.clone(),
            start_counter: span.start_counter,
            end_counter: span.end_counter,
            writer_user_id: span.writer_user_id.clone(),
            writer_key_fingerprint: span.writer_key_fingerprint.clone(),
            authority_kind: span.authority_kind.as_str().to_owned(),
        })
        .collect()
}

pub(crate) fn load_own_device_label_map<H: EngineHostCallbacks>(
    host: &H,
    state: &WasmEngineState,
) -> (String, StringMap<String>) {
    let Some(sync) = state.sync.as_ref() else {
        return (String::new(), StringMap::new());
    };
    let cfg = sync.engine.config();
    if cfg.api_origin.is_empty() || cfg.user_id.is_empty() {
        return (String::new(), StringMap::new());
    }
    let mut storage = HostStoragePort::new(host);
    let Ok(records) = list_own_device_labels(&mut storage, &cfg.api_origin, &cfg.user_id) else {
        return (cfg.user_id.clone(), StringMap::new());
    };
    let mut labels = StringMap::new();
    for (device_id, rec) in records {
        if let Some(formatted) = format_own_device_label(&rec) {
            let _ = labels.insert(device_id, formatted);
        }
    }
    (cfg.user_id.clone(), labels)
}

pub(crate) fn resolve_device_label(
    user_id: &str,
    device_id: &str,
    own_user_id: &str,
    device_labels: &StringMap<String>,
) -> Option<String> {
    if user_id.is_empty() || device_id.is_empty() || user_id != own_user_id {
        return None;
    }
    let canonical = canonical_peer_owner_device_id(device_id);
    device_labels.get(canonical).cloned()
}

fn non_empty_opt(value: String) -> Option<String> {
    (!value.is_empty()).then_some(value)
}

/// Encodes one SQLite [`VerifiedAttributionSpan`] into its Protobuf wire form.
#[must_use]
pub(crate) fn encode_verified_attribution_span_proto(
    span: VerifiedAttributionSpan,
    own_user_id: &str,
    device_labels: &StringMap<String>,
) -> DocumentVerifiedAttributionSpan {
    let writer_device_label = resolve_device_label(
        &span.writer_user_id,
        &span.writer_device_id,
        own_user_id,
        device_labels,
    );
    let author_device_label = resolve_device_label(
        &span.author_user_id,
        &span.author_device_id,
        own_user_id,
        device_labels,
    );
    DocumentVerifiedAttributionSpan {
        peer_id: span.peer_id,
        start_counter: span.start_counter,
        end_counter: span.end_counter,
        update_id: span.update_id,
        receive_order: span.receive_order,
        writer_user_id: span.writer_user_id,
        writer_device_id: span.writer_device_id,
        writer_key_fingerprint: span.writer_key_fingerprint,
        authority_kind: span.authority_kind.as_str().to_owned(),
        signed_at: span.signed_at,
        server_created_at: span.server_created_at,
        transparency_log_id: span.transparency.log_id,
        transparency_tree_size: span.transparency.tree_size,
        transparency_leaf_index: span.transparency.leaf_index,
        author_user_id: non_empty_opt(span.author_user_id),
        author_device_id: non_empty_opt(span.author_device_id),
        author_key_fingerprint: non_empty_opt(span.author_key_fingerprint),
        author_device_label,
        writer_device_label,
    }
}

/// Maps unambiguous Loro peers to their verified signing identity using Rust's
/// canonical [`writer_by_peer_id`] resolver, omitting any pre-v36 baseline
/// peers whose unindexed pre-ledger counters make peer-only attribution unsafe.
#[must_use]
pub(crate) fn encode_peer_writers_proto(
    intervals: &[DocumentAttributionInterval],
    baseline_peers: &[String],
) -> HashMap<String, PeerWriterAttribution> {
    let mut peer_writers: HashMap<String, PeerWriterAttribution> = writer_by_peer_id(intervals)
        .into_sorted_vec()
        .into_iter()
        .filter_map(|(peer_id, maybe_writer)| {
            let writer = maybe_writer?;
            Some((
                peer_id,
                PeerWriterAttribution {
                    writer_user_id: writer.writer_user_id,
                    writer_key_fingerprint: writer.writer_key_fingerprint,
                },
            ))
        })
        .collect();
    for peer in baseline_peers {
        let _ = peer_writers.remove(peer);
    }
    peer_writers
}

fn read_attribution_baseline_peers<H: EngineHostCallbacks>(
    host: &H,
    app_kind: &str,
    local_id: &str,
) -> Result<Vec<String>, (&'static str, String)> {
    let mut storage = HostStoragePort::new(host);
    let baseline = read_attribution_baseline_spans(&mut storage, app_kind, local_id)
        .map_err(|err| ("storage_error", err.to_string()))?;
    let mut unique = StringSet::new();
    for span in baseline {
        if span.end_counter > span.start_counter && !span.peer_id.is_empty() {
            unique.insert(span.peer_id);
        }
    }
    let mut peers: Vec<String> = unique.into_iter().collect();
    tearleads_core::canonical::sort_stable_by(&mut peers, |l, r| compare_canonical_strings(l, r));
    Ok(peers)
}

/// Combined verified attribution spans and pre-v36 baseline peers read from
/// SQLite for one document.
pub(crate) struct RuntimeDocumentAttributionContext {
    pub(crate) spans: Vec<VerifiedAttributionSpan>,
    pub(crate) baseline_peers: Vec<String>,
}

/// Reads both the verified attribution spans and any pre-v36 baseline peers for
/// `(app_kind, local_id)` so every peer-level attribution/blame surface omits
/// pre-v36 baseline peers consistently.
pub(crate) fn read_runtime_document_attribution_context<H: EngineHostCallbacks>(
    host: &H,
    state: &WasmEngineState,
    app_kind: &str,
    local_id: &str,
) -> Result<RuntimeDocumentAttributionContext, (&'static str, String)> {
    let spans = read_runtime_document_attribution_spans(host, state, app_kind, local_id)?;
    let baseline_peers = read_attribution_baseline_peers(host, app_kind, local_id)?;
    Ok(RuntimeDocumentAttributionContext {
        spans,
        baseline_peers,
    })
}

pub(crate) struct DocumentSliceAttributionProto {
    pub(crate) spans: Vec<DocumentVerifiedAttributionSpan>,
    pub(crate) peer_writers: HashMap<String, PeerWriterAttribution>,
    pub(crate) baseline_peers: Vec<String>,
}

pub(crate) fn read_document_slice_attribution_proto<H: EngineHostCallbacks>(
    host: &H,
    state: &WasmEngineState,
    local_id: &str,
) -> Result<DocumentSliceAttributionProto, EngineProtoError> {
    let ctx = read_runtime_document_attribution_context(host, state, DOCUMENTS_APP_KIND, local_id)
        .map_err(EngineProtoError::from_cmd_err)?;
    let intervals = spans_to_attribution_intervals(&ctx.spans);
    let peer_writers = encode_peer_writers_proto(&intervals, &ctx.baseline_peers);
    let (own_user_id, device_labels) = load_own_device_label_map(host, state);
    let proto_spans = ctx
        .spans
        .into_iter()
        .map(|span| encode_verified_attribution_span_proto(span, &own_user_id, &device_labels))
        .collect();
    Ok(DocumentSliceAttributionProto {
        spans: proto_spans,
        peer_writers,
        baseline_peers: ctx.baseline_peers,
    })
}

pub(crate) fn handle_list_document_attribution<H: EngineHostCallbacks>(
    ctx: &EngineDispatchCtx<'_, H>,
    request: &ListDocumentAttributionRequest,
) -> Result<ListDocumentAttributionResponse, EngineProtoError> {
    let local_id = require_non_empty(&request.local_id, "localId")?;
    let app_kind = validate_opt_non_empty(request.app_kind.as_deref(), "appKind")?
        .unwrap_or(DOCUMENTS_APP_KIND);
    let attr = read_runtime_document_attribution_context(ctx.host, ctx.state, app_kind, local_id)
        .map_err(EngineProtoError::from_cmd_err)?;
    let intervals = spans_to_attribution_intervals(&attr.spans);
    let contributors = summarize_document_contributors(&intervals)
        .into_iter()
        .map(|c| DocumentBlameContributor {
            writer_user_id: c.writer_user_id,
            writer_key_fingerprint: c.writer_key_fingerprint,
            op_count: c.op_count,
        })
        .collect();
    let peer_writers = encode_peer_writers_proto(&intervals, &attr.baseline_peers);
    let (own_user_id, device_labels) = load_own_device_label_map(ctx.host, ctx.state);
    let proto_spans = attr
        .spans
        .into_iter()
        .map(|span| encode_verified_attribution_span_proto(span, &own_user_id, &device_labels))
        .collect();
    let mut storage = HostStoragePort::new(ctx.host);
    let server_doc_id = get_document(&mut storage, app_kind, local_id)
        .map_err(|err| EngineProtoError::from_cmd_err(crate::cmd_errors::repo_err(err)))?
        .and_then(|d| d.document_id);
    let link_records = match server_doc_id.as_deref() {
        Some(doc_id) => list_container_verified_attribution(
            &mut storage,
            VerifiedAccessObjectKind::Document,
            doc_id,
        )
        .map_err(|err| EngineProtoError::from_cmd_err(crate::cmd_errors::repo_err(err)))?,
        None => Vec::new(),
    };
    let attachment_records = list_blob_verified_attribution_for_document(
        &mut storage,
        server_doc_id.as_deref(),
        Some(local_id),
    )
    .map_err(|err| EngineProtoError::from_cmd_err(crate::cmd_errors::repo_err(err)))?;
    let link_events = link_records
        .into_iter()
        .map(|rec| encode_access_event_attribution_proto(rec, &own_user_id, &device_labels))
        .collect();
    let attachment_events = attachment_records
        .iter()
        .map(|rec| encode_blob_attribution_event_proto(rec, &own_user_id, &device_labels))
        .collect();
    Ok(ListDocumentAttributionResponse {
        local_id: local_id.to_owned(),
        spans: proto_spans,
        contributors,
        peer_writers,
        link_events,
        attachment_events,
    })
}

/// Offline `.tlproof` v1 cryptographic & strict-witnessed verification RPC.
///
/// When `request.trust_manifest_json` is omitted, falls back to the runtime's
/// pinned transparency trust manifest (if configured) before allowing
/// unpinned embedded-manifest verification (`status: "verified_unpinned"`).
pub(crate) fn handle_verify_provenance_bundle<H: EngineHostCallbacks>(
    ctx: &EngineDispatchCtx<'_, H>,
    request: &VerifyProvenanceBundleRequest,
) -> Result<VerifyProvenanceBundleResponse, EngineProtoError> {
    let bundle_json = require_non_empty(&request.bundle_json, "bundleJson")?;
    let explicit_manifest_json =
        validate_opt_non_empty(request.trust_manifest_json.as_deref(), "trustManifestJson")?;
    let pinned_manifest_json = if explicit_manifest_json.is_some() {
        None
    } else if let Some(pinned) = ctx
        .state
        .sync
        .as_ref()
        .and_then(|rt| rt.transparency_manifest())
    {
        Some(
            serialize_transparency_trust_manifest(pinned).map_err(|err| {
                EngineProtoError::from_cmd_err(crate::cmd_errors::sync_err(
                    tearleads_engine::sync::SyncError::Keying(err),
                ))
            })?,
        )
    } else {
        None
    };
    let effective_manifest_json = explicit_manifest_json.or(pinned_manifest_json.as_deref());
    let report = verify_provenance_bundle_offline(
        bundle_json,
        effective_manifest_json,
        request.now_unix_seconds,
        request.allow_expired_freshness,
    )
    .map_err(|err| EngineProtoError::from_cmd_err(crate::cmd_errors::sync_err(err)))?;
    let report_json = serde_json::to_string(&verify_provenance_report_to_json(&report))
        .map_err(|err| EngineProtoError::from_cmd_err(("encode_error", err.to_string())))?;
    Ok(VerifyProvenanceBundleResponse { report_json })
}
