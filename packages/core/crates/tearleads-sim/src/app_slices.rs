//! Typed reads of the view-model slices the app renders.
//!
//! A read goes through `EngineSliceService/GetSliceSnapshot`, the RPC the app's
//! views call, so it sees what a view would: the engine's own projection of
//! its database and sync runtime, and nothing the engine does not expose.

use tearleads_proto::engine::v1 as pb;
use tearleads_proto::engine::v1::get_slice_snapshot_request::Params;
use tearleads_proto::engine::v1::get_slice_snapshot_response::State;

use crate::app_device::AppDevice;
use crate::app_rpc::rpc;
use crate::error::SimError;

/// One slice as a view would receive it.
#[derive(Debug, Clone)]
pub struct SliceSnapshot<T> {
    /// Revision of the slice, which moves whenever a view has to read again.
    pub revision: u64,
    /// Decoded state.
    pub state: T,
}

/// The parameters of one slice, which also name the state it answers with.
pub trait SliceParams: Sized {
    /// State the engine answers these parameters with.
    type State;
    /// Slice key, as it appears in invalidations.
    const KEY: &'static str;

    /// Wraps these parameters for the request.
    fn into_params(self) -> Params;

    /// The state, when the response holds this slice.
    fn read_state(state: State) -> Option<Self::State>;
}

macro_rules! slices {
    ($($key:literal, $params:ident, $state:ident, $arm:ident;)+) => {$(
        impl SliceParams for pb::$params {
            type State = pb::$state;
            const KEY: &'static str = $key;

            fn into_params(self) -> Params {
                Params::$arm(self)
            }

            fn read_state(state: State) -> Option<Self::State> {
                match state {
                    State::$arm(state) => Some(state),
                    _ => None,
                }
            }
        }
    )+};
}

slices! {
    "runtime", RuntimeSliceParams, RuntimeSliceState, Runtime;
    "explorer", ExplorerSliceParams, ExplorerSliceState, Explorer;
    "document-session", DocumentSessionSliceParams, DocumentSessionSliceState, DocumentSession;
    "document-history", DocumentHistorySliceParams, DocumentHistorySliceState, DocumentHistory;
    "calendar", CalendarSliceParams, CalendarSliceState, Calendar;
    "sync-queues", SyncQueuesSliceParams, SyncQueuesSliceState, SyncQueues;
    "org-manager", OrgManagerSliceParams, OrgManagerSliceState, OrgManager;
    "favorites", FavoritesSliceParams, FavoritesSliceState, Favorites;
    "contacts", ContactsSliceParams, ContactsSliceState, Contacts;
    "system-monitor", SystemMonitorSliceParams, SystemMonitorSliceState, SystemMonitor;
}

impl AppDevice {
    /// Reads the slice that `params` select, for example
    /// `device.slice(ExplorerSliceParams::default())`.
    ///
    /// # Errors
    /// Returns [`SimError::Internal`] if the engine refuses the parameters or
    /// answers for another slice.
    pub fn slice<P: SliceParams>(
        &mut self,
        params: P,
    ) -> Result<SliceSnapshot<P::State>, SimError> {
        let answer: pb::GetSliceSnapshotResponse = self.call(
            rpc!(Slice, GetSliceSnapshot),
            &pb::GetSliceSnapshotRequest {
                params: Some(params.into_params()),
            },
        )?;
        let answered_for = answer.slice;
        answer
            .state
            .filter(|_| answered_for == P::KEY)
            .and_then(P::read_state)
            .map(|state| SliceSnapshot {
                revision: answer.revision,
                state,
            })
            .ok_or_else(|| {
                SimError::Internal(format!(
                    "asked for slice {:?}, got {answered_for:?}",
                    P::KEY
                ))
            })
    }
}
