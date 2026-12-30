//! Slice badge count caching and dirty-slice re-exports for `tearleads-engine-wasm`.

#[cfg(test)]
use serde_json::{Value, json};
use tearleads_viewmodels::slice::SliceId;

use crate::documents::commands_projection::{count_pending_downloads, count_recovery_folders};
use crate::host_bridge::EngineHostCallbacks;
use crate::queries::commands_pending_writes::count_orphaned_documents;
use crate::session_state::WasmEngineState;
#[cfg(test)]
pub(crate) use crate::slice_dirty::{dirty_slices_for_command, dirty_slices_for_save_document};

#[cfg(test)]
pub(crate) fn cmd_list_slice_revisions(state: &WasmEngineState) -> Value {
    let entries: Vec<Value> = state
        .all_slice_revisions()
        .into_iter()
        .map(|(slice, rev)| json!({ "slice": slice.key(), "revision": rev.0 }))
        .collect();
    json!({ "revisions": entries })
}

fn badge_revision_key(state: &WasmEngineState) -> (u64, u64, u64) {
    (
        state.slice_revision(SliceId::Explorer).0,
        state.slice_revision(SliceId::SyncQueues).0,
        state.slice_revision(SliceId::DocumentSession).0,
    )
}

pub(crate) fn resolve_slice_badge_counts<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    org_filter: Option<&str>,
) -> Result<(usize, usize), (&'static str, String)> {
    let rev_key = badge_revision_key(state);
    if let Some(cached) = state.slice_badge_counts.get(rev_key, org_filter) {
        return Ok(cached);
    }
    let pending = count_pending_downloads(host, org_filter)?;
    let recovery = count_recovery_folders(host, org_filter)?;
    state
        .slice_badge_counts
        .insert(rev_key, org_filter, (pending, recovery));
    Ok((pending, recovery))
}

pub(crate) fn resolve_orphaned_document_count<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
) -> Result<usize, (&'static str, String)> {
    let rev_key = badge_revision_key(state);
    if let Some(cached) = state.slice_badge_counts.get_orphaned(rev_key) {
        return Ok(cached);
    }
    let count = count_orphaned_documents(host)?;
    state.slice_badge_counts.set_orphaned(rev_key, count);
    Ok(count)
}
