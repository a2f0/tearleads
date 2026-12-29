//! SQLite-backed document attribution ledger reader and Protobuf encoders for
//! `ListDocumentAttribution`, `InspectDocumentBlame`, `InspectDocumentHistory`,
//! and the `document-session` / `document-history` `ViewModel` slices.

use std::collections::HashMap;

use tearleads_client::repos::document_attribution::{
    LocalUncommittedAuthor, VerifiedAttributionSpan,
};
use tearleads_core::canonical::{StringSet, compare_canonical_strings};
use tearleads_core::hash::sha256_bytes;
use tearleads_engine::editing::{
    DOCUMENTS_APP_KIND, DocumentAttributionInterval, summarize_document_contributors,
    writer_by_peer_id,
};
use tearleads_engine::sync::document_attribution::{
    read_attribution_baseline_spans, read_document_attribution_ledger,
};
use tearleads_engine::sync::hex_lower;
use tearleads_proto::engine::v1::{
    DocumentBlameContributor, DocumentVerifiedAttributionSpan, ListDocumentAttributionRequest,
    ListDocumentAttributionResponse, PeerWriterAttribution,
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

/// Encodes one SQLite [`VerifiedAttributionSpan`] into its Protobuf wire form.
#[must_use]
pub(crate) fn encode_verified_attribution_span_proto(
    span: VerifiedAttributionSpan,
) -> DocumentVerifiedAttributionSpan {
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
    }
}

/// Maps unambiguous Loro peers to their verified signing identity using Rust's
/// canonical [`writer_by_peer_id`] resolver.
#[must_use]
pub(crate) fn encode_peer_writers_proto(
    intervals: &[DocumentAttributionInterval],
) -> HashMap<String, PeerWriterAttribution> {
    writer_by_peer_id(intervals)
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
        .collect()
}

fn read_attribution_baseline_peers<H: EngineHostCallbacks>(
    host: &H,
    app_kind: &str,
    local_id: &str,
) -> Result<Vec<String>, EngineProtoError> {
    let mut storage = HostStoragePort::new(host);
    let baseline = read_attribution_baseline_spans(&mut storage, app_kind, local_id)
        .map_err(|err| EngineProtoError::from_cmd_err(("storage_error", err.to_string())))?;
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
    let spans = read_runtime_document_attribution_spans(host, state, DOCUMENTS_APP_KIND, local_id)
        .map_err(EngineProtoError::from_cmd_err)?;
    let baseline_peers = read_attribution_baseline_peers(host, DOCUMENTS_APP_KIND, local_id)?;
    let intervals = spans_to_attribution_intervals(&spans);
    let mut peer_writers = encode_peer_writers_proto(&intervals);
    // Any peer covered by a pre-v36 `attribution_baseline_version` holds
    // unindexed pre-ledger counters, so omit it from unambiguous `peer_writers`
    // and report it via `attribution_baseline_peers` (resolved as `unknown`).
    for peer in &baseline_peers {
        let _ = peer_writers.remove(peer);
    }
    let proto_spans = spans
        .into_iter()
        .map(encode_verified_attribution_span_proto)
        .collect();
    Ok(DocumentSliceAttributionProto {
        spans: proto_spans,
        peer_writers,
        baseline_peers,
    })
}

pub(crate) fn handle_list_document_attribution<H: EngineHostCallbacks>(
    ctx: &EngineDispatchCtx<'_, H>,
    request: &ListDocumentAttributionRequest,
) -> Result<ListDocumentAttributionResponse, EngineProtoError> {
    let local_id = require_non_empty(&request.local_id, "localId")?;
    let app_kind = validate_opt_non_empty(request.app_kind.as_deref(), "appKind")?
        .unwrap_or(DOCUMENTS_APP_KIND);
    let spans = read_runtime_document_attribution_spans(ctx.host, ctx.state, app_kind, local_id)
        .map_err(EngineProtoError::from_cmd_err)?;
    let intervals = spans_to_attribution_intervals(&spans);
    let contributors = summarize_document_contributors(&intervals)
        .into_iter()
        .map(|c| DocumentBlameContributor {
            writer_user_id: c.writer_user_id,
            writer_key_fingerprint: c.writer_key_fingerprint,
            op_count: c.op_count,
        })
        .collect();
    let peer_writers = encode_peer_writers_proto(&intervals);
    let proto_spans = spans
        .into_iter()
        .map(encode_verified_attribution_span_proto)
        .collect();
    Ok(ListDocumentAttributionResponse {
        local_id: local_id.to_owned(),
        spans: proto_spans,
        contributors,
        peer_writers,
    })
}
