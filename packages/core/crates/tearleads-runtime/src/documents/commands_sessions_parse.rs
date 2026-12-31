//! Error mapping for interactive document session, history, blame, and
//! backfill commands in `tearleads-engine-wasm`.

use tearleads_engine::editing::EditingError;

#[inline(never)]
pub(crate) fn map_editing_error(err: &EditingError) -> (&'static str, String) {
    if err.is_storage_full() {
        return ("storage_full", err.to_string());
    }
    let code = match err {
        EditingError::DocumentNotFound(_) | EditingError::ContainerNotFound(_) => "not_found",
        EditingError::SessionNotOpen(_) => "session_not_open",
        EditingError::ReadOnlyAccess(_) => "read_only",
        EditingError::RelinkedElsewhere(_) => "relinked_elsewhere",
        EditingError::RemotelyPurged(_) => "remotely_purged",
        EditingError::HistoryStopOutOfRange { .. }
        | EditingError::InvalidInput(_)
        | EditingError::PrimaryDocumentUnavailable { .. } => "invalid_params",
        EditingError::Crdt(_) | EditingError::HistoryDependencyCycle => "crdt_error",
        EditingError::Repo(_) => "repo_error",
        EditingError::Sync(_) => "sync_error",
        EditingError::Port(_) => "port_error",
    };
    (code, err.to_string())
}
