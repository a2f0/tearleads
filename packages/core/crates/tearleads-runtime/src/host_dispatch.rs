//! Monomorphic host-callback adapters (`DynEngineHost` for borrowed hosts and
//! `StaticEngineHost` for zero-sized `'static` hosts) so `tearleads-runtime`
//! compiles all internal handlers once without cross-crate generic duplication.

use core::cell::Cell;

use tearleads_client::ports::{PortError, SqlQuery, SqlQueryResult};
use tearleads_engine::blobs::BlobError;

use crate::host_bridge::EngineHostCallbacks;

/// Monomorphic [`EngineHostCallbacks`] adapter over `&dyn EngineHostCallbacks`
/// so borrowed hosts (`tearleads-native`, `tearleads-sim`, `tearleads-fuzz`,
/// tests) share one compiled handler tree inside `tearleads-runtime`.
pub(crate) struct DynEngineHost<'a>(pub(crate) &'a dyn EngineHostCallbacks);

impl EngineHostCallbacks for DynEngineHost<'_> {
    #[inline(never)]
    fn now_ms(&self) -> u64 {
        self.0.now_ms()
    }

    #[inline(never)]
    fn fill_random(&self, dst: &mut [u8]) -> Result<(), PortError> {
        self.0.fill_random(dst)
    }

    #[inline(never)]
    fn locks_per_statement(&self) -> bool {
        self.0.locks_per_statement()
    }

    #[inline(never)]
    fn exec_sql_direct(&self, query: &SqlQuery) -> Result<SqlQueryResult, PortError> {
        self.0.exec_sql_direct(query)
    }

    #[inline(never)]
    fn read_blob_direct(&self, storage_key: &str) -> Result<Option<Vec<u8>>, BlobError> {
        self.0.read_blob_direct(storage_key)
    }

    #[inline(never)]
    fn write_blob_direct(&self, storage_key: &str, bytes: &[u8]) -> Result<(), BlobError> {
        self.0.write_blob_direct(storage_key, bytes)
    }

    #[inline(never)]
    fn delete_blob_direct(&self, storage_key: &str) -> Result<(), BlobError> {
        self.0.delete_blob_direct(storage_key)
    }
}

thread_local! {
    static ACTIVE_STATIC_HOST: Cell<Option<&'static dyn EngineHostCallbacks>> =
        const { Cell::new(None) };
}

/// RAII guard installing a `'static` [`EngineHostCallbacks`] for the duration
/// of a [`crate::dispatch_engine_proto_with_static_host`] call and restoring
/// any enclosing host on exit.
pub(crate) struct ActiveStaticHostGuard(Option<&'static dyn EngineHostCallbacks>);

impl ActiveStaticHostGuard {
    pub(crate) fn enter(host: &'static dyn EngineHostCallbacks) -> Self {
        let prev = ACTIVE_STATIC_HOST.with(|slot| slot.replace(Some(host)));
        Self(prev)
    }
}

impl Drop for ActiveStaticHostGuard {
    fn drop(&mut self) {
        let prev = self.0.take();
        ACTIVE_STATIC_HOST.with(|slot| slot.set(prev));
    }
}

/// Zero-sized [`EngineHostCallbacks`] proxy reading the active `'static` host
/// installed by [`ActiveStaticHostGuard`].
///
/// Keeping this adapter zero-sized and monomorphized inside `tearleads-runtime`
/// lets LLVM eliminate the `host` parameter across internal handlers and avoids
/// cross-crate generic duplication in thin host crates such as
/// `tearleads-engine-wasm`.
#[derive(Clone, Copy)]
pub(crate) struct StaticEngineHost;

impl EngineHostCallbacks for StaticEngineHost {
    #[inline(never)]
    fn now_ms(&self) -> u64 {
        ACTIVE_STATIC_HOST.with(|slot| slot.get().map_or(0, EngineHostCallbacks::now_ms))
    }

    #[inline(never)]
    fn fill_random(&self, dst: &mut [u8]) -> Result<(), PortError> {
        ACTIVE_STATIC_HOST.with(|slot| match slot.get() {
            Some(host) => host.fill_random(dst),
            None => Err(PortError::CryptoFailed(
                "static engine host not active".to_owned(),
            )),
        })
    }

    #[inline(never)]
    fn locks_per_statement(&self) -> bool {
        ACTIVE_STATIC_HOST.with(|slot| {
            slot.get()
                .is_some_and(EngineHostCallbacks::locks_per_statement)
        })
    }

    #[inline(never)]
    fn exec_sql_direct(&self, query: &SqlQuery) -> Result<SqlQueryResult, PortError> {
        ACTIVE_STATIC_HOST.with(|slot| match slot.get() {
            Some(host) => host.exec_sql_direct(query),
            None => Err(PortError::Unavailable(
                "static engine host not active".to_owned(),
            )),
        })
    }

    #[inline(never)]
    fn read_blob_direct(&self, storage_key: &str) -> Result<Option<Vec<u8>>, BlobError> {
        ACTIVE_STATIC_HOST.with(|slot| match slot.get() {
            Some(host) => host.read_blob_direct(storage_key),
            None => Err(BlobError::Io("static engine host not active".to_owned())),
        })
    }

    #[inline(never)]
    fn write_blob_direct(&self, storage_key: &str, bytes: &[u8]) -> Result<(), BlobError> {
        ACTIVE_STATIC_HOST.with(|slot| match slot.get() {
            Some(host) => host.write_blob_direct(storage_key, bytes),
            None => Err(BlobError::Io("static engine host not active".to_owned())),
        })
    }

    #[inline(never)]
    fn delete_blob_direct(&self, storage_key: &str) -> Result<(), BlobError> {
        ACTIVE_STATIC_HOST.with(|slot| match slot.get() {
            Some(host) => host.delete_blob_direct(storage_key),
            None => Err(BlobError::Io("static engine host not active".to_owned())),
        })
    }
}

#[cfg(test)]
mod tests {
    use tearleads_proto::Message as _;
    use tearleads_proto::v1::{RpcRequest, RpcResponse, rpc_response};

    use super::*;
    use crate::proto_dispatch::dispatch_engine_proto_with_static_host;
    use crate::session_state::WasmEngineState;

    struct StubStaticHost(u64);

    impl EngineHostCallbacks for StubStaticHost {
        fn now_ms(&self) -> u64 {
            self.0
        }

        fn fill_random(&self, dst: &mut [u8]) -> Result<(), PortError> {
            dst.fill(0xA5);
            Ok(())
        }

        fn locks_per_statement(&self) -> bool {
            self.0 % 2 == 1
        }

        fn exec_sql_direct(&self, _query: &SqlQuery) -> Result<SqlQueryResult, PortError> {
            Err(PortError::Unavailable("stub".to_owned()))
        }

        fn read_blob_direct(&self, _storage_key: &str) -> Result<Option<Vec<u8>>, BlobError> {
            Ok(Some(vec![1, 2, 3]))
        }

        fn write_blob_direct(&self, _storage_key: &str, _bytes: &[u8]) -> Result<(), BlobError> {
            Ok(())
        }

        fn delete_blob_direct(&self, _storage_key: &str) -> Result<(), BlobError> {
            Ok(())
        }
    }

    static HOST_A: StubStaticHost = StubStaticHost(111);
    static HOST_B: StubStaticHost = StubStaticHost(222);

    #[test]
    fn static_host_guard_nests_restores_and_fails_closed_when_inactive() {
        assert_eq!(StaticEngineHost.now_ms(), 0);
        assert!(!StaticEngineHost.locks_per_statement());
        assert!(StaticEngineHost.fill_random(&mut [0_u8; 4]).is_err());
        assert!(
            StaticEngineHost
                .exec_sql_direct(&SqlQuery {
                    sql: "SELECT 1".to_owned(),
                    bindings: Vec::new(),
                })
                .is_err()
        );
        assert!(StaticEngineHost.read_blob_direct("k").is_err());
        assert!(StaticEngineHost.write_blob_direct("k", b"v").is_err());
        assert!(StaticEngineHost.delete_blob_direct("k").is_err());

        {
            let _outer = ActiveStaticHostGuard::enter(&HOST_A);
            assert_eq!(StaticEngineHost.now_ms(), 111);
            assert!(StaticEngineHost.locks_per_statement());
            {
                let _inner = ActiveStaticHostGuard::enter(&HOST_B);
                assert_eq!(StaticEngineHost.now_ms(), 222);
                assert!(!StaticEngineHost.locks_per_statement());
            }
            assert_eq!(StaticEngineHost.now_ms(), 111);
        }
        assert_eq!(StaticEngineHost.now_ms(), 0);

        let mut state = WasmEngineState::new();
        let req = RpcRequest {
            method: "tearleads.engine.v1.EngineSystemService/GetVersion".to_owned(),
            payload: Vec::new(),
        };
        let bytes =
            dispatch_engine_proto_with_static_host(&HOST_A, &mut state, &req.encode_to_vec());
        let resp = RpcResponse::decode(bytes.as_slice());
        assert!(matches!(
            resp.as_ref().ok().and_then(|r| r.result.as_ref()),
            Some(rpc_response::Result::Payload(_))
        ));
        assert_eq!(StaticEngineHost.now_ms(), 0);
    }
}
