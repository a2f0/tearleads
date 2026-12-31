//! Document history/blame inspection and bounded index backfill command
//! handlers for `tearleads-engine-wasm`.

use tearleads_engine::editing::{
    DocumentBlameReport, DocumentFoundingUpdate, DocumentHistoryChange, DocumentHistoryStop,
    DocumentHistoryView, DocumentHistoryViewer, DocumentSessionManager, HistoryVersionEntry,
    IndexBackfillBatchResult, compute_document_blame_report,
    read_local_founding_update_from_storage, run_index_backfill_batch_with_cursor,
};

use crate::documents::commands_sessions_parse::map_editing_error;
use crate::documents::proto_documents_attribution::{
    read_runtime_document_attribution_context, spans_to_attribution_intervals,
};
use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};
use crate::session_state::WasmEngineState;

pub(crate) struct InspectHistoryCoreInput<'a> {
    pub(crate) local_id: &'a str,
    pub(crate) app_kind: &'a str,
    pub(crate) snapshot_bytes: Option<&'a [u8]>,
    pub(crate) stop_index: Option<isize>,
    pub(crate) include_diff: bool,
    pub(crate) include_founding: bool,
    pub(crate) include_blame: bool,
}

pub(crate) struct InspectHistoryCoreOutput {
    pub(crate) stop_count: usize,
    pub(crate) stops: Vec<DocumentHistoryStop>,
    pub(crate) head_version: Vec<HistoryVersionEntry>,
    pub(crate) view: Option<DocumentHistoryView>,
    pub(crate) diff: Option<DocumentHistoryChange>,
    pub(crate) founding_update: Option<DocumentFoundingUpdate>,
    pub(crate) blame: Option<DocumentBlameReport>,
}

fn open_inspect_viewer_bytes<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    app_kind: &str,
    local_id: &str,
    snapshot_bytes: Option<&[u8]>,
) -> Result<DocumentHistoryViewer, (&'static str, String)> {
    if let Some(bytes) = snapshot_bytes {
        return DocumentHistoryViewer::open_from_snapshot_bytes(bytes)
            .map_err(|err| map_editing_error(&err));
    }
    DocumentHistoryViewer::open_from_storage(storage, app_kind, local_id)
        .map_err(|err| map_editing_error(&err))?
        .ok_or_else(|| {
            (
                "not_found",
                format!("no persisted history found for document '{local_id}'"),
            )
        })
}

fn read_optional_founding_update_core<H: EngineHostCallbacks>(
    viewer: &mut DocumentHistoryViewer,
    storage: &mut HostStoragePort<'_, H>,
    app_kind: &str,
    local_id: &str,
    from_snapshot: bool,
) -> Result<Option<DocumentFoundingUpdate>, (&'static str, String)> {
    if from_snapshot {
        if viewer.stops().is_empty() {
            return Ok(None);
        }
        let content = viewer.view_at(0).map_err(|err| map_editing_error(&err))?;
        let seed_tag = content.seed_tag.clone();
        return Ok(Some(DocumentFoundingUpdate {
            content,
            seed_tag,
            writer_user_id: None,
        }));
    }
    read_local_founding_update_from_storage(storage, app_kind, local_id)
        .map_err(|err| map_editing_error(&err))
}

pub(crate) fn inspect_document_history_core<H: EngineHostCallbacks>(
    host: &H,
    state: &WasmEngineState,
    input: &InspectHistoryCoreInput<'_>,
) -> Result<InspectHistoryCoreOutput, (&'static str, String)> {
    let (segments, baseline_peers) = if input.include_blame {
        let attr =
            read_runtime_document_attribution_context(host, state, input.app_kind, input.local_id)?;
        (
            spans_to_attribution_intervals(&attr.spans),
            attr.baseline_peers,
        )
    } else {
        (Vec::new(), Vec::new())
    };
    let mut storage = HostStoragePort::new(host);
    let mut viewer = open_inspect_viewer_bytes(
        &mut storage,
        input.app_kind,
        input.local_id,
        input.snapshot_bytes,
    )?;
    let stops = viewer.stops().to_vec();
    let stop_count = stops.len();
    let latest_index = isize::try_from(stop_count).unwrap_or(0) - 1;
    let head_version = viewer
        .version_at(latest_index)
        .map_err(|err| map_editing_error(&err))?;
    let (view, diff) = if let Some(idx) = input.stop_index {
        let v = viewer.view_at(idx).map_err(|err| map_editing_error(&err))?;
        let d = if input.include_diff && idx >= 0 {
            let u = usize::try_from(idx).unwrap_or(0);
            Some(viewer.diff_at(u).map_err(|err| map_editing_error(&err))?)
        } else {
            None
        };
        (Some(v), d)
    } else {
        (None, None)
    };
    let target_index = input.stop_index.unwrap_or(latest_index);
    let founding_update = if input.include_founding {
        read_optional_founding_update_core(
            &mut viewer,
            &mut storage,
            input.app_kind,
            input.local_id,
            input.snapshot_bytes.is_some(),
        )?
    } else {
        None
    };
    let blame = if input.include_blame {
        let doc = viewer
            .checkout_at(target_index)
            .map_err(|err| map_editing_error(&err))?;
        Some(
            compute_document_blame_report(doc, &segments, &baseline_peers, None)
                .map_err(|err| map_editing_error(&err))?,
        )
    } else {
        None
    };
    Ok(InspectHistoryCoreOutput {
        stop_count,
        stops,
        head_version,
        view,
        diff,
        founding_update,
        blame,
    })
}

pub(crate) fn flush_deferred_search_indexes_core<H: EngineHostCallbacks>(
    host: &H,
    editing_sessions: &mut DocumentSessionManager,
) -> usize {
    if !editing_sessions.has_deferred_search_indexes() {
        return 0;
    }
    let mut storage = HostStoragePort::new(host);
    editing_sessions.flush_all_deferred_search_indexes(&mut storage)
}

pub(crate) fn run_index_backfill_batch_core<H: EngineHostCallbacks>(
    host: &H,
    editing_sessions: &mut DocumentSessionManager,
    batch_limit: usize,
    after_cursor: Option<&str>,
) -> Result<IndexBackfillBatchResult, (&'static str, String)> {
    let mut storage = HostStoragePort::new(host);
    // Reserve at least one slot for `run_index_backfill_batch_with_cursor` so
    // it never sees `batch_limit == 0` (read-only mode) and omits
    // `next_document_cursor` while stale documents or containers remain.
    let deferred_budget = batch_limit.saturating_sub(1);
    let flushed = if deferred_budget > 0
        && after_cursor.is_none()
        && editing_sessions.has_deferred_search_indexes()
    {
        editing_sessions.flush_deferred_search_indexes_bounded(&mut storage, deferred_budget)
    } else {
        0
    };
    let mut result = run_index_backfill_batch_with_cursor(
        &mut storage,
        batch_limit.saturating_sub(flushed),
        after_cursor,
    )
    .map_err(|err| map_editing_error(&err))?;
    result.processed_documents = result.processed_documents.saturating_add(flushed);
    Ok(result)
}
