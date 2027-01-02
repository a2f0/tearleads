//! Native-only `EngineTestControl` RPC handlers for deterministic test-harness
//! timing overrides (lane backoff and shared-organization key rotation timing).

use tearleads_proto::v1::{ErrorCode, ErrorResponse, RpcResponse, rpc_response};

use crate::session_state::WasmEngineState;
use crate::sync::sync_runtime::shared_org_rotation_retry::SharedKeyRotationTimingMs;

const TEST_SET_LANE_BACKOFF_METHOD: &str = "tearleads.engine.v1.EngineTestControl/SetLaneBackoff";
const TEST_SET_SHARED_KEY_ROTATION_TIMING_METHOD: &str =
    "tearleads.engine.v1.EngineTestControl/SetSharedKeyRotationTiming";

fn error_response(code: ErrorCode, message: String) -> RpcResponse {
    RpcResponse {
        result: Some(rpc_response::Result::Error(ErrorResponse {
            code: code.into(),
            message,
        })),
    }
}

pub(crate) fn apply_test_overrides(
    state: &WasmEngineState,
    runtime: &mut crate::sync::sync_runtime::WasmSyncRuntime,
) {
    if let Some((base_ms, max_ms)) = state.lane_backoff_ms {
        runtime
            .engine
            .scheduler_mut()
            .set_backoff_bounds(base_ms, max_ms);
    }
    if let Some(timing) = state.shared_key_rotation_timing {
        runtime.shared_org_rotation.set_timing(timing);
    }
}

pub(crate) fn dispatch_test_control(
    state: &mut WasmEngineState,
    method: &str,
    payload: &[u8],
) -> Option<RpcResponse> {
    match method {
        TEST_SET_LANE_BACKOFF_METHOD => Some(handle_set_lane_backoff(state, payload)),
        TEST_SET_SHARED_KEY_ROTATION_TIMING_METHOD => {
            Some(handle_set_shared_key_rotation_timing(state, payload))
        }
        _ => None,
    }
}

fn require_local_seeding(state: &WasmEngineState, method: &str) -> Result<(), RpcResponse> {
    if state.local_seeding_enabled() {
        return Ok(());
    }
    Err(error_response(
        ErrorCode::InvalidArgument,
        format!("[local_seeding_disabled] {method} requires allowLocalSeeding: true"),
    ))
}

fn decode_u64_le_array<const N: usize>(payload: &[u8]) -> Option<[u64; N]> {
    let (chunks, rem) = payload.as_chunks::<8>();
    if !rem.is_empty() || chunks.len() != N {
        return None;
    }
    let mut out = [0_u64; N];
    for (slot, &bytes) in out.iter_mut().zip(chunks) {
        *slot = u64::from_le_bytes(bytes);
    }
    Some(out)
}

fn handle_set_lane_backoff(state: &mut WasmEngineState, payload: &[u8]) -> RpcResponse {
    if let Err(err) = require_local_seeding(state, "SetLaneBackoff") {
        return err;
    }
    let Some([base_ms, max_ms]) = decode_u64_le_array::<2>(payload) else {
        return error_response(
            ErrorCode::InvalidArgument,
            "SetLaneBackoff payload must be 16 little-endian bytes (base_ms, max_ms)".to_owned(),
        );
    };
    if base_ms == 0 || max_ms < base_ms {
        return error_response(
            ErrorCode::InvalidArgument,
            "SetLaneBackoff requires base_ms >= 1 and max_ms >= base_ms".to_owned(),
        );
    }
    state.set_lane_backoff_ms(base_ms, max_ms);
    RpcResponse {
        result: Some(rpc_response::Result::Payload(Vec::new())),
    }
}

fn handle_set_shared_key_rotation_timing(
    state: &mut WasmEngineState,
    payload: &[u8],
) -> RpcResponse {
    if let Err(err) = require_local_seeding(state, "SetSharedKeyRotationTiming") {
        return err;
    }
    let Some(
        [
            after_connect_ms,
            min_interval_ms,
            max_retry_ms,
            max_quiet_wait_ms,
            repeat_ms_raw,
        ],
    ) = decode_u64_le_array::<5>(payload)
    else {
        return error_response(
            ErrorCode::InvalidArgument,
            "SetSharedKeyRotationTiming payload must be 40 little-endian bytes".to_owned(),
        );
    };
    if min_interval_ms == 0 || max_retry_ms < min_interval_ms {
        return error_response(
            ErrorCode::InvalidArgument,
            "SetSharedKeyRotationTiming requires min_interval_ms >= 1 and max_retry_ms >= min_interval_ms".to_owned(),
        );
    }
    let repeat = (repeat_ms_raw != u64::MAX).then_some(repeat_ms_raw);
    state.set_shared_key_rotation_timing(SharedKeyRotationTimingMs {
        after_connect: after_connect_ms,
        min_interval: min_interval_ms,
        max_retry: max_retry_ms,
        max_quiet_wait: max_quiet_wait_ms,
        repeat,
    });
    RpcResponse {
        result: Some(rpc_response::Result::Payload(Vec::new())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host_bridge::EngineHostCallbacks;
    use crate::proto_dispatch::dispatch_engine_proto_with_state;
    use tearleads_engine::sync::coordinator::SyncEngineConfig;
    use tearleads_proto::Message as _;
    use tearleads_proto::engine::v1::SyncInitRequest;
    use tearleads_proto::v1::RpcRequest;

    struct DummyHost;

    impl EngineHostCallbacks for DummyHost {
        fn now_ms(&self) -> u64 {
            1_000
        }
        fn fill_random(&self, dst: &mut [u8]) -> Result<(), tearleads_client::ports::PortError> {
            dst.fill(0);
            Ok(())
        }
        fn exec_sql_direct(
            &self,
            _query: &tearleads_client::ports::SqlQuery,
        ) -> Result<tearleads_client::ports::SqlQueryResult, tearleads_client::ports::PortError>
        {
            Err(tearleads_client::ports::PortError::Io(
                "dummy host has no sql".to_owned(),
            ))
        }
        fn read_blob_direct(
            &self,
            _storage_key: &str,
        ) -> Result<Option<Vec<u8>>, tearleads_engine::blobs::BlobError> {
            Ok(None)
        }
        fn write_blob_direct(
            &self,
            _storage_key: &str,
            _bytes: &[u8],
        ) -> Result<(), tearleads_engine::blobs::BlobError> {
            Ok(())
        }
        fn delete_blob_direct(
            &self,
            _storage_key: &str,
        ) -> Result<(), tearleads_engine::blobs::BlobError> {
            Ok(())
        }
    }

    fn call_control(
        state: &mut WasmEngineState,
        method: &str,
        payload: Vec<u8>,
    ) -> Result<RpcResponse, String> {
        let req = RpcRequest {
            method: method.to_owned(),
            payload,
        };
        let bytes = dispatch_engine_proto_with_state(&DummyHost, state, &req.encode_to_vec());
        RpcResponse::decode(bytes.as_slice()).map_err(|err| err.to_string())
    }

    fn encode_bounds(base_ms: u64, max_ms: u64) -> Vec<u8> {
        [base_ms.to_le_bytes(), max_ms.to_le_bytes()].concat()
    }

    fn encode_shared_timing(timing: SharedKeyRotationTimingMs) -> Vec<u8> {
        [
            timing.after_connect.to_le_bytes(),
            timing.min_interval.to_le_bytes(),
            timing.max_retry.to_le_bytes(),
            timing.max_quiet_wait.to_le_bytes(),
            timing.repeat.unwrap_or(u64::MAX).to_le_bytes(),
        ]
        .concat()
    }

    fn assert_control_ok(
        state: &mut WasmEngineState,
        method: &str,
        payload: Vec<u8>,
    ) -> Result<(), String> {
        assert!(matches!(
            call_control(state, method, payload)?.result,
            Some(rpc_response::Result::Payload(_))
        ));
        Ok(())
    }

    fn assert_control_err(
        state: &mut WasmEngineState,
        method: &str,
        payload: Vec<u8>,
    ) -> Result<(), String> {
        assert!(matches!(
            call_control(state, method, payload)?.result,
            Some(rpc_response::Result::Error(_))
        ));
        Ok(())
    }

    fn init_test_sync(state: &mut WasmEngineState) {
        let init_req = RpcRequest {
            method: "tearleads.engine.v1.EngineSyncService/SyncInit".to_owned(),
            payload: SyncInitRequest {
                api_origin: "https://api.tearleads.test".to_owned(),
                app_kind: Some("documents".to_owned()),
                user_id: "u1".to_owned(),
                device_id: "d1".to_owned(),
                transparency_trust_manifest_json: None,
                loro_lifetime: None,
            }
            .encode_to_vec(),
        };
        let _ = dispatch_engine_proto_with_state(&DummyHost, state, &init_req.encode_to_vec());
    }

    #[test]
    fn set_lane_backoff_requires_local_seeding_and_valid_bounds() -> Result<(), String> {
        let mut uninit = WasmEngineState::new();
        assert_control_err(
            &mut uninit,
            TEST_SET_LANE_BACKOFF_METHOD,
            encode_bounds(100, 1_000),
        )?;
        let mut latched_false = WasmEngineState::new();
        latched_false
            .latch_local_seeding_policy(false)
            .map_err(|(_, m)| m)?;
        assert_control_err(
            &mut latched_false,
            TEST_SET_LANE_BACKOFF_METHOD,
            encode_bounds(100, 1_000),
        )?;

        let mut state = WasmEngineState::new();
        state.latch_local_seeding_policy(true).map_err(|(_, m)| m)?;
        for bad in [vec![0; 8], encode_bounds(0, 500), encode_bounds(500, 100)] {
            assert_control_err(&mut state, TEST_SET_LANE_BACKOFF_METHOD, bad)?;
        }
        Ok(())
    }

    #[test]
    fn set_lane_backoff_applies_across_sync_init_and_refused_moves() -> Result<(), String> {
        let mut state = WasmEngineState::new();
        state.latch_local_seeding_policy(true).map_err(|(_, m)| m)?;
        assert_control_ok(
            &mut state,
            TEST_SET_LANE_BACKOFF_METHOD,
            encode_bounds(100, 1_000),
        )?;

        init_test_sync(&mut state);
        let rt = state.sync.as_mut().ok_or("sync initialized")?;
        assert_eq!(rt.engine.scheduler().backoff_bounds(), (100, 1_000));
        assert_eq!(rt.record_adoption_retry_backoff("ctr-1", 10_000), 10_100);
        assert_eq!(rt.record_adoption_retry_backoff("ctr-1", 10_100), 10_300);
        let move_intent = tearleads_client::repos::intents::LocalIntentRecord {
            id: "intent-1".to_owned(),
            lane: tearleads_client::repos::intents::LocalIntentLane::ContainerMove,
            subject_id: "ctr-move".to_owned(),
            intent_type: "container.move".to_owned(),
            local_id: None,
            source_container_id: None,
            target_container_id: "target-a".to_owned(),
            replace_linked_containers: false,
            remote_container_id: None,
            remote_metadata_document_id: None,
            remote_metadata_access_state_hash: None,
            sync_status: tearleads_client::repos::intents::LocalIntentSyncStatus::Pending,
            failure_code: None,
            last_error: None,
            last_attempted_at: None,
            hold: tearleads_client::repos::intents::LocalIntentHold::None,
            created_at: "2026-01-01T00:00:00Z".to_owned(),
            updated_at: "2026-01-01T00:00:00Z".to_owned(),
        };
        assert_eq!(
            rt.record_refused_move_retry(&move_intent, 20_000, None),
            20_100
        );
        assert_eq!(
            rt.record_refused_move_retry(&move_intent, 20_100, None),
            20_300
        );

        assert_control_ok(
            &mut state,
            TEST_SET_LANE_BACKOFF_METHOD,
            encode_bounds(50, 250),
        )?;
        let rt_after = state.sync.as_ref().ok_or("sync present")?;
        assert_eq!(rt_after.engine.scheduler().backoff_bounds(), (50, 250));
        let default_rt = crate::sync::sync_runtime::WasmSyncRuntime::new(SyncEngineConfig {
            api_origin: "https://api.tearleads.test".to_owned(),
            app_kind: "documents".to_owned(),
            user_id: "u1".to_owned(),
            device_id: "d1".to_owned(),
        });
        assert_eq!(
            default_rt.engine.scheduler().backoff_bounds(),
            (2_000, 60_000)
        );
        Ok(())
    }

    #[test]
    fn set_shared_key_rotation_timing_validates_and_propagates() -> Result<(), String> {
        let fast = SharedKeyRotationTimingMs {
            after_connect: 50,
            min_interval: 250,
            max_retry: 2_000,
            max_quiet_wait: 500,
            repeat: Some(600_000),
        };
        let mut denied = WasmEngineState::new();
        assert_control_err(
            &mut denied,
            TEST_SET_SHARED_KEY_ROTATION_TIMING_METHOD,
            encode_shared_timing(fast),
        )?;

        let mut state = WasmEngineState::new();
        state.latch_local_seeding_policy(true).map_err(|(_, m)| m)?;
        for bad in [
            vec![0; 16],
            encode_shared_timing(SharedKeyRotationTimingMs {
                min_interval: 0,
                ..fast
            }),
            encode_shared_timing(SharedKeyRotationTimingMs {
                min_interval: 500,
                max_retry: 100,
                ..fast
            }),
        ] {
            assert_control_err(&mut state, TEST_SET_SHARED_KEY_ROTATION_TIMING_METHOD, bad)?;
        }

        assert_control_ok(
            &mut state,
            TEST_SET_SHARED_KEY_ROTATION_TIMING_METHOD,
            encode_shared_timing(fast),
        )?;
        init_test_sync(&mut state);
        assert_eq!(
            state
                .sync
                .as_ref()
                .ok_or("sync initialized")?
                .shared_org_rotation
                .timing(),
            fast
        );

        let no_repeat = SharedKeyRotationTimingMs {
            repeat: None,
            ..fast
        };
        assert_control_ok(
            &mut state,
            TEST_SET_SHARED_KEY_ROTATION_TIMING_METHOD,
            encode_shared_timing(no_repeat),
        )?;
        assert_eq!(
            state
                .sync
                .as_ref()
                .ok_or("sync initialized")?
                .shared_org_rotation
                .timing(),
            no_repeat
        );
        Ok(())
    }
}
