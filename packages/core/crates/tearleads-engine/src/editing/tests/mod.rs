//! Unit and integration tests for `crate::editing`.

mod session_fixture;

pub(crate) mod editing_backfill_projection_tests;
pub(crate) mod editing_blame_oplog_tests;
pub(crate) mod editing_deferred_search_tests;
pub(crate) mod editing_folder_metadata_tests;
pub(crate) mod editing_held_births_tests;
pub(crate) mod editing_history_blame_tests;
pub(crate) mod editing_history_verify_tests;
pub(crate) mod editing_local_projection_tests;
pub(crate) mod editing_projection_edge_tests;
pub(crate) mod editing_queue_exists_tests;
pub(crate) mod editing_session_base_version_tests;
pub(crate) mod editing_session_guards_tests;
pub(crate) mod editing_session_sync_tests;
pub(crate) mod editing_sessions_tests;
