//! Target-neutral Sans-I/O execution strategy shared by `wasm32` and native
//! targets.
//!
//! State machines inside `tearleads-client` never spawn tasks or call async
//! host APIs directly. Instead, every transition returns an [`EngineStep`]
//! carrying the next state and an ordered list of explicit [`HostEffect`] values
//! for the outer adapter (JS runtime on Web/Capacitor/Electrobun, or native
//! Tokio/OS driver on native Rust hosts) to execute and feed back as events.

use crate::ports::{HttpRequest, SaveFileRequest, SqlQuery, WebSocketFrame};

/// Explicit side effect requested by a Sans-I/O client engine transition.
#[derive(Debug, Clone, PartialEq)]
pub enum HostEffect {
    /// Execute a SQL query against [`crate::ports::StoragePort`].
    ExecuteSql {
        /// Correlation identifier echoed when results return.
        request_id: u64,
        /// SQL statement and bindings to run.
        query: SqlQuery,
    },
    /// Send an HTTP request through [`crate::ports::HttpPort`].
    SendHttp {
        /// Correlation identifier echoed when the response returns.
        request_id: u64,
        /// Outgoing HTTP request.
        request: HttpRequest,
    },
    /// Open or reconnect the realtime WebSocket.
    ConnectWebSocket {
        /// WebSocket URL.
        url: String,
    },
    /// Send a frame over the open WebSocket.
    SendWebSocket {
        /// Frame payload.
        frame: WebSocketFrame,
    },
    /// Close the realtime WebSocket.
    CloseWebSocket {
        /// Optional close code.
        code: Option<u16>,
        /// Optional close reason.
        reason: Option<String>,
    },
    /// Schedule a one-shot timer tagged with `timer_id` to fire after `delay_ms`.
    ScheduleTimer {
        /// Unique timer tag so stale firings can be ignored.
        timer_id: u64,
        /// Minimum delay in milliseconds.
        delay_ms: u64,
    },
    /// Cancel a previously scheduled timer.
    CancelTimer {
        /// Timer tag to cancel.
        timer_id: u64,
    },
    /// Invoke a host capability to save a user-visible file.
    SaveFile {
        /// Correlation identifier for completion tracking.
        request_id: u64,
        /// File payload and metadata.
        request: SaveFileRequest,
    },
    /// Clear host native caches as part of device reset.
    ClearNativeCache {
        /// Correlation identifier for completion tracking.
        request_id: u64,
    },
    /// Notify observers that one or more named state slices changed.
    InvalidateSlices {
        /// Slice keys that require snapshot refresh.
        slice_keys: Vec<String>,
    },
}

/// Output of one pure Sans-I/O state-machine step.
#[derive(Debug, Clone, PartialEq)]
pub struct EngineStep<S> {
    /// Next state after handling the input event.
    pub state: S,
    /// Ordered host effects emitted on entering `state`.
    pub effects: Vec<HostEffect>,
}

impl<S> EngineStep<S> {
    /// Builds a step that emits no side effects.
    #[must_use]
    pub const fn pure(state: S) -> Self {
        Self {
            state,
            effects: Vec::new(),
        }
    }

    /// Builds a step with explicit ordered side effects.
    #[must_use]
    pub const fn with_effects(state: S, effects: Vec<HostEffect>) -> Self {
        Self { state, effects }
    }

    /// Returns `true` when this step requested no host effects.
    #[must_use]
    pub fn is_pure(&self) -> bool {
        self.effects.is_empty()
    }
}
