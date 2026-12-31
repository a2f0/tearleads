#![allow(clippy::unwrap_used, clippy::expect_used)]

//! Unit and end-to-end Protobuf RPC tests verifying `SyncStatus` transparency
//! witness freshness transitions (`Disabled`, `Verified`, `Degraded`,
//! `Expired`, recovery, and logout reset) inside `WasmSyncRuntime` (`#3771`).

use std::collections::BTreeMap;

use tearleads_client::repos::transparency_pins::TransparencyLogPin;
use tearleads_core::transparency::{
    TransparencyFreshnessStatus, UnwitnessedCheckpointQueue, WitnessCosignature,
    WitnessCosignatureAlgorithm, serialize_transparency_trust_manifest,
};
use tearleads_engine::sync::SyncError;
use tearleads_engine::transparency::VerifiedTransparencyEnforcement;
use tearleads_proto::engine::v1::{
    GetSyncStatusRequest, GetSyncStatusResponse, SyncInitRequest, SyncInitResponse,
    SyncLogoutRequest, SyncLogoutResponse, SyncSetSessionRequest, SyncSetSessionResponse,
    TransparencyFreshnessStatus as ProtoTransparencyFreshnessStatus,
};

use super::freshness_state::{
    RuntimeTransparencyFreshness, TransparencyFreshnessTracker,
    kth_freshest_timestamp_for_test as kth_freshest_timestamp,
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

fn verified_with(entries: &[(&str, bool)]) -> VerifiedTransparencyEnforcement {
    let mut freshness = BTreeMap::new();
    let mut degraded_log_ids = Vec::new();
    for &(log_id, degraded) in entries {
        let status = if degraded {
            TransparencyFreshnessStatus::Degraded {
                effective_lag_seconds: 1_800,
                quorum_age_seconds: 1_800,
                unwitnessed_age_seconds: None,
            }
        } else {
            TransparencyFreshnessStatus::Fresh {
                effective_lag_seconds: 30,
                quorum_age_seconds: 30,
                unwitnessed_age_seconds: None,
            }
        };
        let _ = freshness.insert(log_id.to_owned(), status);
        if degraded {
            degraded_log_ids.push(log_id.to_owned());
        }
    }
    VerifiedTransparencyEnforcement {
        pins: BTreeMap::new(),
        freshness,
        degraded_log_ids,
        verified_leaves: Vec::new(),
    }
}

fn pin_from_fixture(
    log: &mut ProtoLogFixture,
    witness_ts: u64,
    updated_at: &str,
    log_id_override: Option<&str>,
    drop_witnesses: bool,
) -> TransparencyLogPin {
    let (_, leaf, _) = build_verified_user_identity("u-pin", 0x77, updated_at);
    let idx = log.append(&leaf);
    let bundle = log.bundle(idx + 1, 0, updated_at, witness_ts, idx);
    let mut seen = bundle.current_checkpoint;
    let mut wit = bundle.witnessed_checkpoint;
    if let Some(override_id) = log_id_override {
        seen.unsigned.log_id = override_id.to_owned();
        wit.unsigned.log_id = override_id.to_owned();
    }
    if drop_witnesses {
        wit.witness_cosignatures.clear();
    }
    TransparencyLogPin {
        log_id: log_id_override.unwrap_or(LOG_ID).to_owned(),
        latest_seen_checkpoint: seen,
        latest_witnessed_checkpoint: Some(wit),
        unwitnessed_checkpoints: UnwitnessedCheckpointQueue::default(),
        updated_at: updated_at.to_owned(),
    }
}

#[test]
fn kth_freshest_timestamp_handles_unsorted_duplicates_and_bounds() {
    let mk = |ts| WitnessCosignature {
        witness_id: "w".to_owned(),
        algorithm: WitnessCosignatureAlgorithm::Ed25519CosignatureV1,
        timestamp_unix_seconds: ts,
        signature: String::new(),
    };
    let cosigs = vec![mk(100), mk(300), mk(200), mk(200)];
    assert_eq!(kth_freshest_timestamp(&cosigs, 0), None);
    assert_eq!(kth_freshest_timestamp(&cosigs, 1), Some(300));
    assert_eq!(kth_freshest_timestamp(&cosigs, 2), Some(200));
    assert_eq!(kth_freshest_timestamp(&cosigs, 3), Some(200));
    assert_eq!(kth_freshest_timestamp(&cosigs, 4), Some(100));
    assert_eq!(kth_freshest_timestamp(&cosigs, 5), None);
}

#[test]
fn tracks_per_log_degraded_and_expired_transitions_independently() {
    let mut tracker = TransparencyFreshnessTracker::default();
    assert_eq!(
        tracker.status(false),
        RuntimeTransparencyFreshness::Disabled
    );
    assert_eq!(tracker.status(true), RuntimeTransparencyFreshness::Verified);

    tracker.record_verified(&verified_with(&[("log/global", true)]));
    assert_eq!(tracker.status(true), RuntimeTransparencyFreshness::Degraded);
    assert_eq!(tracker.degraded_log_ids(), vec!["log/global"]);

    // Fresh org shard must NOT clear a degraded global log.
    tracker.record_verified(&verified_with(&[("log/shard-a", false)]));
    assert_eq!(tracker.status(true), RuntimeTransparencyFreshness::Degraded);
    assert_eq!(tracker.degraded_log_ids(), vec!["log/global"]);

    // Expiration on global log escalates to Expired, strips redundant display prefix,
    // and removes the log from degraded_log_ids.
    let exp_msg =
        SyncError::TransparencyWitnessFreshnessExpired("log/global (90000s > 24h)".to_owned())
            .to_string();
    tracker.record_expired(&exp_msg);
    assert_eq!(tracker.status(true), RuntimeTransparencyFreshness::Expired);
    assert_eq!(tracker.degraded_log_ids(), Vec::<String>::new());
    assert_eq!(tracker.freshness_error(), Some("log/global (90000s > 24h)"));

    // Fresh shard-a still does NOT clear expired global log (exact logId attribution!).
    tracker.record_verified(&verified_with(&[("log/shard-a", false)]));
    assert_eq!(tracker.status(true), RuntimeTransparencyFreshness::Expired);
    assert_eq!(tracker.freshness_error(), Some("log/global (90000s > 24h)"));

    // Fresh global log clears both expired and degraded states.
    tracker.record_verified(&verified_with(&[("log/global", false)]));
    assert_eq!(tracker.status(true), RuntimeTransparencyFreshness::Verified);
    assert_eq!(tracker.degraded_log_ids(), Vec::<String>::new());
    assert_eq!(tracker.freshness_error(), None);

    // Logout clears everything.
    tracker.record_expired(&exp_msg);
    tracker.clear();
    assert_eq!(tracker.status(true), RuntimeTransparencyFreshness::Verified);
}

#[test]
fn record_pin_delta_handles_edges_sync_error_display_and_stale_replay_overrides() {
    let mut log = ProtoLogFixture::new([0x33; 32], [0x34; 32]);
    let manifest = log.manifest();
    let now_unix = 1_760_000_000u64;
    let t0 = format_epoch_ms_iso(now_unix * 1_000);
    let t1 = format_epoch_ms_iso((now_unix + 5) * 1_000);

    let mut tracker = TransparencyFreshnessTracker::default();

    // 1. Unchanged degraded pin is ignored (does not falsely trigger on unrelated HTTP ops).
    let degraded_pin = pin_from_fixture(&mut log, now_unix - 3_600, &t0, None, false);
    tracker.record_pin_delta(
        &manifest,
        std::slice::from_ref(&degraded_pin),
        std::slice::from_ref(&degraded_pin),
        now_unix,
    );
    assert_eq!(tracker.status(true), RuntimeTransparencyFreshness::Verified);

    // 2. Untrusted log and missing quorum pins are ignored cleanly.
    let untrusted = pin_from_fixture(
        &mut log,
        now_unix - 3_600,
        &t0,
        Some("log/untrusted"),
        false,
    );
    let no_quorum = pin_from_fixture(&mut log, now_unix - 3_600, &t0, None, true);
    tracker.record_pin_delta(&manifest, &[], &[untrusted, no_quorum], now_unix);
    assert_eq!(tracker.status(true), RuntimeTransparencyFreshness::Verified);

    // 3. Workflow error carrying real SyncError::to_string() (recorded by
    //    `deliver_remote_workflow` -> `note_expired_workflow_result`) overrides
    //    a pin whose retained fresher cosignatures only bumped `updated_at`,
    //    AND attributes `LOG_ID` so a fresh sibling shard cannot clear it.
    let fresh_before = pin_from_fixture(&mut log, now_unix - 30, &t0, None, false);
    let mut fresh_bumped = fresh_before.clone();
    fresh_bumped.updated_at = t1;
    let expected_stripped = format!("{LOG_ID} (90000s > 24h)");
    let sync_err_text =
        SyncError::TransparencyWitnessFreshnessExpired(expected_stripped.clone()).to_string();
    let wf_err = serde_json::json!({
        "ok": false,
        "errorCode": "transparency_witness_freshness_expired",
        "error": sync_err_text,
    });
    let apply_bumped = |t: &mut TransparencyFreshnessTracker| {
        t.record_pin_delta(
            &manifest,
            std::slice::from_ref(&fresh_before),
            std::slice::from_ref(&fresh_bumped),
            now_unix,
        );
    };
    tracker.note_expired_workflow_result(&wf_err);
    apply_bumped(&mut tracker);
    assert_eq!(tracker.status(true), RuntimeTransparencyFreshness::Expired);
    assert_eq!(tracker.degraded_log_ids(), Vec::<String>::new());
    assert_eq!(tracker.freshness_error(), Some(expected_stripped.as_str()));

    // Fresh unrelated shard must NOT clear the attributed LOG_ID expiration.
    tracker.record_verified(&verified_with(&[("log/other-shard", false)]));
    assert_eq!(tracker.status(true), RuntimeTransparencyFreshness::Expired);

    // 4. Replayed taped `FreshnessExpired` slot from an earlier step does NOT
    //    block recovery on a subsequent step, while a newly-expired slot does.
    let snap_expired = tearleads_client::ports::TransparencyTapeSnapshot {
        key: "/auth/user-identity/u-1".to_owned(),
        captured_pins: Vec::new(),
        state: tearleads_client::ports::TransparencyTapeStepState::FreshnessExpired(
            expected_stripped.clone(),
        ),
    };
    tracker.clear();
    let prior_empty = TransparencyFreshnessTracker::capture_taped_expired_slots(&[]);
    tracker.note_new_taped_expirations(&prior_empty, std::slice::from_ref(&snap_expired));
    apply_bumped(&mut tracker);
    assert_eq!(tracker.status(true), RuntimeTransparencyFreshness::Expired);
    let prior_seen = TransparencyFreshnessTracker::capture_taped_expired_slots(
        std::slice::from_ref(&snap_expired),
    );
    tracker.note_new_taped_expirations(&prior_seen, std::slice::from_ref(&snap_expired));
    apply_bumped(&mut tracker);
    assert_eq!(tracker.status(true), RuntimeTransparencyFreshness::Verified);
}

#[test]
fn record_pin_delta_preserves_sibling_shard_updates_when_another_log_expires() {
    use tearleads_core::transparency::TransparencyTrustManifest;

    let mut global_log = ProtoLogFixture::new([0x21; 32], [0x22; 32]);
    let shard_id = "transparency.tearleads.com/v1/local/shards/org-s1";
    let mut shard_log = ProtoLogFixture::new([0x23; 32], [0x24; 32]);
    let mut manifest: TransparencyTrustManifest = global_log.manifest();
    let mut shard_trusted = shard_log.manifest().global_log;
    shard_trusted.log_id = shard_id.to_owned();
    let _ = manifest
        .org_shards
        .insert("org-s1".to_owned(), shard_trusted);

    let now_unix = 1_760_000_000u64;
    let t0 = format_epoch_ms_iso(now_unix * 1_000);
    let global_fresh_before = pin_from_fixture(&mut global_log, now_unix - 30, &t0, None, false);
    let mut global_bumped = global_fresh_before.clone();
    global_bumped.updated_at = format_epoch_ms_iso((now_unix + 5) * 1_000);

    // Case A: global log expires in this op while org shard becomes degraded in the same response.
    let shard_degraded =
        pin_from_fixture(&mut shard_log, now_unix - 3_600, &t0, Some(shard_id), false);
    let wf_global_expired = serde_json::json!({
        "ok": false,
        "errorCode": "transparency_witness_freshness_expired",
        "error": format!("transparency witness freshness expired: {LOG_ID} (90000s > 24h)"),
    });
    let mut tracker = TransparencyFreshnessTracker::default();
    tracker.note_expired_workflow_result(&wf_global_expired);
    tracker.record_pin_delta(
        &manifest,
        std::slice::from_ref(&global_fresh_before),
        &[global_bumped.clone(), shard_degraded],
        now_unix,
    );
    assert_eq!(tracker.status(true), RuntimeTransparencyFreshness::Expired);
    assert_eq!(tracker.degraded_log_ids(), vec![shard_id]);
    // Once global recovers, status must reflect the degraded shard (not falsely Verified).
    tracker.record_verified(&verified_with(&[(LOG_ID, false)]));
    assert_eq!(tracker.status(true), RuntimeTransparencyFreshness::Degraded);
    assert_eq!(tracker.degraded_log_ids(), vec![shard_id]);

    // Case B: previously expired org shard recovers in the same op where global log expires.
    let shard_fresh = pin_from_fixture(&mut shard_log, now_unix - 30, &t0, Some(shard_id), false);
    tracker.clear();
    tracker.record_expired(&format!("{shard_id} (90000s > 24h)"));
    tracker.note_expired_workflow_result(&wf_global_expired);
    tracker.record_pin_delta(
        &manifest,
        std::slice::from_ref(&global_fresh_before),
        &[global_bumped, shard_fresh],
        now_unix,
    );
    assert_eq!(tracker.status(true), RuntimeTransparencyFreshness::Expired);
    // Once global recovers, shard must already be cleared -> Verified (not stuck Expired).
    tracker.record_verified(&verified_with(&[(LOG_ID, false)]));
    assert_eq!(tracker.status(true), RuntimeTransparencyFreshness::Verified);
    assert_eq!(tracker.freshness_error(), None);
}

#[test]
fn sync_status_reports_disabled_without_manifest() -> TestRes<()> {
    let mut h = ProtoHarness::open_migrated()?;
    let init = init_runtime(&mut h, None)?;
    let status = init.status.ok_or("missing status")?;
    assert_eq!(
        status.transparency_freshness_status,
        i32::from(ProtoTransparencyFreshnessStatus::Disabled)
    );
    assert_eq!(status.transparency_degraded_log_ids, Vec::<String>::new());
    assert_eq!(status.transparency_freshness_error, None);
    Ok(())
}

fn set_test_session(h: &mut ProtoHarness, token: &str) -> TestRes<u64> {
    let now_ms = h.host.now_ms();
    let _: SyncSetSessionResponse = h.call(
        "tearleads.engine.v1.EngineSyncService/SyncSetSession",
        &SyncSetSessionRequest {
            user_id: "u-self".to_owned(),
            token: token.to_owned(),
            issued_at_ms: now_ms,
            login_ws_ticket: None,
        },
    )?;
    Ok(now_ms)
}

fn deliver_peer_identity(
    h: &mut ProtoHarness,
    log: &mut ProtoLogFixture,
    peer: &str,
    seed: u8,
    prev_size: usize,
    witness_ts: u64,
    now_iso: &str,
) -> TestRes<(
    tearleads_proto::engine::v1::SyncStatus,
    serde_json::Value,
    String,
    usize,
)> {
    let (mut body, leaf, fp) = build_verified_user_identity(peer, seed, now_iso);
    let idx = log.append(&leaf);
    let bundle = log.bundle(idx + 1, prev_size, now_iso, witness_ts, idx);
    body["transparencyProof"] = bundle_envelope_json(&bundle);
    let (req, _) = start_import_user(h, peer, &fp)?;
    let res = deliver_json(h, req, &body)?;
    Ok((res.status.ok_or("missing status")?, body, fp, idx))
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
        i32::from(ProtoTransparencyFreshnessStatus::Verified)
    );
    let now_ms = set_test_session(&mut h, "tok-freshness")?;
    let now_unix = now_ms / 1_000;
    let now_iso = format_epoch_ms_iso(now_ms);

    // 1. Degraded witness lag (1 hour in (15m, 24h]): read succeeds, status Degraded.
    let (s1, _, _, _) = deliver_peer_identity(
        &mut h,
        &mut log,
        "u-peer-1",
        0x41,
        0,
        now_unix - 3_600,
        &now_iso,
    )?;
    assert_eq!(
        s1.transparency_freshness_status,
        i32::from(ProtoTransparencyFreshnessStatus::Degraded)
    );
    assert_eq!(s1.transparency_degraded_log_ids, vec![LOG_ID.to_owned()]);
    assert_eq!(s1.transparency_freshness_error, None);

    // 2. Expired witness lag (25 hours > 24h): fails closed, status Expired, degraded list empty.
    let (s2, mut body2, fp2, idx2) = deliver_peer_identity(
        &mut h,
        &mut log,
        "u-peer-2",
        0x51,
        1,
        now_unix - 90_000,
        &now_iso,
    )?;
    assert_eq!(
        s2.transparency_freshness_status,
        i32::from(ProtoTransparencyFreshnessStatus::Expired)
    );
    assert_eq!(s2.transparency_degraded_log_ids, Vec::<String>::new());
    assert!(
        s2.transparency_freshness_error
            .as_deref()
            .is_some_and(|msg| msg.contains(LOG_ID))
    );

    // 3. Fresh witness lag (30s <= 15m) at the already-pinned treeSize=2: recovers to Verified.
    let b2_fresh = log.bundle(2, 2, &now_iso, now_unix - 30, idx2);
    body2["transparencyProof"] = bundle_envelope_json(&b2_fresh);
    let (req3, _) = start_import_user(&mut h, "u-peer-2", &fp2)?;
    let s3 = deliver_json(&mut h, req3, &body2)?
        .status
        .ok_or("missing status 3")?;
    assert_eq!(
        s3.transparency_freshness_status,
        i32::from(ProtoTransparencyFreshnessStatus::Verified)
    );
    assert_eq!(s3.transparency_degraded_log_ids, Vec::<String>::new());
    assert_eq!(s3.transparency_freshness_error, None);

    // 4. Logout clears degraded/expired state.
    let _ = deliver_peer_identity(
        &mut h,
        &mut log,
        "u-peer-3",
        0x61,
        2,
        now_unix - 3_600,
        &now_iso,
    )?;
    assert_eq!(
        get_sync_status(&mut h)?
            .status
            .ok_or("missing status")?
            .transparency_freshness_status,
        i32::from(ProtoTransparencyFreshnessStatus::Degraded)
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
        i32::from(ProtoTransparencyFreshnessStatus::Verified)
    );
    assert_eq!(s_out.transparency_degraded_log_ids, Vec::<String>::new());
    assert_eq!(s_out.transparency_freshness_error, None);
    Ok(())
}

fn trigger_doc_projection_http_id(h: &mut ProtoHarness) -> TestRes<u64> {
    use tearleads_proto::engine::v1::{
        SyncRequestDocumentSyncRequest, SyncRequestDocumentSyncResponse, SyncStepRequest,
        SyncStepResponse, host_effect,
    };

    let _: SyncRequestDocumentSyncResponse = h.call(
        "tearleads.engine.v1.EngineSyncService/SyncRequestDocumentSync",
        &SyncRequestDocumentSyncRequest {
            local_id: "local-exp".to_owned(),
            document_id: "doc-exp".to_owned(),
            if_needed: false,
        },
    )?;
    let step: SyncStepResponse = h.call(
        "tearleads.engine.v1.EngineSyncService/SyncStep",
        &SyncStepRequest {},
    )?;
    step.status
        .ok_or("missing step status")?
        .effects
        .iter()
        .find_map(|e| match &e.effect {
            Some(host_effect::Effect::SendHttp(s))
                if s.url.contains("/documents/writer-projections/query") =>
            {
                Some(s.request_id)
            }
            _ => None,
        })
        .ok_or_else(|| "expected /documents/writer-projections/query SendHttp".into())
}

#[test]
fn lane_runtime_gate_expiry_does_not_leak_into_later_fresh_response() -> TestRes<()> {
    use tearleads_core::transparency::{
        AccessManifestHeadLeaf, TransparencyLeaf, TransparencyManifestObjectKind,
    };

    use crate::documents::tests_child_projection_fixtures::build_container_fixture_impl;
    use crate::host_bridge::HostRng;
    use crate::remote::tests_mutations::ROOT_ID;
    use crate::sync::tests_live_sync::{ORG_ID, setup_authed_engine};

    let (host, mut state, actor) = setup_authed_engine(true);
    let now_ms = host.now_ms();
    let (now_unix, now_iso) = (now_ms / 1_000, format_epoch_ms_iso(now_ms));
    let mut fx = ProtoLogFixture::new([0x85; 32], [0x86; 32]);
    state
        .sync
        .as_mut()
        .unwrap()
        .set_transparency_manifest(Some(fx.manifest()));
    let mut h = ProtoHarness { host, state };

    // 1. Trigger a DocumentSync lane HTTP op (/documents/writer-projections/query)
    //    and deliver a 200 response whose transparencyProof has >24h witness lag.
    //    `enforce_inbound_transparency` refuses it via `fail_live_lane` and returns
    //    `InboundTransparencyOutcome::Failed` before `record_pin_delta` runs.
    let root_ctr = build_container_fixture_impl(
        &mut HostRng::new(&h.host),
        ORG_ID,
        ROOT_ID,
        None,
        None,
        &actor,
        None,
    );
    let l_root = TransparencyLeaf::AccessManifestHead(AccessManifestHeadLeaf {
        object_kind: TransparencyManifestObjectKind::Container,
        object_id: ROOT_ID.to_owned(),
        organization_id: ORG_ID.to_owned(),
        epoch: 1,
        prev_hash: None,
        manifest_hash: root_ctr.manifest_hash.clone(),
    });
    let idx_root = fx.append(&l_root);
    let proj_req_id = trigger_doc_projection_http_id(&mut h)?;

    let mut proj_resp = serde_json::json!({
        "bundles": { root_ctr.manifest_hash: root_ctr.bundle },
        "omittedBundles": [],
        "policyEvidenceByOrganization": {},
        "results": [{
            "documentId": "doc-exp",
            "failure": { "status": 404, "code": "document_not_found", "error": "not found" }
        }],
    });
    proj_resp["transparencyProof"] =
        bundle_envelope_json(&fx.bundle(1, 0, &now_iso, now_unix - 90_000, idx_root));
    let expired_status = deliver_json(&mut h, proj_req_id, &proj_resp)?
        .status
        .ok_or("missing expired lane status")?;
    assert_eq!(
        expired_status.transparency_freshness_status,
        i32::from(ProtoTransparencyFreshnessStatus::Expired)
    );
    assert!(
        expired_status
            .transparency_freshness_error
            .as_deref()
            .is_some_and(|msg| msg.contains(LOG_ID))
    );

    // 2. Deliver a fresh response for the same log (treeSize=2, 30s witness lag).
    //    Status must recover cleanly to Verified with zero leaked expiry error.
    let (mut peer_body, peer_leaf, peer_fp) =
        build_verified_user_identity("u-fresh-after-lane", 0x91, &now_iso);
    let idx_peer = fx.append(&peer_leaf);
    peer_body["transparencyProof"] =
        bundle_envelope_json(&fx.bundle(2, 1, &now_iso, now_unix - 30, idx_peer));
    let (req_fresh, _) = start_import_user(&mut h, "u-fresh-after-lane", &peer_fp)?;
    let recovered = deliver_json(&mut h, req_fresh, &peer_body)?
        .status
        .ok_or("missing recovered status")?;
    assert_eq!(
        recovered.transparency_freshness_status,
        i32::from(ProtoTransparencyFreshnessStatus::Verified)
    );
    assert_eq!(
        recovered.transparency_degraded_log_ids,
        Vec::<String>::new()
    );
    assert_eq!(recovered.transparency_freshness_error, None);
    Ok(())
}

#[test]
fn sync_init_handover_preserves_freshness_for_same_origin_user_and_resets_on_change() -> TestRes<()>
{
    let mut h = ProtoHarness::open_migrated()?;
    let mut log = ProtoLogFixture::new([0x35; 32], [0x36; 32]);
    let manifest_json = serialize_transparency_trust_manifest(&log.manifest()).unwrap();
    let _ = init_runtime(&mut h, Some(manifest_json.clone()))?;
    let now_ms = set_test_session(&mut h, "tok-handover")?;
    let now_unix = now_ms / 1_000;
    let now_iso = format_epoch_ms_iso(now_ms);
    let (degraded, _, _, _) = deliver_peer_identity(
        &mut h,
        &mut log,
        "u-peer-h",
        0x45,
        0,
        now_unix - 3_600,
        &now_iso,
    )?;
    assert_eq!(
        degraded.transparency_freshness_status,
        i32::from(ProtoTransparencyFreshnessStatus::Degraded)
    );

    // 1. Same origin + same user + omitted manifest preserves Degraded state.
    let s_same_none = init_runtime(&mut h, None)?.status.ok_or("missing status")?;
    assert_eq!(
        s_same_none.transparency_freshness_status,
        i32::from(ProtoTransparencyFreshnessStatus::Degraded)
    );
    assert_eq!(s_same_none.transparency_degraded_log_ids, vec![LOG_ID]);

    // 2. Same origin + same user + identical manifest preserves Degraded state.
    let s_same_manifest = init_runtime(&mut h, Some(manifest_json.clone()))?
        .status
        .ok_or("missing status")?;
    assert_eq!(
        s_same_manifest.transparency_freshness_status,
        i32::from(ProtoTransparencyFreshnessStatus::Degraded)
    );

    // 3. Same origin + same user + DIFFERENT manifest clears stale freshness.
    let other_log = ProtoLogFixture::new([0x71; 32], [0x72; 32]);
    let other_manifest_json = serialize_transparency_trust_manifest(&other_log.manifest()).unwrap();
    let s_new_manifest = init_runtime(&mut h, Some(other_manifest_json))?
        .status
        .ok_or("missing status")?;
    assert_eq!(
        s_new_manifest.transparency_freshness_status,
        i32::from(ProtoTransparencyFreshnessStatus::Verified)
    );

    // Re-enter Degraded under original manifest, then verify different user clears it.
    let _ = init_runtime(&mut h, Some(manifest_json.clone()))?;
    h.state
        .sync
        .as_mut()
        .unwrap()
        .transparency_freshness
        .record_verified(&verified_with(&[(LOG_ID, true)]));
    let s_other_user: SyncInitResponse = h.call(
        "tearleads.engine.v1.EngineSyncService/SyncInit",
        &SyncInitRequest {
            api_origin: API_ORIGIN.to_owned(),
            app_kind: Some("notes".to_owned()),
            user_id: "u-other".to_owned(),
            device_id: "d-other".to_owned(),
            transparency_trust_manifest_json: Some(manifest_json.clone()),
            loro_lifetime: None,
        },
    )?;
    assert_eq!(
        s_other_user
            .status
            .ok_or("missing status")?
            .transparency_freshness_status,
        i32::from(ProtoTransparencyFreshnessStatus::Verified)
    );

    // 4. Same user + same manifest + DIFFERENT api_origin must NOT carry Degraded state.
    let _ = init_runtime(&mut h, Some(manifest_json.clone()))?;
    h.state
        .sync
        .as_mut()
        .unwrap()
        .transparency_freshness
        .record_verified(&verified_with(&[(LOG_ID, true)]));
    let s_other_origin: SyncInitResponse = h.call(
        "tearleads.engine.v1.EngineSyncService/SyncInit",
        &SyncInitRequest {
            api_origin: "https://other-api.example".to_owned(),
            app_kind: Some("notes".to_owned()),
            user_id: "u-self".to_owned(),
            device_id: "d-self".to_owned(),
            transparency_trust_manifest_json: Some(manifest_json),
            loro_lifetime: None,
        },
    )?;
    assert_eq!(
        s_other_origin
            .status
            .ok_or("missing status")?
            .transparency_freshness_status,
        i32::from(ProtoTransparencyFreshnessStatus::Verified)
    );
    Ok(())
}

#[test]
fn background_enrollment_workflow_expiry_updates_sync_status_via_deliver_workflow() -> TestRes<()> {
    use tearleads_engine::auth::device_enrollment::RootKeyMaterial;
    use zeroize::Zeroizing;

    use crate::auth::commands_remote_auth_enroll::{OpenEnrollment, SignInEnrollment};
    use crate::auth::enrollment_retry::EnrollmentRetryEvent;

    let mut h = ProtoHarness::open_migrated()?;
    let mut log = ProtoLogFixture::new([0x37; 32], [0x38; 32]);
    let manifest_json = serialize_transparency_trust_manifest(&log.manifest()).unwrap();
    let _ = init_runtime(&mut h, Some(manifest_json))?;
    let now_ms = set_test_session(&mut h, "tok-bg-wf")?;
    let now_unix = now_ms / 1_000;
    let now_iso = format_epoch_ms_iso(now_ms);

    // Seed a fresh pin at treeSize=1 first, then replay an expired (>24h) bundle at the
    // SAME treeSize=1 so SQLite retains the fresher cosignature. Only `deliver_remote_workflow`'s
    // `note_expired_workflow_result` hook can transition status from Verified -> Expired when
    // the background `enrollment_retry` branch returns `None`.
    let (s_fresh, mut body_bg1, fp_bg1, idx_bg1) =
        deliver_peer_identity(&mut h, &mut log, "u-bg-1", 0x47, 0, now_unix - 30, &now_iso)?;
    assert_eq!(
        s_fresh.transparency_freshness_status,
        i32::from(ProtoTransparencyFreshnessStatus::Verified)
    );

    // Start a real remote workflow and route its completion through the background
    // `enrollment_retry` branch of `deliver_workflow` (which discards the result and
    // returns `None` to `sync_runtime_http`).
    body_bg1["transparencyProof"] =
        bundle_envelope_json(&log.bundle(1, 1, &now_iso, now_unix - 90_000, idx_bg1));
    let (req_id, _) = start_import_user(&mut h, "u-bg-1", &fp_bg1)?;
    {
        let rt = h.state.sync.as_mut().unwrap();
        let wf_id = *rt
            .driver
            .active_foreground_workflow_ids()
            .first()
            .ok_or("expected active workflow id")?;
        let empty_keys = RootKeyMaterial {
            recovery_public_key: vec![0xaa],
            recovery_secret_key: Zeroizing::new(vec![0xbb]),
            signing_public_key: vec![0xcc],
            signing_secret_key: Zeroizing::new(vec![0xdd]),
        };
        rt.enrollment_retry
            .apply(EnrollmentRetryEvent::SignedIn(SignInEnrollment::Open {
                enrollment: Box::new(OpenEnrollment {
                    user_id: "u-self".to_owned(),
                    root_keys: empty_keys,
                    descriptor: None,
                }),
                now_ms,
            }));
        rt.enrollment_retry
            .apply(EnrollmentRetryEvent::Started { workflow_id: wf_id });
    }
    let delivered = deliver_json(&mut h, req_id, &body_bg1)?;
    let status = delivered.status.ok_or("missing bg status")?;
    assert!(
        status.last_workflow_result.is_none(),
        "background enrollment_retry branch must return None to caller"
    );
    assert_eq!(
        status.transparency_freshness_status,
        i32::from(ProtoTransparencyFreshnessStatus::Expired)
    );
    assert!(
        status
            .transparency_freshness_error
            .as_deref()
            .is_some_and(|msg| msg.contains(LOG_ID))
    );
    Ok(())
}
