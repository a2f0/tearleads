//! Protobuf RPC handler for `tearleads.viewmodels.v1.ViewModelService`.

use tearleads_proto::viewmodels::v1::{
    CreateViewModelSessionRequest, CreateViewModelSessionResponse, DisposeScopeSessionsRequest,
    DisposeScopeSessionsResponse, DisposeViewModelSessionRequest, DisposeViewModelSessionResponse,
    ListSliceRevisionsRequest, ListSliceRevisionsResponse, SliceId as ProtoSliceId,
    SliceRevision as ProtoSliceRevision, TouchSlicesRequest, TouchSlicesResponse,
    ViewModelServiceHandler,
};

use crate::ViewModelError;
use crate::slice::{SliceId, SliceRevision};
use crate::store::{MAX_SCOPE_KEY_LEN, with_global_registry};

pub(super) struct ViewModelHandler;

fn require_scope_key(scope_key: &str) -> Result<(), ViewModelError> {
    if scope_key.trim().is_empty() {
        return Err(ViewModelError::InvalidArgument(
            "scope_key must not be empty".to_owned(),
        ));
    }
    if scope_key.len() > MAX_SCOPE_KEY_LEN {
        return Err(ViewModelError::InvalidArgument(format!(
            "scope_key exceeds maximum length ({MAX_SCOPE_KEY_LEN} bytes)"
        )));
    }
    Ok(())
}

impl ViewModelServiceHandler for ViewModelHandler {
    type Error = ViewModelError;

    fn create_view_model_session(
        &self,
        request: CreateViewModelSessionRequest,
    ) -> Result<CreateViewModelSessionResponse, Self::Error> {
        require_scope_key(&request.scope_key)?;
        let session = with_global_registry(|registry| registry.create(request.scope_key))?;
        Ok(CreateViewModelSessionResponse {
            session_id: session.id,
            revisions: to_proto_revisions(&session.all_revisions()),
        })
    }

    fn dispose_view_model_session(
        &self,
        request: DisposeViewModelSessionRequest,
    ) -> Result<DisposeViewModelSessionResponse, Self::Error> {
        require_scope_key(&request.scope_key)?;
        let disposed = with_global_registry(|registry| {
            Ok(registry.dispose(request.session_id, &request.scope_key))
        })?;
        Ok(DisposeViewModelSessionResponse { disposed })
    }

    fn dispose_scope_sessions(
        &self,
        request: DisposeScopeSessionsRequest,
    ) -> Result<DisposeScopeSessionsResponse, Self::Error> {
        require_scope_key(&request.scope_key)?;
        let disposed_count =
            with_global_registry(|registry| Ok(registry.dispose_scope(&request.scope_key)))?;
        let disposed_count = u32::try_from(disposed_count).unwrap_or(u32::MAX);
        Ok(DisposeScopeSessionsResponse { disposed_count })
    }

    fn list_slice_revisions(
        &self,
        request: ListSliceRevisionsRequest,
    ) -> Result<ListSliceRevisionsResponse, Self::Error> {
        require_scope_key(&request.scope_key)?;
        let revisions = with_global_registry(|registry| {
            let session = registry
                .get(request.session_id, &request.scope_key)
                .ok_or(ViewModelError::SessionNotFound(request.session_id))?;
            Ok(session.all_revisions())
        })?;
        Ok(ListSliceRevisionsResponse {
            session_id: request.session_id,
            revisions: to_proto_revisions(&revisions),
        })
    }

    fn touch_slices(
        &self,
        request: TouchSlicesRequest,
    ) -> Result<TouchSlicesResponse, Self::Error> {
        require_scope_key(&request.scope_key)?;
        let mut slices = Vec::with_capacity(request.slices.len());
        for raw_slice in request.slices {
            slices.push(parse_slice_id(raw_slice)?);
        }
        let dirty = with_global_registry(|registry| {
            let session = registry
                .get_mut(request.session_id, &request.scope_key)
                .ok_or(ViewModelError::SessionNotFound(request.session_id))?;
            Ok(session.mark_dirty(&slices))
        })?;
        Ok(TouchSlicesResponse {
            session_id: request.session_id,
            dirty_revisions: to_proto_revisions(&dirty),
        })
    }
}

fn parse_slice_id(raw: i32) -> Result<SliceId, ViewModelError> {
    match ProtoSliceId::try_from(raw) {
        Ok(ProtoSliceId::Runtime) => Ok(SliceId::Runtime),
        Ok(ProtoSliceId::Explorer) => Ok(SliceId::Explorer),
        Ok(ProtoSliceId::DocumentSession) => Ok(SliceId::DocumentSession),
        Ok(ProtoSliceId::DocumentHistory) => Ok(SliceId::DocumentHistory),
        Ok(ProtoSliceId::Calendar) => Ok(SliceId::Calendar),
        Ok(ProtoSliceId::SyncQueues) => Ok(SliceId::SyncQueues),
        Ok(ProtoSliceId::OrgManager) => Ok(SliceId::OrgManager),
        Ok(ProtoSliceId::Favorites) => Ok(SliceId::Favorites),
        Ok(ProtoSliceId::Contacts) => Ok(SliceId::Contacts),
        Ok(ProtoSliceId::SystemMonitor) => Ok(SliceId::SystemMonitor),
        Ok(ProtoSliceId::Unspecified) | Err(_) => Err(ViewModelError::InvalidArgument(format!(
            "invalid slice id: {raw}"
        ))),
    }
}

const fn to_proto_slice_id(slice: SliceId) -> ProtoSliceId {
    match slice {
        SliceId::Runtime => ProtoSliceId::Runtime,
        SliceId::Explorer => ProtoSliceId::Explorer,
        SliceId::DocumentSession => ProtoSliceId::DocumentSession,
        SliceId::DocumentHistory => ProtoSliceId::DocumentHistory,
        SliceId::Calendar => ProtoSliceId::Calendar,
        SliceId::SyncQueues => ProtoSliceId::SyncQueues,
        SliceId::OrgManager => ProtoSliceId::OrgManager,
        SliceId::Favorites => ProtoSliceId::Favorites,
        SliceId::Contacts => ProtoSliceId::Contacts,
        SliceId::SystemMonitor => ProtoSliceId::SystemMonitor,
    }
}

fn to_proto_revisions(revisions: &[(SliceId, SliceRevision)]) -> Vec<ProtoSliceRevision> {
    revisions
        .iter()
        .map(|&(slice, rev)| ProtoSliceRevision {
            slice: to_proto_slice_id(slice).into(),
            revision: rev.0,
        })
        .collect()
}
