//! Deterministic multi-device convergence tests exercising real encrypted SQLite,
//! real Loro CRDTs, skewed clocks, partitions, crashes, `409` conflict recovery,
//! deferred-tail CAS compaction, and attachment upload/hydration/detach.

use tearleads_client::repos::attachments::list_attachment_blob_projections;
use tearleads_client::subsystems::documents::RemovedSlotDetachState;
use tearleads_engine::blobs::BlobStorePort;

use crate::{SIM_DOC_ID, SimAction, SimCluster, SimError};

#[test]
fn three_devices_converge_across_partitions_skews_and_crashes() -> Result<(), SimError> {
    let mut cluster = SimCluster::new(0x5EED_0001, 3)?;
    cluster.bootstrap_all()?;

    // Partition device 2 and inject a transient 500 on device 1.
    cluster.apply_action(SimAction::SetPartition {
        dev_idx: 2,
        partitioned: true,
    })?;
    if let Ok(mut srv) = cluster.server.lock() {
        srv.faults
            .transient_500_remaining
            .insert("dev-sim-2".to_owned(), 1);
    }

    // All three devices concurrently author edits under skewed clocks (-7s, 0, +13s).
    cluster.apply_action(SimAction::EditDocument {
        dev_idx: 0,
        doc_id: SIM_DOC_ID.to_owned(),
        token: "alpha-from-dev0".to_owned(),
    })?;
    cluster.apply_action(SimAction::EditDocument {
        dev_idx: 1,
        doc_id: SIM_DOC_ID.to_owned(),
        token: "beta-from-dev1".to_owned(),
    })?;
    cluster.apply_action(SimAction::EditDocument {
        dev_idx: 2,
        doc_id: SIM_DOC_ID.to_owned(),
        token: "gamma-while-partitioned".to_owned(),
    })?;

    // Device 0 crashes BEFORE syncing its local edit, then restarts from disk ChaCha20 SQLite!
    cluster.apply_action(SimAction::CrashAndRestart { dev_idx: 0 })?;

    // Advance clock, step devices 0 and 1, and compact deferred tails mid-flight.
    cluster.apply_action(SimAction::AdvanceClock { delta_ms: 5_000 })?;
    cluster.apply_action(SimAction::StepDevice { dev_idx: 0 })?;
    cluster.apply_action(SimAction::StepDevice { dev_idx: 1 })?;
    cluster.apply_action(SimAction::AdvanceClock { delta_ms: 5_000 })?;
    cluster.apply_action(SimAction::StepDevice { dev_idx: 1 })?;
    cluster.apply_action(SimAction::CompactTail {
        dev_idx: 0,
        doc_id: SIM_DOC_ID.to_owned(),
    })?;

    // Author one more edit after compaction on dev 0, heal dev 2, and quiesce.
    cluster.apply_action(SimAction::EditDocument {
        dev_idx: 0,
        doc_id: SIM_DOC_ID.to_owned(),
        token: "delta-post-compact".to_owned(),
    })?;
    cluster.apply_action(SimAction::SetPartition {
        dev_idx: 2,
        partitioned: false,
    })?;
    cluster.quiesce_all(8)?;
    cluster.apply_action(SimAction::CompactTail {
        dev_idx: 1,
        doc_id: SIM_DOC_ID.to_owned(),
    })?;
    cluster.apply_action(SimAction::CompactTail {
        dev_idx: 2,
        doc_id: SIM_DOC_ID.to_owned(),
    })?;
    cluster.assert_converged()?;

    let d0 = cluster
        .devices
        .first_mut()
        .ok_or_else(|| SimError::Internal("missing dev0".to_owned()))?
        .read_reconstructed_text(SIM_DOC_ID)?;
    for tok in [
        "alpha-from-dev0",
        "beta-from-dev1",
        "gamma-while-partitioned",
        "delta-post-compact",
    ] {
        assert!(d0.contains(tok), "missing token {tok} in {d0:?}");
    }
    Ok(())
}

#[test]
fn update_id_conflict_rekey_and_peer_refusal_rebase_converge() -> Result<(), SimError> {
    let mut cluster = SimCluster::new(0x5EED_0002, 3)?;
    cluster.bootstrap_all()?;

    if let Ok(mut srv) = cluster.server.lock() {
        srv.faults
            .inject_update_id_conflict
            .insert("dev-sim-1".to_owned(), 1);
        srv.faults
            .inject_peer_owned_conflict
            .insert("dev-sim-1".to_owned(), 1);
    }

    cluster.apply_action(SimAction::EditDocument {
        dev_idx: 0,
        doc_id: SIM_DOC_ID.to_owned(),
        token: "rekey-and-rebase-token".to_owned(),
    })?;
    cluster.apply_action(SimAction::EditDocument {
        dev_idx: 1,
        doc_id: SIM_DOC_ID.to_owned(),
        token: "peer-dev1-token".to_owned(),
    })?;

    cluster.quiesce_all(8)?;
    cluster.assert_converged()?;

    let dev0 = cluster
        .devices
        .first()
        .ok_or_else(|| SimError::Internal("missing dev0".to_owned()))?;
    assert!(
        dev0.executor.rekey_retries_run >= 1,
        "expected >= 1 rekey retry on 409 document_sync_update_id_conflict"
    );
    assert!(
        dev0.executor.peer_rebases_run >= 1,
        "expected >= 1 peer rebase on 409 document_sync_peer_owned"
    );
    assert_ne!(
        dev0.executor.peer_id, 101,
        "expected peer_id to rotate after peer-owned rebase"
    );
    Ok(())
}

#[test]
fn attachment_upload_stale_stage_reuse_hydration_and_detach() -> Result<(), SimError> {
    let mut cluster = SimCluster::new(0x5EED_0003, 3)?;
    cluster.bootstrap_all()?;

    if let Ok(mut srv) = cluster.server.lock() {
        srv.faults
            .inject_attachment_stale
            .insert("dev-sim-1".to_owned(), 1);
        srv.faults
            .inject_attachment_doc_changed
            .insert("dev-sim-1".to_owned(), 1);
    }

    let payload = b"tearleads-sim-attachment-payload-v1-deterministic-bytes";
    let expected_sha = cluster
        .devices
        .first_mut()
        .ok_or_else(|| SimError::Internal("missing dev0".to_owned()))?
        .queue_attachment(SIM_DOC_ID, "slot-hero", "local/slot-hero.bin", payload)?;

    for dev in cluster.devices.iter_mut().skip(1) {
        dev.set_attachment_intent(SIM_DOC_ID, "slot-hero", &expected_sha);
    }

    cluster.quiesce_all(8)?;
    cluster.assert_converged()?;

    let (r2_puts, r2_leaks, has_binding) = {
        let srv = cluster
            .server
            .lock()
            .map_err(|_| SimError::Internal("server lock poisoned".to_owned()))?;
        let bound = srv
            .bindings_by_doc
            .get(SIM_DOC_ID)
            .is_some_and(|slots| slots.contains_key("slot-hero"));
        (srv.audit.r2_put_count, srv.audit.r2_bearer_leaks, bound)
    };
    assert_eq!(
        r2_leaks, 0,
        "R2 presigned URLs must NEVER receive Bearer tokens"
    );
    assert_eq!(
        r2_puts, 1,
        "409 stale/doc-changed bind retries must reuse staged parts without re-uploading to R2"
    );
    assert!(has_binding, "slot-hero must be bound on server");

    for dev in cluster.devices.iter_mut().skip(1) {
        let projections = list_attachment_blob_projections(&mut dev.db, SIM_DOC_ID)?;
        let row = projections
            .iter()
            .find(|p| p.slot_id == "slot-hero")
            .ok_or_else(|| {
                SimError::Internal(format!("{} missing hydrated slot-hero", dev.device_id))
            })?;
        assert_eq!(row.content_sha256, expected_sha);
        let bytes = dev
            .blob_store
            .read_blob(&row.storage_key)
            .map_err(|e| SimError::Internal(format!("read_blob: {e}")))?
            .ok_or_else(|| SimError::Internal("hydrated blob bytes missing".to_owned()))?;
        assert_eq!(bytes.as_slice(), payload);
    }

    // Reconcile removal of slot-hero via detach on device 0.
    let dev0 = cluster
        .devices
        .first_mut()
        .ok_or_else(|| SimError::Internal("missing dev0".to_owned()))?;
    dev0.executor
        .removed_slot_states
        .entry(SIM_DOC_ID.to_owned())
        .or_default()
        .insert("slot-hero".to_owned(), RemovedSlotDetachState::Seen);
    dev0.executor.attachment_intents.remove(SIM_DOC_ID);
    dev0.engine
        .request_attachment_sync(SIM_DOC_ID.to_owned(), SIM_DOC_ID.to_owned());
    let _ = dev0.step()?;
    cluster.check_invariants()?;

    let still_bound = cluster
        .server
        .lock()
        .map_err(|_| SimError::Internal("server lock poisoned".to_owned()))?
        .bindings_by_doc
        .get(SIM_DOC_ID)
        .is_some_and(|slots| slots.contains_key("slot-hero"));
    assert!(!still_bound, "slot-hero should be detached on the server");
    Ok(())
}
