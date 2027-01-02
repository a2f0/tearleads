//! Every safety invariant is reported once it is broken. The scenarios only see
//! the checks pass, so these tests break them one at a time.

use tearleads_client::ports::{SqlQuery, StoragePort as _};
use tearleads_client::repos::attachments::{
    AttachmentBlobProjectionRecord, upsert_attachment_blob_projection,
};
use tearleads_client::repos::containers::{TombstoneReason, record_container_tombstone};
use tearleads_core::hash::sha256_bytes;
use tearleads_engine::blobs::BlobStorePort;
use tearleads_engine::sync::hex_lower;
use tearleads_engine::sync::ws_codec::MAX_WS_KNOWN_CONTAINERS;

use crate::{SIM_CONTAINER_ID, SIM_DOC_ID, SimCluster, SimError};

const FIRST: &str = "dev-sim-1";

/// Two devices that have started and hold the same empty document.
fn started(seed: u64) -> Result<SimCluster, SimError> {
    let mut cluster = SimCluster::new(seed, 2)?;
    cluster.bootstrap_all()?;
    Ok(cluster)
}

/// The name of the invariant that `checked` reports as broken, or `"none"`.
fn broken(checked: Result<(), SimError>) -> Result<&'static str, SimError> {
    match checked {
        Ok(()) => Ok("none"),
        Err(SimError::InvariantViolation { invariant, .. }) => Ok(invariant),
        Err(other) => Err(other),
    }
}

#[test]
fn leaked_tokens_requests_while_paused_and_a_foreign_session_are_reported() -> Result<(), SimError>
{
    let mut cluster = started(0x1A57_0001)?;
    cluster.server()?.audit.r2_bearer_leaks = 1;
    assert_eq!(broken(cluster.check_invariants())?, "r2_zero_bearer_leaks");
    cluster.server()?.audit.r2_bearer_leaks = 0;

    cluster.server()?.audit.paused_org_http_violations = 1;
    assert_eq!(
        broken(cluster.check_invariants())?,
        "paused_org_fail_closed"
    );
    cluster.server()?.audit.paused_org_http_violations = 0;
    assert_eq!(broken(cluster.check_invariants())?, "none");

    "user-other".clone_into(&mut cluster.device(1)?.user_id);
    assert_eq!(
        broken(cluster.check_invariants())?,
        "session_actor_isolation"
    );
    Ok(())
}

#[test]
fn a_purged_document_or_removed_folder_that_is_back_is_reported() -> Result<(), SimError> {
    let mut cluster = started(0x1A57_0002)?;
    let admin = cluster.device(0)?.executor.identity.clone();
    let proof = cluster.trust.sign_document_purge_proof(
        &mut cluster.rng,
        &admin,
        SIM_DOC_ID,
        "2026-04-01T00:05:00.000Z",
    )?;
    if let Some(doc) = cluster.server()?.documents.get_mut(SIM_DOC_ID) {
        doc.purge_proof = Some(proof);
    }
    cluster
        .expectations
        .purged_docs_by_device
        .entry(FIRST.to_owned())
        .or_default()
        .insert(SIM_DOC_ID.to_owned());
    // The device was told of the purge and keeps no record of it.
    assert_eq!(
        broken(cluster.check_invariants())?,
        "terminal_purge_irreversibility"
    );
    cluster
        .device(0)?
        .fetch_and_commit_purge(SIM_DOC_ID, &admin.signing_public_key)?;
    assert_eq!(broken(cluster.check_invariants())?, "none");
    // The document counts as an ordinary one again.
    let marks = ["NULL", "'remotely_purged'"].map(|code| SqlQuery {
        sql: format!(r#"UPDATE "documents" SET sync_failure_code = {code}"#),
        bindings: Vec::new(),
    });
    let [unmark, mark] = &marks;
    cluster.device(0)?.db.exec(unmark)?;
    assert_eq!(
        broken(cluster.check_invariants())?,
        "terminal_purge_irreversibility"
    );
    cluster.device(0)?.db.exec(mark)?;
    assert_eq!(broken(cluster.check_invariants())?, "none");
    // The document is in a folder again.
    cluster.device(0)?.seed_local_document_link(SIM_DOC_ID)?;
    assert_eq!(
        broken(cluster.check_invariants())?,
        "terminal_purge_irreversibility"
    );

    let mut cluster = started(0x1A57_0003)?;
    cluster
        .expectations
        .quarantined_containers_by_device
        .entry(FIRST.to_owned())
        .or_default()
        .insert(SIM_CONTAINER_ID.to_owned());
    // First without a record of the removal, then with one beside the folder.
    for _ in 0..2 {
        assert_eq!(
            broken(cluster.check_invariants())?,
            "container_quarantine_fence"
        );
        let _ = record_container_tombstone(
            &mut cluster.device(0)?.db,
            SIM_CONTAINER_ID,
            TombstoneReason::Deleted,
            "2026-04-01T00:05:00.000Z",
        )?;
    }
    Ok(())
}

#[test]
fn a_file_that_differs_from_its_record_or_its_document_is_reported() -> Result<(), SimError> {
    let mut cluster = started(0x1A57_0004)?;
    let bytes = b"what the file holds";
    let sha = hex_lower(&sha256_bytes(bytes));
    let device = cluster.device(0)?;
    device
        .blob_store
        .write_blob("local/file", bytes)
        .map_err(|e| SimError::Internal(format!("write_blob: {e}")))?;
    let mut record = AttachmentBlobProjectionRecord {
        local_id: SIM_DOC_ID.to_owned(),
        slot_id: "slot".to_owned(),
        blob_id: None,
        storage_key: "local/file".to_owned(),
        mime_type: None,
        byte_length: 19,
        content_sha256: "0".repeat(64),
        updated_at: "2026-04-01T00:05:00.000Z".to_owned(),
        detached_at: None,
    };
    upsert_attachment_blob_projection(&mut device.db, &record)?;
    assert_eq!(
        broken(cluster.check_invariants())?,
        "attachment_content_identity"
    );

    record.content_sha256.clone_from(&sha);
    let device = cluster.device(0)?;
    upsert_attachment_blob_projection(&mut device.db, &record)?;
    device.set_attachment_intent(SIM_DOC_ID, "slot", &sha);
    assert_eq!(broken(cluster.check_invariants())?, "none");

    // The document names another file for the slot.
    cluster
        .device(0)?
        .set_attachment_intent(SIM_DOC_ID, "slot", &"1".repeat(64));
    assert_eq!(
        broken(cluster.check_invariants())?,
        "attachment_content_identity"
    );
    Ok(())
}

#[test]
fn realtime_frames_outside_the_protocol_are_reported() -> Result<(), SimError> {
    let mut cluster = started(0x1A57_0005)?;
    let frame = |kind: &str, ids: &[String]| {
        serde_json::json!({ "type": kind, "containerIds": ids }).to_string()
    };
    let ids = |prefix: &str, count: usize| -> Vec<String> {
        (0..count).map(|i| format!("{prefix}-{i}")).collect()
    };
    let one = ids("a", 1);
    let full = ids("a", MAX_WS_KNOWN_CONTAINERS);
    let declares = frame("known_containers", &full);
    let cases: [(&str, Vec<String>); 8] = [
        ("realtime_valid_json", vec!["{".to_owned()]),
        (
            "realtime_unique_container_ids",
            vec![frame(
                "known_containers",
                &[one.clone(), one.clone()].concat(),
            )],
        ),
        (
            "realtime_initial_declaration_first",
            vec![frame("known_containers.add", &one)],
        ),
        (
            "realtime_initial_declaration_first",
            vec![frame("known_containers.remove", &one)],
        ),
        (
            "realtime_remove_before_add",
            vec![
                declares.clone(),
                frame("known_containers.add", &ids("b", 1)),
            ],
        ),
        // Room for the new folder is made first.
        (
            "none",
            vec![
                declares,
                frame("known_containers.remove", &one),
                frame("known_containers.add", &ids("b", 1)),
            ],
        ),
        ("none", vec![frame("ping", &[])]),
        ("none", Vec::new()),
    ];
    for (expected, frames) in cases {
        let context = frames.join(" ").chars().take(120).collect::<String>();
        cluster
            .server()?
            .ws_sessions
            .entry(FIRST.to_owned())
            .or_default()
            .observed_client_frames = frames;
        assert_eq!(broken(cluster.check_invariants())?, expected, "{context}");
    }

    cluster
        .server()?
        .ws_sessions
        .entry(FIRST.to_owned())
        .or_default()
        .observed_client_frames = vec![frame("known_containers", &one)];
    assert_eq!(broken(cluster.check_invariants())?, "none");
    cluster
        .expectations
        .unhydrated_devices
        .insert(FIRST.to_owned());
    assert_eq!(
        broken(cluster.check_invariants())?,
        "realtime_awaiting_tree_barrier"
    );
    Ok(())
}

#[test]
fn a_waiting_lost_or_unshared_edit_is_not_convergence() -> Result<(), SimError> {
    let mut cluster = started(0x1A57_0006)?;
    assert_eq!(broken(cluster.assert_converged())?, "none");

    cluster.edit(0, "waits for its upload")?;
    assert_eq!(broken(cluster.assert_converged())?, "quiesced_queue_empty");
    cluster.quiesce_all(4)?;
    assert_eq!(broken(cluster.assert_converged())?, "none");

    // No test wrote this one, so the second device cannot hold it.
    let _ = cluster
        .device(0)?
        .edit_document_text(SIM_DOC_ID, "only on the first device")?;
    let _ = cluster.device(0)?.step()?;
    assert_eq!(broken(cluster.assert_converged())?, "crdt_convergence");
    cluster.quiesce_all(4)?;
    assert_eq!(broken(cluster.assert_converged())?, "none");

    cluster
        .expectations
        .accepted_tokens_by_doc
        .entry(SIM_DOC_ID.to_owned())
        .or_default()
        .push("accepted and then lost".to_owned());
    assert_eq!(
        broken(cluster.assert_converged())?,
        "no_lost_accepted_edits"
    );
    Ok(())
}
