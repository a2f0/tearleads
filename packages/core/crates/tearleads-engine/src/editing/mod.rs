//! Interactive CRDT document editing sessions across all 26 kinds, document
//! history timeline replay / founding-update inspection / scratch verification
//! / field & text blame, bounded FTS5/calendar/container lazy backfill, and
//! device-first local projection coordination.

/// Bounded incremental FTS5 search, calendar, and container-search lazy backfill.
pub mod backfill;
mod backfill_queries;
/// Structured field-level, row-level, deletion-tombstone, and text-span writer
/// attribution/blame.
pub mod blame;
mod blame_oplog;
mod blame_text;
mod blame_tombstones;
mod blame_types;
pub(crate) mod cancelled_moves;
pub(crate) mod container_metadata_ops;
/// Container move, cancel-move, and blocked-create discard mutations.
pub mod container_move;
/// Device-first container create, system-container ensure, rename, and icon mutations.
pub mod container_mutations;
mod container_primary_doc;
/// Device-first durable document relinking (`relinkDocument`).
pub mod document_relink;
pub(crate) mod document_relink_intent;
/// Forward-only CRDT document content restore (`restoreDocumentContent`).
pub mod document_restore;
/// Unified typed error model for interactive editing, history, backfill, and projections.
pub mod error;
/// Release of documents whose first edits an import held back.
pub mod held_births;
mod held_documents;
/// Document history timeline replay (`DocumentHistoryViewer`).
pub mod history;
mod history_canonical;
/// Pure snapshot comparison between adjacent history stops.
pub mod history_diff;
mod history_unit_runs;
/// Founding-update replay and scratch-state history verification.
pub mod history_verify;
mod local_copies;
/// Device-first local projection coordinator (`LocalProjectionStore` semantics).
pub mod local_projection;
/// SQLite queries and mutations for container nodes, hydrated summaries, and primary documents.
pub mod local_projection_queries;
/// Pending content and attachment download queue queries.
pub mod pending_downloads;
/// Reconcile signal latches, foreground pause gate, and remote container growth.
pub mod reconcile_signals;
/// Dormant recovery folder queries and revision-gated explicit discard.
pub mod recovery_folders;
/// Stateful in-memory interactive CRDT document session manager (`DocumentSessionManager`).
pub mod session;
mod session_manager;
/// Fine-grained CRDT edit operators over `LoroDoc` across all 26 kinds.
pub mod session_ops;
mod session_ops_validate;
mod session_persist;
mod session_refresh;
mod session_search_flush;
/// Explicit lifecycle state machine for open interactive document sessions.
pub mod session_state;
/// Session options, edit operations, snapshot shapes, and icon/access helpers.
pub mod session_types;
mod system_container_lookup;

pub use backfill::{
    CALENDAR_INDEXABLE_DOCUMENT_KINDS, DEFAULT_BACKFILL_BATCH_LIMIT, IndexBackfillBatchResult,
    IndexBackfillProgress, is_calendar_indexable_kind, read_index_backfill_progress,
    run_index_backfill_batch, run_index_backfill_batch_with_cursor,
};
pub use blame::{
    CharacterOpId, DeletedRowTombstone, DeletedTextRegion, DocumentAttributionInterval,
    DocumentBlameRange, DocumentBlameReport, DocumentCharacterBlame, DocumentCharacterBlameSummary,
    DocumentContributor, DocumentFieldBlame, DocumentRowBlame, DocumentTextBlameSummary,
    FieldEditor, FieldHistoryEntry, OpIdAttribution, PeerWriterAttribution, RowCellChange,
    RowHistoryEntry, TextCharBlameSource, compute_document_blame_report, extract_field_editors,
    extract_text_char_blame_source, inspect_deleted_regions, inspect_deleted_rows,
    inspect_field_history, inspect_row_history, resolve_op_id_attribution,
    summarize_document_blame, summarize_document_contributors, summarize_field_blame,
    summarize_text_blame_from_doc, writer_by_peer_id,
};
pub use cancelled_moves::is_cancelled;
pub use container_metadata_ops::refresh_container_projection_from_metadata;
pub use container_move::{
    CancelContainerMoveResult, MoveContainerResult, cancel_container_move,
    discard_blocked_container_create, move_container,
};
pub use container_mutations::{
    CreateChildContainerInput, CreateChildContainerResult, EnsureSystemContainerAction,
    EnsureSystemContainerInput, EnsureSystemContainerResult, create_child_container,
};
pub use container_primary_doc::{
    rename_container, rename_container_with_signer, set_container_icon,
    set_container_icon_with_signer, set_container_primary_document,
    set_container_primary_document_with_signer,
};
pub use document_relink::{RelinkDocumentInput, RelinkDocumentResult, relink_document};
pub use document_restore::{
    RestoreDocumentInput, RestoreDocumentPayload, RestoreDocumentResult, RestoreDocumentRow,
    RestoreDocumentSource, restore_document_content,
};
pub use error::EditingError;
pub use held_births::{MAX_BIRTH_HOLD_MS, release_held_birth};
pub use held_documents::{
    SystemFolder, ensure_system_container, ensure_system_container_with_signer,
    release_held_documents,
};
pub use history::{
    DocumentHistoryStop, DocumentHistoryViewer, HistoryVersionEntry, order_history_stops,
    order_history_stops_by_lamport, read_document_history_view,
};
pub use history_diff::{
    DocumentHistoryAttachmentsChange, DocumentHistoryChange, DocumentHistoryRowChange,
    DocumentHistoryRowsChange, DocumentHistoryTextChange, DocumentHistoryView,
    compare_document_history_views,
};
pub use history_verify::{
    CreditedHistoryUpdate, DocumentFoundingUpdate, DocumentHistoryVerifiedRange,
    HistoryComparisonOutcome, HistoryVerificationVerdict, ScratchHistoryVerification,
    compare_local_and_signed_docs, credit_document_history_updates,
    credit_document_history_updates_with_claims, read_founding_update,
    read_local_founding_update_from_storage, verify_remote_history_against_local,
    verify_update_sequence_in_scratch,
};
pub use local_projection::{
    DiscoveredDocumentTarget, LocalProjectionCoordinator, LocalProjectionHydrationStatus,
    LocalProjectionReconcileReason, LocalProjectionReconcileSignal, LocalProjectionSnapshot,
    ReconcileSignalState, has_remote_backed_container_membership_growth,
    is_reconcilable_container_node, is_remote_backed_container_node,
};
pub use local_projection_queries::{
    ContainerProjectionDelta, ProjectionContainerNode, ProjectionDocumentSummary,
    compute_container_metadata_ready, load_container_projection_nodes, load_document_summary,
    query_container_document_summaries,
};
pub use pending_downloads::{
    PendingDownloadObjectKind, PendingDownloadQueueItem, PendingDownloadReason,
    count_pending_downloads, list_pending_downloads,
};
pub use recovery_folders::{RecoveryFolder, discard_recovery_folder, list_recovery_folders};
pub use session::{DocumentSession, DocumentSessionManager};
pub use session_manager::ApplySessionEditRequest;
pub use session_ops::replace_document_attachment;
pub use session_refresh::persist_attachment_projections_in_tx;
pub use session_state::{
    DocumentSessionLifecycle, DocumentSessionStateEvent, SessionSearchIndexEvent,
    SessionSearchIndexState, transition_session_lifecycle, transition_session_search_index,
};
pub use session_types::{
    CONTAINER_METADATA_APP_KIND, DOCUMENTS_APP_KIND, DocumentSessionCommitMode,
    DocumentSessionEdit, DocumentSessionSnapshot, DocumentSessionWriteAccess,
    OpenDocumentSessionOptions, SessionEditOutcome, TextSpliceEncoding,
    can_write_effective_access_level, normalize_effective_access_level, normalize_icon_id,
    read_stored_document_icon, resolve_export_base_version, write_stored_document_icon,
};

#[cfg(test)]
pub(crate) mod tests;
