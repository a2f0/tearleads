//! Adversarial-API security invariant tests and Bolero randomized multi-device
//! schedule fuzzing asserting TLA+ safety properties on production Rust crates.

use std::collections::BTreeSet;

use serde_json::json;
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort, WebSocketFrame};
use tearleads_client::repos::attachments::{
    StagedMultipartUpload, list_attachment_blob_projections, list_pending_attachments,
    upsert_pending_attachment,
};
use tearleads_client::repos::containers::{get_container, get_container_tombstone};
use tearleads_core::canonical::{KeyingHashDomain, keying_domain_hash, parse_canonical_json};
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use tearleads_engine::sync::hex_lower;

use crate::server_types::SimServerContainer;
use crate::{SIM_CONTAINER_ID, SIM_DOC_ID, SIM_ORG_ID, SimAction, SimCluster, SimError};

#[test]
fn rejects_forged_write_header_and_tampered_blob_download() -> Result<(), SimError> {
    let mut cluster = SimCluster::new(0xAD01_0001, 2)?;
    cluster.bootstrap_all()?;

    cluster.apply_action(SimAction::EditDocument {
        dev_idx: 0,
        doc_id: SIM_DOC_ID.to_owned(),
        token: "genuine-edit-from-dev0".to_owned(),
    })?;
    cluster.apply_action(SimAction::StepDevice { dev_idx: 0 })?;

    if let Ok(mut srv) = cluster.server.lock() {
        srv.faults.forge_pulled_write_headers = 1;
    }
    cluster.apply_action(SimAction::RequestDocSync {
        dev_idx: 1,
        doc_id: SIM_DOC_ID.to_owned(),
    })?;
    let dev1_text_after_forgery = {
        let dev1 = cluster
            .devices
            .get_mut(1)
            .ok_or_else(|| SimError::Internal("missing dev1".to_owned()))?;
        let rep = dev1.step()?;
        assert_eq!(
            rep.lane_succeeded,
            Some(false),
            "device 1 MUST refuse pulled update with forged ML-DSA-87 WriteHeader"
        );
        dev1.read_reconstructed_text(SIM_DOC_ID)?
    };
    assert!(
        dev1_text_after_forgery.is_empty(),
        "forged update must NOT be applied to device 1 SQLite/Loro state"
    );

    let payload = b"integrity-protected-attachment-bytes";
    let sha = cluster
        .devices
        .first_mut()
        .ok_or_else(|| SimError::Internal("missing dev0".to_owned()))?
        .queue_attachment(SIM_DOC_ID, "slot-sec", "local/slot-sec.bin", payload)?;
    cluster.apply_action(SimAction::StepDevice { dev_idx: 0 })?;

    if let Ok(mut srv) = cluster.server.lock() {
        srv.faults.tamper_blob_downloads = 1;
    }
    {
        let dev1 = cluster
            .devices
            .get_mut(1)
            .ok_or_else(|| SimError::Internal("missing dev1".to_owned()))?;
        dev1.set_attachment_intent(SIM_DOC_ID, "slot-sec", &sha);
        dev1.engine
            .request_attachment_sync(SIM_DOC_ID.to_owned(), SIM_DOC_ID.to_owned());
        let _ = dev1.step()?;
        let rows = list_attachment_blob_projections(&mut dev1.db, SIM_DOC_ID)?;
        assert!(
            rows.is_empty(),
            "tampered R2 blob download must NOT be persisted into attachment projections"
        );
    }

    cluster.quiesce_all(6)?;
    cluster.assert_converged()?;
    Ok(())
}

#[test]
fn rejects_spoofed_auth_user_and_enforces_fail_closed_org_pauses() -> Result<(), SimError> {
    let mut cluster = SimCluster::new(0xAD01_0002, 3)?;

    if let Ok(mut srv) = cluster.server.lock() {
        srv.faults.spoof_next_auth_user_id = Some("user-attacker".to_owned());
    }
    {
        let dev0 = cluster
            .devices
            .first_mut()
            .ok_or_else(|| SimError::Internal("missing dev0".to_owned()))?;
        let err = dev0.authenticate();
        assert!(err.is_err(), "spoofed userId MUST fail authenticate");
        assert!(dev0.engine.session().is_none());
    }

    for dev in &mut cluster.devices {
        dev.authenticate()?;
        dev.seed_local_document_link(SIM_DOC_ID)?;
    }
    cluster
        .devices
        .first_mut()
        .ok_or_else(|| SimError::Internal("missing dev0".to_owned()))?
        .set_paused_orgs(BTreeSet::new());
    cluster
        .devices
        .get_mut(1)
        .ok_or_else(|| SimError::Internal("missing dev1".to_owned()))?
        .set_paused_orgs(BTreeSet::from([SIM_ORG_ID.to_owned()]));
    cluster
        .devices
        .get_mut(2)
        .ok_or_else(|| SimError::Internal("missing dev2".to_owned()))?
        .mark_pauses_unreadable();

    cluster.apply_action(SimAction::EditDocument {
        dev_idx: 1,
        doc_id: SIM_DOC_ID.to_owned(),
        token: "edited-while-paused".to_owned(),
    })?;
    cluster.apply_action(SimAction::EditDocument {
        dev_idx: 2,
        doc_id: SIM_DOC_ID.to_owned(),
        token: "edited-while-unreadable".to_owned(),
    })?;
    for _ in 0..3 {
        cluster.apply_action(SimAction::StepDevice { dev_idx: 1 })?;
        cluster.apply_action(SimAction::StepDevice { dev_idx: 2 })?;
    }
    cluster.check_invariants()?;

    cluster.quiesce_all(8)?;
    cluster.assert_converged()?;
    Ok(())
}

#[test]
fn revoked_container_quarantine_fence_blocks_dishonest_replay() -> Result<(), SimError> {
    let mut cluster = SimCluster::new(0xAD01_0003, 2)?;
    cluster.bootstrap_all()?;

    {
        let mut srv = cluster
            .server
            .lock()
            .map_err(|_| SimError::Internal("server lock poisoned".to_owned()))?;
        srv.containers.insert(
            "ctr-sim-child".to_owned(),
            SimServerContainer {
                id: "ctr-sim-child".to_owned(),
                organization_id: SIM_ORG_ID.to_owned(),
                parent_id: Some(SIM_CONTAINER_ID.to_owned()),
                manifest_hash: cluster.trust.container_manifest_hash.clone(),
                key_epoch_id: cluster.trust.container_key_epoch_id.clone(),
                revoked: false,
                restoration_id: None,
                updated_at: "2026-04-01T00:01:00.000Z".to_owned(),
            },
        );
    }

    {
        let dev0 = cluster
            .devices
            .first_mut()
            .ok_or_else(|| SimError::Internal("missing dev0".to_owned()))?;
        dev0.engine
            .request_container_crawl(Some(SIM_CONTAINER_ID.to_owned()));
        let _ = dev0.step()?;
        assert!(get_container(&mut dev0.db, "ctr-sim-child")?.is_some());
    }
    {
        let mut srv = cluster
            .server
            .lock()
            .map_err(|_| SimError::Internal("server lock poisoned".to_owned()))?;
        if let Some(c) = srv.containers.get_mut("ctr-sim-child") {
            c.revoked = true;
            c.updated_at = "2026-04-01T00:02:00.000Z".to_owned();
        }
    }
    {
        let dev0 = cluster
            .devices
            .first_mut()
            .ok_or_else(|| SimError::Internal("missing dev0".to_owned()))?;
        dev0.engine
            .request_container_crawl(Some(SIM_CONTAINER_ID.to_owned()));
        let _ = dev0.step()?;
        assert!(get_container(&mut dev0.db, "ctr-sim-child")?.is_none());
        assert!(get_container_tombstone(&mut dev0.db, "ctr-sim-child")?.is_some());
    }
    cluster
        .expectations
        .quarantined_containers_by_device
        .entry("dev-sim-1".to_owned())
        .or_default()
        .insert("ctr-sim-child".to_owned());

    {
        let mut srv = cluster
            .server
            .lock()
            .map_err(|_| SimError::Internal("server lock poisoned".to_owned()))?;
        srv.faults.dishonest_replay_revoked_containers = true;
    }
    {
        let dev0 = cluster
            .devices
            .first_mut()
            .ok_or_else(|| SimError::Internal("missing dev0".to_owned()))?;
        dev0.engine
            .request_container_crawl(Some(SIM_CONTAINER_ID.to_owned()));
        let _ = dev0.step()?;
    }
    cluster.check_invariants()
}

#[test]
fn terminal_purge_irreversibility_blocks_dishonest_relist() -> Result<(), SimError> {
    let mut cluster = SimCluster::new(0xAD01_0004, 2)?;
    cluster.bootstrap_all()?;

    let admin_id = cluster
        .devices
        .first()
        .ok_or_else(|| SimError::Internal("missing dev0".to_owned()))?
        .executor
        .identity
        .clone();
    let purge_proof = cluster.trust.sign_document_purge_proof(
        &mut cluster.rng,
        &admin_id,
        SIM_DOC_ID,
        "2026-04-01T00:05:00.000Z",
    )?;
    {
        let mut srv = cluster
            .server
            .lock()
            .map_err(|_| SimError::Internal("server lock poisoned".to_owned()))?;
        if let Some(doc) = srv.documents.get_mut(SIM_DOC_ID) {
            doc.purge_proof = Some(purge_proof);
        }
        srv.faults.dishonest_relist_purged_docs = true;
    }
    {
        let dev0 = cluster
            .devices
            .first_mut()
            .ok_or_else(|| SimError::Internal("missing dev0".to_owned()))?;
        dev0.fetch_and_commit_purge(SIM_DOC_ID, &admin_id.signing_public_key)?;
    }
    cluster
        .expectations
        .purged_docs_by_device
        .entry("dev-sim-1".to_owned())
        .or_default()
        .insert(SIM_DOC_ID.to_owned());

    {
        let dev0 = cluster
            .devices
            .first_mut()
            .ok_or_else(|| SimError::Internal("missing dev0".to_owned()))?;
        dev0.engine
            .request_document_lane_crawl(SIM_CONTAINER_ID.to_owned());
        let _ = dev0.step()?;
    }
    cluster.check_invariants()
}

#[test]
fn realtime_awaiting_tree_barrier_holds_interest_until_hydrated() -> Result<(), SimError> {
    let mut cluster = SimCluster::new(0xAD01_0005, 2)?;
    {
        let dev0 = cluster
            .devices
            .first_mut()
            .ok_or_else(|| SimError::Internal("missing dev0".to_owned()))?;
        dev0.authenticate()?;
        dev0.set_paused_orgs(BTreeSet::new());
        dev0.seed_local_document_link(SIM_DOC_ID)?;
        let _ = dev0.step()?;
        let _ = dev0.complete_ws_open()?;
        let _ = dev0.deliver_ws_frame(&WebSocketFrame::Text(json!({ "type": "ping" }).to_string()));
    }
    cluster.check_invariants()
}

#[test]
fn forged_already_bound_adoption_refuses_corrupted_ml_dsa87_signature() -> Result<(), SimError> {
    let mut cluster = SimCluster::new(0xAD01_0006, 2)?;
    cluster.bootstrap_all()?;
    let payload = b"forged-already-bound-test-payload";
    let sha = cluster
        .devices
        .first_mut()
        .ok_or_else(|| SimError::Internal("missing dev0".to_owned()))?
        .queue_attachment(SIM_DOC_ID, "slot-ab", "local/slot-ab.bin", payload)?;

    // Fail the first bind loop so dev0 persists its real staged (blob_id, content_key, iv) in SQLite.
    if let Ok(mut srv) = cluster.server.lock() {
        srv.faults
            .inject_attachment_stale
            .insert("dev-sim-1".to_owned(), 5);
    }
    let _ = cluster
        .devices
        .first_mut()
        .ok_or_else(|| SimError::Internal("missing dev0".to_owned()))?
        .step()?;
    let mut captured_pending = {
        let dev0 = cluster
            .devices
            .first_mut()
            .ok_or_else(|| SimError::Internal("missing dev0".to_owned()))?;
        list_pending_attachments(&mut dev0.db, SIM_DOC_ID)?
            .into_iter()
            .find(|p| p.slot_id == "slot-ab")
            .ok_or_else(|| SimError::Internal("missing staged pending attachment".to_owned()))?
    };

    // Clear stale fault and advance clock past local backoff so dev0 completes its genuine bind.
    if let Ok(mut srv) = cluster.server.lock() {
        srv.faults.inject_attachment_stale.clear();
    }
    cluster.apply_action(SimAction::AdvanceClock { delta_ms: 5_000 })?;
    cluster.apply_action(SimAction::StepDevice { dev_idx: 0 })?;

    // Corrupt ONLY the ML-DSA-87 signature on dev0's own bindingEvent and force 404 stage-resume!
    let _forged_blob_id = corrupt_served_binding(&cluster, "slot-ab")?;
    if let Some(ref mut up) = captured_pending.upload {
        up.multipart = Some(StagedMultipartUpload {
            part_size: 5_242_880,
            stage_id: "sim-stage-gone".to_owned(),
        });
    }
    {
        let dev0 = cluster
            .devices
            .first_mut()
            .ok_or_else(|| SimError::Internal("missing dev0".to_owned()))?;
        let _ = dev0.db.exec(&SqlQuery {
            sql: r#"DELETE FROM "document_attachment_blob_projection" WHERE local_id = ?1"#
                .to_owned(),
            bindings: vec![SqlValue::Text(SIM_DOC_ID.to_owned())],
        })?;
        dev0.executor.last_upload_outcome = None;
        dev0.executor.last_lane_error = None;
        upsert_pending_attachment(&mut dev0.db, &captured_pending)?;
        dev0.set_attachment_intent(SIM_DOC_ID, "slot-ab", &sha);
        dev0.engine
            .request_attachment_sync(SIM_DOC_ID.to_owned(), SIM_DOC_ID.to_owned());
        let rep = dev0.step()?;
        assert_eq!(
            rep.lane_succeeded,
            Some(false),
            "404 stage-not-found with forged self-authored bindingEvent MUST refuse adoption"
        );
        assert!(dev0.executor.last_upload_outcome.is_none());
        assert!(
            dev0.executor
                .last_lane_error
                .as_deref()
                .is_some_and(|e| e.contains("Signature") || e.contains("signature")),
            "expected ML-DSA-87 signature refusal (not earlier guard), got {:?}",
            dev0.executor.last_lane_error
        );
        let rows = list_attachment_blob_projections(&mut dev0.db, SIM_DOC_ID)?;
        assert!(
            rows.is_empty(),
            "forged ML-DSA-87 bindingEvent must NEVER be adopted into attachment projections"
        );
    }
    cluster.check_invariants()
}

fn corrupt_served_binding(cluster: &SimCluster, slot_id: &str) -> Result<String, SimError> {
    let mut srv = cluster
        .server
        .lock()
        .map_err(|_| SimError::Internal("server lock poisoned".to_owned()))?;
    let mut forged = srv
        .bindings_by_doc
        .get_mut(SIM_DOC_ID)
        .and_then(|slots| slots.remove(slot_id))
        .ok_or_else(|| SimError::Internal(format!("missing binding for {slot_id}")))?;
    let bid = forged.blob_id.clone();
    if let Some(sig) = forged
        .binding_event
        .get("event")
        .and_then(|e| e.get("signature"))
        .and_then(serde_json::Value::as_str)
        && let Some(mut raw) = decode_canonical_base64(sig)
        && let Some(first) = raw.first_mut()
    {
        *first ^= 0xff;
        if let Some(ev_obj) = forged
            .binding_event
            .get_mut("event")
            .and_then(serde_json::Value::as_object_mut)
        {
            ev_obj.insert(
                "signature".to_owned(),
                serde_json::Value::String(encode_canonical_base64(&raw)),
            );
        }
        // Recompute eventHash like a real dishonest server so ONLY ML-DSA-87 verification rejects it.
        if let Some(ev_val) = forged.binding_event.get("event")
            && let Ok(raw_ev) = serde_json::to_string(ev_val)
            && let Ok(canon) = parse_canonical_json(&raw_ev)
        {
            let forged_hash = hex_lower(&keying_domain_hash(KeyingHashDomain::AccessEvent, &canon));
            if let Some(be_obj) = forged.binding_event.as_object_mut() {
                be_obj.insert(
                    "eventHash".to_owned(),
                    serde_json::Value::String(forged_hash),
                );
            }
        }
    }
    srv.faults
        .forged_already_bound_by_doc
        .insert(SIM_DOC_ID.to_owned(), forged);
    srv.faults.forge_already_bound_adoptions = 1;
    Ok(bid)
}

#[test]
fn bolero_randomized_multi_device_schedule_preserves_all_invariants() {
    bolero::check!()
        .with_type::<(u64, [u8; 16])>()
        .with_iterations(6)
        .for_each(|(seed, schedule)| {
            let run = run_randomized_schedule(*seed, schedule);
            assert!(run.is_ok(), "randomized schedule failed: {run:?}");
        });
}

fn run_randomized_schedule(seed: u64, schedule: &[u8; 16]) -> Result<(), SimError> {
    let mut cluster = SimCluster::new(seed, 3)?;
    cluster.bootstrap_all()?;
    for (step_idx, &op) in schedule.iter().enumerate() {
        let dev_idx = usize::from(op % 3);
        let action = match (op / 3) % 8 {
            0 | 1 => SimAction::EditDocument {
                dev_idx,
                doc_id: SIM_DOC_ID.to_owned(),
                token: format!("tok-{step_idx}-d{dev_idx}"),
            },
            2 => SimAction::StepDevice { dev_idx },
            3 => SimAction::DeliverWs { dev_idx },
            4 => SimAction::SetPartition {
                dev_idx,
                partitioned: (op & 1) == 1,
            },
            5 => SimAction::SetOrgPaused {
                dev_idx,
                paused: (op & 1) == 1,
            },
            6 => SimAction::CompactTail {
                dev_idx,
                doc_id: SIM_DOC_ID.to_owned(),
            },
            _ => SimAction::AdvanceClock { delta_ms: 1_500 },
        };
        cluster.apply_action(action)?;
    }
    cluster.quiesce_all(8)?;
    cluster.assert_converged()
}
