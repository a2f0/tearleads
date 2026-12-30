#![allow(clippy::unwrap_used, clippy::expect_used)]

//! End-to-end Protobuf RPC tests verifying `SyncStatus` transparency witness
//! freshness transitions (`Disabled`, `Verified`, `Degraded`, `Expired`,
//! recovery, and logout reset) inside `WasmSyncRuntime` (`#3771`).

use tearleads_core::transparency::serialize_transparency_trust_manifest;
use tearleads_proto::engine::v1::{
    GetSyncStatusRequest, GetSyncStatusResponse, SyncInitRequest, SyncInitResponse,
    SyncLogoutRequest, SyncLogoutResponse, SyncSetSessionRequest, SyncSetSessionResponse,
    TransparencyFreshnessStatus,
};

use super::tests_proto_transparency::{
    API_ORIGIN, LOG_ID, ProtoLogFixture, build_verified_user_identity, bundle_envelope_json,
    deliver_json, start_import_user,
};
use crate::containers::tests_proto_containers::TestRes;
use crate::host_bridge::{EngineHostCallbacks, format_epoch_ms_iso};
use crate::tests_proto_dispatch::ProtoHarness;

fn init_runtime(h: &mut ProtoHarness, manifest_json: Option<String>) -> TestRes<SyncInitResponse> {
    h.call(
        "tearleads.engine.v1.EngineSyncService/SyncInit",
        &SyncInitRequest {
            api_origin: API_ORIGIN.to_owned(),
            app_kind: Some("notes".to_owned()),
            user_id: "u-self".to_owned(),
            device_id: "d-self".to_owned(),
            transparency_trust_manifest_json: manifest_json,
            loro_lifetime: None,
        },
    )
}

fn get_sync_status(h: &mut ProtoHarness) -> TestRes<GetSyncStatusResponse> {
    h.call(
        "tearleads.engine.v1.EngineSyncService/GetSyncStatus",
        &GetSyncStatusRequest {},
    )
}

#[test]
fn sync_status_reports_disabled_without_manifest() -> TestRes<()> {
    let mut h = ProtoHarness::open_migrated()?;
    let init = init_runtime(&mut h, None)?;
    let status = init.status.ok_or("missing status")?;
    assert_eq!(
        status.transparency_freshness_status,
        i32::from(TransparencyFreshnessStatus::Disabled)
    );
    assert_eq!(status.transparency_degraded_log_ids, Vec::<String>::new());
    assert_eq!(status.transparency_freshness_error, None);
    Ok(())
}

#[test]
fn sync_status_transitions_verified_degraded_expired_recovery_and_logout() -> TestRes<()> {
    let mut h = ProtoHarness::open_migrated()?;
    let mut log = ProtoLogFixture::new([0x31; 32], [0x32; 32]);
    let manifest_json = serialize_transparency_trust_manifest(&log.manifest()).unwrap();

    let init = init_runtime(&mut h, Some(manifest_json))?;
    let init_status = init.status.ok_or("missing status")?;
    assert_eq!(
        init_status.transparency_freshness_status,
        i32::from(TransparencyFreshnessStatus::Verified)
    );
    let now_ms = h.host.now_ms();
    let _: SyncSetSessionResponse = h.call(
        "tearleads.engine.v1.EngineSyncService/SyncSetSession",
        &SyncSetSessionRequest {
            user_id: "u-self".to_owned(),
            token: "tok-freshness".to_owned(),
            issued_at_ms: now_ms,
            login_ws_ticket: None,
        },
    )?;

    let now_unix = now_ms / 1_000;
    let now_iso = format_epoch_ms_iso(now_ms);

    // 1. Degraded witness lag (1 hour in (15m, 24h]): read succeeds, status Degraded.
    let (mut body1, leaf1, fp1) = build_verified_user_identity("u-peer-1", 0x41, &now_iso);
    let idx1 = log.append(&leaf1);
    let b1 = log.bundle(1, 0, &now_iso, now_unix - 3_600, idx1);
    body1["transparencyProof"] = bundle_envelope_json(&b1);
    let (req1, _) = start_import_user(&mut h, "u-peer-1", &fp1)?;
    let d1 = deliver_json(&mut h, req1, &body1)?;
    let s1 = d1.status.ok_or("missing status 1")?;
    assert_eq!(
        s1.transparency_freshness_status,
        i32::from(TransparencyFreshnessStatus::Degraded)
    );
    assert_eq!(s1.transparency_degraded_log_ids, vec![LOG_ID.to_owned()]);
    assert_eq!(s1.transparency_freshness_error, None);

    // 2. Expired witness lag (25 hours > 24h): fails closed, status Expired.
    let (mut body2, leaf2, fp2) = build_verified_user_identity("u-peer-2", 0x51, &now_iso);
    let idx2 = log.append(&leaf2);
    let b2 = log.bundle(2, 1, &now_iso, now_unix - 90_000, idx2);
    body2["transparencyProof"] = bundle_envelope_json(&b2);
    let (req2, _) = start_import_user(&mut h, "u-peer-2", &fp2)?;
    let d2 = deliver_json(&mut h, req2, &body2)?;
    let s2 = d2.status.ok_or("missing status 2")?;
    assert_eq!(
        s2.transparency_freshness_status,
        i32::from(TransparencyFreshnessStatus::Expired)
    );
    assert!(
        s2.transparency_freshness_error
            .as_deref()
            .is_some_and(|msg| msg.contains(LOG_ID))
    );

    // 3. Fresh witness lag (30s <= 15m) at the already-pinned treeSize=2: recovers to Verified.
    let b2_fresh = log.bundle(2, 2, &now_iso, now_unix - 30, idx2);
    body2["transparencyProof"] = bundle_envelope_json(&b2_fresh);
    let (req3, _) = start_import_user(&mut h, "u-peer-2", &fp2)?;
    let d3 = deliver_json(&mut h, req3, &body2)?;
    let s3 = d3.status.ok_or("missing status 3")?;
    assert_eq!(
        s3.transparency_freshness_status,
        i32::from(TransparencyFreshnessStatus::Verified)
    );
    assert_eq!(s3.transparency_degraded_log_ids, Vec::<String>::new());
    assert_eq!(s3.transparency_freshness_error, None);

    // 4. Logout clears degraded/expired state.
    let (mut body3, leaf3, fp3) = build_verified_user_identity("u-peer-3", 0x61, &now_iso);
    let idx3 = log.append(&leaf3);
    let b3 = log.bundle(3, 2, &now_iso, now_unix - 3_600, idx3);
    body3["transparencyProof"] = bundle_envelope_json(&b3);
    let (req4, _) = start_import_user(&mut h, "u-peer-3", &fp3)?;
    let _ = deliver_json(&mut h, req4, &body3)?;
    assert_eq!(
        get_sync_status(&mut h)?
            .status
            .ok_or("missing status")?
            .transparency_freshness_status,
        i32::from(TransparencyFreshnessStatus::Degraded)
    );
    let logout: SyncLogoutResponse = h.call(
        "tearleads.engine.v1.EngineSyncService/SyncLogout",
        &SyncLogoutRequest {
            revoke_session: Some(false),
        },
    )?;
    let s_out = logout.status.ok_or("missing logout status")?;
    assert_eq!(
        s_out.transparency_freshness_status,
        i32::from(TransparencyFreshnessStatus::Verified)
    );
    assert_eq!(s_out.transparency_degraded_log_ids, Vec::<String>::new());
    assert_eq!(s_out.transparency_freshness_error, None);
    Ok(())
}
