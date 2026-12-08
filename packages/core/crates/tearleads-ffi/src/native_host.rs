//! Native host runtime composition over `tearleads-core`, `tearleads-client`,
//! and `tearleads-viewmodels` with zero `wasm-bindgen` or JS runtime overhead.
//!
//! Composes the seven I/O ports defined in `tearleads-client::ports`, validates
//! target capability profiles via `evaluate_capabilities`, dispatches RPCs
//! directly in-process, and executes Sans-I/O [`HostEffect`] batches against
//! native port drivers and the local [`SessionRegistry`].

use tearleads_client::capabilities::{
    CapabilityEvaluation, HostCapabilities, KeyMaterialStorage, StorageBackend, TargetPlatform,
    evaluate_capabilities,
};
use tearleads_client::execution::HostEffect;
use tearleads_client::ports::{
    BulkCryptoBackend, ClockPort, HostCapabilityPort, HttpPort, HttpResponse, PortError, RngPort,
    SqlQueryResult, StoragePort, WebSocketPort,
};
use tearleads_proto::v1::{RpcRequest, RpcResponse};
use tearleads_viewmodels::slice::{SliceId, SliceRevision};
use tearleads_viewmodels::store::SessionRegistry;

use crate::native_crypto::NativeBulkCrypto;

/// Canonical [`HostCapabilities`] preset for a native mobile or desktop host
/// running directly on `SQLite3MultipleCiphers`, native Rust AES-256-GCM, and
/// OS keychain wrapping storage.
#[must_use]
pub const fn native_host_capabilities() -> HostCapabilities {
    HostCapabilities {
        target_platform: TargetPlatform::Native,
        storage_backend: Some(StorageBackend::NativeSqlite),
        bulk_crypto_backend: Some(BulkCryptoBackend::NativeRust),
        key_material_storage: Some(KeyMaterialStorage::NativeKeychain),
        reuse_database_worker: false,
        persistent_storage: true,
        file_saver: true,
        file_viewer: true,
        password_keychain: true,
        scanner: false,
        purchases: false,
        direct_checkout: false,
        printing_enabled: true,
        native_cache_clear: true,
    }
}

/// Canonical [`HostCapabilities`] preset for a headless native CLI host.
#[must_use]
pub const fn cli_host_capabilities() -> HostCapabilities {
    HostCapabilities {
        target_platform: TargetPlatform::Cli,
        storage_backend: Some(StorageBackend::NativeSqlite),
        bulk_crypto_backend: Some(BulkCryptoBackend::NativeRust),
        key_material_storage: Some(KeyMaterialStorage::NativeKeychain),
        reuse_database_worker: false,
        persistent_storage: true,
        file_saver: true,
        file_viewer: false,
        password_keychain: false,
        scanner: false,
        purchases: false,
        direct_checkout: false,
        printing_enabled: false,
        native_cache_clear: false,
    }
}

/// Typed result of executing a single [`HostEffect`] on [`NativeHostRuntime`].
#[derive(Debug, Clone, PartialEq)]
pub enum NativeEffectOutcome {
    /// Result of [`HostEffect::ExecuteSql`].
    Sql {
        /// Correlation identifier from the originating effect.
        request_id: u64,
        /// Query result returned by [`StoragePort`].
        result: SqlQueryResult,
    },
    /// Result of [`HostEffect::SendHttp`].
    Http {
        /// Correlation identifier from the originating effect.
        request_id: u64,
        /// HTTP response returned by [`HttpPort`].
        response: HttpResponse,
    },
    /// Completed [`HostEffect::ConnectWebSocket`].
    WebSocketConnected {
        /// Target URL passed to [`WebSocketPort::connect`].
        url: String,
    },
    /// Completed [`HostEffect::SendWebSocket`].
    WebSocketSent,
    /// Completed [`HostEffect::CloseWebSocket`].
    WebSocketClosed,
    /// Recorded [`HostEffect::ScheduleTimer`] with computed absolute deadline.
    TimerScheduled {
        /// Timer tag.
        timer_id: u64,
        /// Target Unix epoch millisecond deadline (`clock.now_ms() + delay_ms`).
        fire_at_ms: u64,
    },
    /// Recorded [`HostEffect::CancelTimer`].
    TimerCancelled {
        /// Cancelled timer tag.
        timer_id: u64,
    },
    /// Completed [`HostEffect::SaveFile`].
    FileSaved {
        /// Correlation identifier.
        request_id: u64,
    },
    /// Completed [`HostEffect::ClearNativeCache`].
    NativeCacheCleared {
        /// Correlation identifier.
        request_id: u64,
    },
    /// Completed [`HostEffect::InvalidateSlices`] against a scoped `ViewModel` session.
    SlicesInvalidated {
        /// Deduplicated slices whose revision counters advanced.
        dirty_revisions: Vec<(SliceId, SliceRevision)>,
    },
}

/// Composed native host runtime executing Tearleads engine logic, native bulk
/// crypto, I/O port effects, and slice-scoped `ViewModel` sessions in-process.
#[derive(Debug)]
pub struct NativeHostRuntime<S, H, W, C, R, K> {
    storage: S,
    http: H,
    websocket: W,
    clock: C,
    rng: R,
    host_capabilities: K,
    bulk_crypto: NativeBulkCrypto,
    evaluation: CapabilityEvaluation,
    sessions: SessionRegistry,
}

impl<S, H, W, C, R, K> NativeHostRuntime<S, H, W, C, R, K>
where
    S: StoragePort,
    H: HttpPort,
    W: WebSocketPort,
    C: ClockPort,
    R: RngPort,
    K: HostCapabilityPort,
{
    /// Constructs a validated native host runtime from its six host ports plus
    /// the built-in [`NativeBulkCrypto`] adapter.
    ///
    /// # Errors
    /// Returns [`PortError::InvalidInput`] if [`evaluate_capabilities`] marks
    /// the host's declared capability matrix invalid or incompatible with
    /// native Rust bulk crypto execution.
    pub fn new(
        storage: S,
        http: H,
        websocket: W,
        clock: C,
        rng: R,
        host_capabilities: K,
    ) -> Result<Self, PortError> {
        let declared = host_capabilities.capabilities();
        let evaluation = evaluate_capabilities(&declared);
        if !evaluation.valid {
            return Err(PortError::InvalidInput(format!(
                "invalid native host capability profile: {}",
                evaluation.warnings.join("; ")
            )));
        }
        if evaluation.requires_web_crypto_bulk_aead {
            return Err(PortError::InvalidInput(
                "NativeHostRuntime requires a native bulk-crypto target (Native or Cli)".to_owned(),
            ));
        }
        Ok(Self {
            storage,
            http,
            websocket,
            clock,
            rng,
            host_capabilities,
            bulk_crypto: NativeBulkCrypto::new(),
            evaluation,
            sessions: SessionRegistry::new(),
        })
    }

    /// Returns the validated [`CapabilityEvaluation`] for this host runtime.
    #[must_use]
    pub const fn capability_evaluation(&self) -> &CapabilityEvaluation {
        &self.evaluation
    }

    /// Returns the native hardware-accelerated [`NativeBulkCrypto`] adapter.
    #[must_use]
    pub const fn bulk_crypto(&self) -> &NativeBulkCrypto {
        &self.bulk_crypto
    }

    /// Returns a shared reference to the composed [`StoragePort`].
    #[must_use]
    pub const fn storage(&self) -> &S {
        &self.storage
    }

    /// Returns a mutable reference to the composed [`StoragePort`].
    #[must_use]
    pub const fn storage_mut(&mut self) -> &mut S {
        &mut self.storage
    }

    /// Returns a shared reference to the composed [`HttpPort`].
    #[must_use]
    pub const fn http(&self) -> &H {
        &self.http
    }

    /// Returns a shared reference to the composed [`WebSocketPort`].
    #[must_use]
    pub const fn websocket(&self) -> &W {
        &self.websocket
    }

    /// Returns a shared reference to the composed [`ClockPort`].
    #[must_use]
    pub const fn clock(&self) -> &C {
        &self.clock
    }

    /// Returns a mutable reference to the composed [`RngPort`].
    #[must_use]
    pub const fn rng_mut(&mut self) -> &mut R {
        &mut self.rng
    }

    /// Returns a shared reference to the composed [`HostCapabilityPort`].
    #[must_use]
    pub const fn host_capabilities(&self) -> &K {
        &self.host_capabilities
    }

    /// Returns a shared reference to the in-process `ViewModel` [`SessionRegistry`].
    #[must_use]
    pub const fn sessions(&self) -> &SessionRegistry {
        &self.sessions
    }

    /// Returns a mutable reference to the in-process `ViewModel` [`SessionRegistry`].
    #[must_use]
    pub const fn sessions_mut(&mut self) -> &mut SessionRegistry {
        &mut self.sessions
    }

    /// Dispatches a decoded Protobuf [`RpcRequest`] directly in-process across
    /// `tearleads-core`, `tearleads-client`, and `tearleads-viewmodels`.
    #[must_use]
    pub fn dispatch_rpc(&self, request: &RpcRequest) -> RpcResponse {
        crate::dispatch_request(request)
    }

    /// Dispatches an encoded Protobuf `RpcRequest` directly in-process and wipes
    /// the owned request buffer before returning the encoded `RpcResponse`.
    #[must_use]
    pub fn dispatch_rpc_bytes(&self, request_bytes: Vec<u8>) -> Vec<u8> {
        crate::dispatch_owned_bytes(request_bytes)
    }

    /// Executes one Sans-I/O [`HostEffect`] against the composed native ports.
    ///
    /// When executing [`HostEffect::InvalidateSlices`], callers must supply the
    /// active `session_id` and `scope_key` so slice revisions advance only on
    /// the matching scoped `ViewModel` session.
    ///
    /// # Errors
    /// Returns the underlying [`PortError`] from the invoked port, or
    /// [`PortError::InvalidInput`] if slice invalidation references an unknown
    /// slice key or missing/mismatched `ViewModel` session.
    pub fn execute_effect(
        &mut self,
        session_id: Option<u64>,
        scope_key: Option<&str>,
        effect: &HostEffect,
    ) -> Result<NativeEffectOutcome, PortError> {
        match effect {
            HostEffect::ExecuteSql { request_id, query } => {
                let result = self.storage.exec(query)?;
                Ok(NativeEffectOutcome::Sql {
                    request_id: *request_id,
                    result,
                })
            }
            HostEffect::SendHttp {
                request_id,
                request,
            } => {
                let response = self.http.send(request)?;
                Ok(NativeEffectOutcome::Http {
                    request_id: *request_id,
                    response,
                })
            }
            HostEffect::ConnectWebSocket { url } => {
                self.websocket.connect(url)?;
                Ok(NativeEffectOutcome::WebSocketConnected { url: url.clone() })
            }
            HostEffect::SendWebSocket { frame } => {
                self.websocket.send(frame.clone())?;
                Ok(NativeEffectOutcome::WebSocketSent)
            }
            HostEffect::CloseWebSocket { code, reason } => {
                self.websocket.close(*code, reason.as_deref());
                Ok(NativeEffectOutcome::WebSocketClosed)
            }
            HostEffect::ScheduleTimer { timer_id, delay_ms } => {
                let fire_at_ms = self.clock.now_ms().saturating_add(*delay_ms);
                Ok(NativeEffectOutcome::TimerScheduled {
                    timer_id: *timer_id,
                    fire_at_ms,
                })
            }
            HostEffect::CancelTimer { timer_id } => Ok(NativeEffectOutcome::TimerCancelled {
                timer_id: *timer_id,
            }),
            HostEffect::SaveFile {
                request_id,
                request,
            } => {
                self.host_capabilities.save_file(request)?;
                Ok(NativeEffectOutcome::FileSaved {
                    request_id: *request_id,
                })
            }
            HostEffect::ClearNativeCache { request_id } => {
                self.host_capabilities.clear_native_cache()?;
                Ok(NativeEffectOutcome::NativeCacheCleared {
                    request_id: *request_id,
                })
            }
            HostEffect::InvalidateSlices { slice_keys } => {
                self.invalidate_slices(session_id, scope_key, slice_keys)
            }
        }
    }

    /// Executes an ordered sequence of [`HostEffect`] values, stopping at the
    /// first error.
    ///
    /// # Errors
    /// Returns the first [`PortError`] raised by [`Self::execute_effect`].
    pub fn execute_effects(
        &mut self,
        session_id: Option<u64>,
        scope_key: Option<&str>,
        effects: &[HostEffect],
    ) -> Result<Vec<NativeEffectOutcome>, PortError> {
        let mut outcomes = Vec::with_capacity(effects.len());
        for effect in effects {
            outcomes.push(self.execute_effect(session_id, scope_key, effect)?);
        }
        Ok(outcomes)
    }

    fn invalidate_slices(
        &mut self,
        session_id: Option<u64>,
        scope_key: Option<&str>,
        slice_keys: &[String],
    ) -> Result<NativeEffectOutcome, PortError> {
        let (Some(id), Some(scope)) = (session_id, scope_key) else {
            return Err(PortError::InvalidInput(
                "InvalidateSlices requires both session_id and scope_key".to_owned(),
            ));
        };
        let mut slices = Vec::with_capacity(slice_keys.len());
        for key in slice_keys {
            let Some(slice) = SliceId::parse_key(key) else {
                return Err(PortError::InvalidInput(format!(
                    "unknown ViewModel slice key: {key}"
                )));
            };
            slices.push(slice);
        }
        let Some(session) = self.sessions.get_mut(id, scope) else {
            return Err(PortError::Unavailable(format!(
                "ViewModel session {id} not found for scope"
            )));
        };
        let dirty_revisions = session.mark_dirty(&slices);
        Ok(NativeEffectOutcome::SlicesInvalidated { dirty_revisions })
    }
}
