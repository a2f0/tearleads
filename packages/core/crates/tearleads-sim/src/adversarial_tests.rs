//! Adversarial-API security invariant tests covering forged `WriteHeader`s,
//! tampered R2 blob downloads, spoofed auth sessions, fail-closed org pauses,
//! revoked container quarantine fences, and terminal document purges.

use std::collections::BTreeSet;

use tearleads_client::repos::attachments::list_attachment_blob_projections;
use tearleads_client::repos::containers::{get_container, get_container_tombstone};
use tearleads_engine::blobs::BlobStorePort;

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

    let attacks_before_tamper = {
        let mut srv = cluster
            .server
            .lock()
            .map_err(|_| SimError::Internal("server lock poisoned".to_owned()))?;
        srv.faults.tamper_blob_downloads = 1;
        srv.audit.adversarial_attacks_injected
    };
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
    {
        let srv = cluster
            .server
            .lock()
            .map_err(|_| SimError::Internal("server lock poisoned".to_owned()))?;
        assert_eq!(
            srv.faults.tamper_blob_downloads, 0,
            "tamper_blob_downloads fault must actually be consumed during dev1's download"
        );
        assert_eq!(
            srv.audit.adversarial_attacks_injected,
            attacks_before_tamper + 1
        );
    }

    cluster.quiesce_all(6)?;
    cluster.assert_converged()?;
    {
        let dev1 = cluster
            .devices
            .get_mut(1)
            .ok_or_else(|| SimError::Internal("missing dev1".to_owned()))?;
        let rows = list_attachment_blob_projections(&mut dev1.db, SIM_DOC_ID)?;
        let row = rows
            .iter()
            .find(|r| r.slot_id == "slot-sec")
            .ok_or_else(|| {
                SimError::Internal(
                    "dev1 failed to hydrate slot-sec after attack cleared".to_owned(),
                )
            })?;
        let bytes = dev1
            .blob_store
            .read_blob(&row.storage_key)
            .map_err(|e| SimError::Internal(format!("read_blob: {e}")))?
            .ok_or_else(|| SimError::Internal("missing hydrated slot-sec bytes".to_owned()))?;
        assert_eq!(bytes.as_slice(), payload);
    }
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
        let discovery_order = srv.alloc_seq();
        srv.containers.insert(
            "ctr-sim-child".to_owned(),
            SimServerContainer {
                id: "ctr-sim-child".to_owned(),
                organization_id: SIM_ORG_ID.to_owned(),
                parent_id: Some(SIM_CONTAINER_ID.to_owned()),
                system_slot: None,
                manifest_hash: cluster.trust.container_manifest_hash.clone(),
                key_epoch_id: cluster.trust.container_key_epoch_id.clone(),
                revoked: false,
                restoration_id: None,
                metadata_document_id: "meta-ctr-sim-child".to_owned(),
                updated_at: "2026-04-01T00:01:00.000Z".to_owned(),
                discovery_order,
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
        }
        srv.touch_container("ctr-sim-child", "2026-04-01T00:02:00.000Z");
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
