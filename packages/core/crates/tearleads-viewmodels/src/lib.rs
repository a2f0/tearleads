//! UI-framework-agnostic, slice-scoped `ViewModel` layer for Tearleads.
//!
//! Deliberately excludes `wasm_bindgen`, `web_sys`, DOM primitives, and any UI
//! framework types so React (`useSyncExternalStore`), Leptos/Dioxus, or native
//! `SwiftUI`/Compose frontends can all bind directly to the same `ViewModel`s.

/// Headless document-type catalog, calendar recurrence, to-do ordering, and
/// document editor state machines.
pub mod documents;
mod handlers;
/// Headless runtime lifecycle state machines and host profile policy (`SliceId::Runtime`).
pub mod runtime;
/// Subscribable slice identifiers, revision counters, snapshots, and observers.
pub mod slice;
/// Headless store state machines partitioned across ViewModel slices.
pub mod slices;
/// Scoped ViewModel sessions and bounded session registry.
pub mod store;

use tearleads_proto::v1::{ErrorCode, RpcRequest, RpcResponse};
use thiserror::Error;

/// Semantic version of `tearleads-viewmodels`.
pub const VIEWMODELS_VERSION: &str = env!("CARGO_PKG_VERSION");

/// Protobuf RPC method prefix owned by `tearleads-viewmodels`.
pub const VIEWMODELS_METHOD_PREFIX: &str = "tearleads.viewmodels.v1.";

/// Domain and RPC errors produced by `tearleads-viewmodels`.
#[derive(Debug, Error, PartialEq, Eq)]
pub enum ViewModelError {
    /// Failed to decode a Protobuf payload.
    #[error("failed to decode request: {0}")]
    Decode(String),
    /// Request failed domain validation.
    #[error("invalid argument: {0}")]
    InvalidArgument(String),
    /// Referenced `ViewModel` session does not exist.
    #[error("viewmodel session not found: {0}")]
    SessionNotFound(u64),
    /// Session registry reached its maximum concurrent session ceiling.
    #[error("viewmodel session limit exceeded (max {0})")]
    CapacityExceeded(usize),
    /// Internal runtime invariant violation.
    #[error("internal viewmodel error: {0}")]
    Internal(String),
    /// Unknown RPC method under `tearleads.viewmodels.v1`.
    #[error("unimplemented method: {0}")]
    Unimplemented(String),
}

impl ViewModelError {
    const fn code(&self) -> ErrorCode {
        match self {
            Self::Decode(_) => ErrorCode::DecodeError,
            Self::InvalidArgument(_) => ErrorCode::InvalidArgument,
            Self::SessionNotFound(_) => ErrorCode::NotFound,
            Self::CapacityExceeded(_) => ErrorCode::ResourceExhausted,
            Self::Internal(_) => ErrorCode::Internal,
            Self::Unimplemented(_) => ErrorCode::Unimplemented,
        }
    }
}

/// Dispatches a decoded `tearleads.viewmodels.v1.*` [`RpcRequest`].
#[must_use]
pub fn dispatch_request(request: &RpcRequest) -> RpcResponse {
    tearleads_proto::encode_rpc_result(
        handlers::route_rpc(&request.method, &request.payload),
        ViewModelError::code,
    )
}

/// Dispatches only the stateless browser/renderer page-helper subset of
/// `tearleads.viewmodels.v1.*`.
#[must_use]
pub fn dispatch_page_request(request: &RpcRequest) -> RpcResponse {
    tearleads_proto::encode_rpc_result(
        handlers::route_page_rpc(&request.method, &request.payload),
        ViewModelError::code,
    )
}

/// Decodes and dispatches an encoded `tearleads.viewmodels.v1.*` [`RpcRequest`].
#[must_use]
pub fn dispatch_bytes(request_bytes: &[u8]) -> Vec<u8> {
    tearleads_proto::dispatch_encoded_rpc(request_bytes, dispatch_request)
}

#[cfg(test)]
mod test_rpc;
#[cfg(test)]
mod tests {
    use tearleads_proto::v1::ErrorCode;
    use tearleads_proto::viewmodels::v1::{
        CreateViewModelSessionRequest, CreateViewModelSessionResponse, DisposeScopeSessionsRequest,
        DisposeScopeSessionsResponse, DisposeViewModelSessionRequest,
        DisposeViewModelSessionResponse, ListSliceRevisionsRequest, ListSliceRevisionsResponse,
        SliceId as ProtoSliceId, TouchSlicesRequest, TouchSlicesResponse,
    };

    use super::*;
    use crate::slice::{SliceId, SliceObserver, SliceRevision};
    use crate::store::{MAX_VIEWMODEL_SESSIONS, SessionRegistry, ViewModelSession};
    use crate::test_rpc::{call_rpc, call_rpc_err};

    struct RecordingObserver(Vec<(SliceId, SliceRevision)>);

    impl SliceObserver for RecordingObserver {
        fn on_slice_changed(&mut self, slice: SliceId, revision: SliceRevision) {
            self.0.push((slice, revision));
        }
    }

    #[test]
    fn touching_one_slice_does_not_bump_unrelated_slices() {
        let mut session = ViewModelSession::new(1, "db:id:epoch".to_owned());
        let mut observer = RecordingObserver(Vec::new());

        let dirty = session.mark_dirty_and_notify(
            &[SliceId::SyncQueues, SliceId::SyncQueues, SliceId::Explorer],
            &mut observer,
        );
        assert_eq!(
            dirty,
            vec![
                (SliceId::Explorer, SliceRevision(1)),
                (SliceId::SyncQueues, SliceRevision(1)),
            ]
        );
        assert_eq!(observer.0, dirty);
        assert_eq!(session.revision(SliceId::Explorer), SliceRevision(1));
        assert_eq!(session.revision(SliceId::SyncQueues), SliceRevision(1));
        assert_eq!(session.revision(SliceId::Runtime), SliceRevision(0));
        assert_eq!(session.revision(SliceId::Contacts), SliceRevision(0));
        assert_eq!(SliceId::Explorer.key(), "explorer");
        for slice in SliceId::ALL {
            assert_eq!(SliceId::parse_key(slice.key()), Some(slice));
        }
        assert_eq!(SliceId::parse_key("unknown-slice"), None);
    }

    #[test]
    fn registry_enforces_capacity_ceiling_and_reclaims_disposed_slots() {
        let mut registry = SessionRegistry::new();
        let mut ids = Vec::new();
        for idx in 0..MAX_VIEWMODEL_SESSIONS {
            let session = registry.create(format!("scope-{idx}")).unwrap();
            ids.push(session.id);
        }
        assert_eq!(registry.len(), MAX_VIEWMODEL_SESSIONS);
        assert_eq!(
            registry.create("overflow".to_owned()),
            Err(ViewModelError::CapacityExceeded(MAX_VIEWMODEL_SESSIONS))
        );
        assert!(!registry.dispose(ids[0], "wrong-scope"));
        assert!(registry.dispose(ids[0], "scope-0"));
        assert!(!registry.dispose(ids[0], "scope-0"));
        assert!(registry.create("reclaimed".to_owned()).is_ok());

        let disposed_scope = registry.dispose_scope("scope-1");
        assert_eq!(disposed_scope, 1);
        assert!(registry.get(ids[1], "scope-1").is_none());
    }

    #[test]
    fn rpc_lifecycle_enforces_scope_isolation_and_cleans_up() {
        let scope = "test-scope-isolation";
        let other_scope = "other-scope-isolation";
        let created: CreateViewModelSessionResponse = call_rpc(
            "tearleads.viewmodels.v1.ViewModelService/CreateViewModelSession",
            &CreateViewModelSessionRequest {
                scope_key: scope.to_owned(),
            },
        );
        assert!(created.session_id > 0);
        assert_eq!(created.revisions.len(), SliceId::ALL.len());
        assert!(created.revisions.iter().all(|r| r.revision == 0));

        // Cross-scope access must fail with NOT_FOUND and never mutate state.
        let foreign_touch = call_rpc_err(
            "tearleads.viewmodels.v1.ViewModelService/TouchSlices",
            &TouchSlicesRequest {
                session_id: created.session_id,
                scope_key: other_scope.to_owned(),
                slices: vec![ProtoSliceId::Favorites.into()],
            },
        );
        assert_eq!(foreign_touch.code, i32::from(ErrorCode::NotFound));

        // Cross-scope dispose must return false and leave the session alive.
        let foreign_dispose: DisposeViewModelSessionResponse = call_rpc(
            "tearleads.viewmodels.v1.ViewModelService/DisposeViewModelSession",
            &DisposeViewModelSessionRequest {
                session_id: created.session_id,
                scope_key: other_scope.to_owned(),
            },
        );
        assert!(!foreign_dispose.disposed);
        let cleanup: DisposeViewModelSessionResponse = call_rpc(
            "tearleads.viewmodels.v1.ViewModelService/DisposeViewModelSession",
            &DisposeViewModelSessionRequest {
                session_id: created.session_id,
                scope_key: scope.to_owned(),
            },
        );
        assert!(cleanup.disposed);
    }

    #[test]
    fn rpc_lifecycle_tracks_slice_revisions_and_disposes_scope() {
        let scope = "test-scope-revisions";
        let created: CreateViewModelSessionResponse = call_rpc(
            "tearleads.viewmodels.v1.ViewModelService/CreateViewModelSession",
            &CreateViewModelSessionRequest {
                scope_key: scope.to_owned(),
            },
        );

        let touched: TouchSlicesResponse = call_rpc(
            "tearleads.viewmodels.v1.ViewModelService/TouchSlices",
            &TouchSlicesRequest {
                session_id: created.session_id,
                scope_key: scope.to_owned(),
                slices: vec![
                    ProtoSliceId::Favorites.into(),
                    ProtoSliceId::Favorites.into(),
                ],
            },
        );
        assert_eq!(touched.dirty_revisions.len(), 1);
        assert_eq!(
            touched.dirty_revisions[0].slice,
            i32::from(ProtoSliceId::Favorites)
        );
        assert_eq!(touched.dirty_revisions[0].revision, 1);

        let listed: ListSliceRevisionsResponse = call_rpc(
            "tearleads.viewmodels.v1.ViewModelService/ListSliceRevisions",
            &ListSliceRevisionsRequest {
                session_id: created.session_id,
                scope_key: scope.to_owned(),
            },
        );
        let favorites_rev = listed
            .revisions
            .iter()
            .find(|r| r.slice == i32::from(ProtoSliceId::Favorites))
            .unwrap()
            .revision;
        let calendar_rev = listed
            .revisions
            .iter()
            .find(|r| r.slice == i32::from(ProtoSliceId::Calendar))
            .unwrap()
            .revision;
        assert_eq!(favorites_rev, 1);
        assert_eq!(calendar_rev, 0);

        let extra: CreateViewModelSessionResponse = call_rpc(
            "tearleads.viewmodels.v1.ViewModelService/CreateViewModelSession",
            &CreateViewModelSessionRequest {
                scope_key: scope.to_owned(),
            },
        );
        assert!(extra.session_id > created.session_id);

        let bulk_disposed: DisposeScopeSessionsResponse = call_rpc(
            "tearleads.viewmodels.v1.ViewModelService/DisposeScopeSessions",
            &DisposeScopeSessionsRequest {
                scope_key: scope.to_owned(),
            },
        );
        assert_eq!(bulk_disposed.disposed_count, 2);

        let err = call_rpc_err(
            "tearleads.viewmodels.v1.ViewModelService/ListSliceRevisions",
            &ListSliceRevisionsRequest {
                session_id: created.session_id,
                scope_key: scope.to_owned(),
            },
        );
        assert_eq!(err.code, i32::from(ErrorCode::NotFound));
        assert!(err.message.contains("session not found"));
    }
}
