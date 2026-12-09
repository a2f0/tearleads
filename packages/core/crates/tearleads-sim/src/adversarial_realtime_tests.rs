//! Adversarial realtime `AwaitingTree` barrier and forged `AlreadyBound`
//! ML-DSA-87 signature refusal tests.

use std::collections::BTreeSet;

use serde_json::json;
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort, WebSocketFrame};
use tearleads_client::repos::attachments::{
    StagedMultipartUpload, list_attachment_blob_projections, list_pending_attachments,
    upsert_pending_attachment,
};
use tearleads_core::canonical::{KeyingHashDomain, keying_domain_hash, parse_canonical_json};
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use tearleads_engine::sync::hex_lower;

use crate::{SIM_CONTAINER_ID, SIM_DOC_ID, SimAction, SimCluster, SimError};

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
        assert!(
            dev0.complete_ws_open()?,
            "WebSocket MUST actually reach Open to prove AwaitingTree barrier is active"
        );
        let _ = dev0.deliver_ws_frame(&WebSocketFrame::Text(json!({ "type": "ping" }).to_string()));
    }
    cluster.check_invariants()?;

    // Control step: hydrating local tree MUST now emit `known_containers` and settle ack!
    {
        let dev0 = cluster
            .devices
            .first_mut()
            .ok_or_else(|| SimError::Internal("missing dev0".to_owned()))?;
        dev0.hydrate_tree()?;
        cluster
            .expectations
            .unhydrated_devices
            .remove(&dev0.device_id);
        assert!(
            dev0.deliver_next_ws_frame()?,
            "expected known_containers_ack after local tree hydration"
        );
    }
    let saw_decl = cluster
        .server
        .lock()
        .map_err(|_| SimError::Internal("server lock poisoned".to_owned()))?
        .ws_sessions
        .get("dev-sim-1")
        .is_some_and(|s| {
            s.observed_client_frames
                .iter()
                .any(|f| f.contains("\"known_containers\"") && f.contains(SIM_CONTAINER_ID))
        });
    assert!(
        saw_decl,
        "hydrating local tree MUST emit known_containers declaring SIM_CONTAINER_ID"
    );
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
