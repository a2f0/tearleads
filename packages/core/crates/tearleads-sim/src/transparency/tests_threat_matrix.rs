//! End-to-end Gate 3 Part C simulation tests covering production 3-of-4
//! witness quorum, multi-user cross-org sharing, verified attribution
//! coordinates, crash/restart pin persistence, and live concurrent pin-bridge
//! consistency proofs (`#3771`).

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort as _};
use tearleads_proto::engine::v1 as pb;

use crate::app_mutation_tests::{BOB_LAPTOP, folder_names, note_text};
use crate::app_scenario_fixture::{LAPTOP, PHONE};
use crate::error::SimError;
use crate::transparency::{
    SIM_TRANSPARENCY_LOG_ID, SimTransparencyConfig, TransparencyFault, TransparencyFaultRule,
};
use crate::{AppWorld, HttpDeliveryMode};

pub(super) fn note_text_opt(
    world: &mut AppWorld,
    dev: &str,
    local_id: &str,
) -> Result<Option<String>, SimError> {
    Ok(world
        .device(dev)?
        .slice(pb::DocumentSessionSliceParams {
            local_id: Some(local_id.to_owned()),
        })?
        .state
        .document
        .as_ref()
        .map(|d| d.text.clone()))
}

pub(super) fn settled_folder_world(
    seed: u64,
    folder_name: &str,
) -> Result<(AppWorld, String), SimError> {
    let mut world = AppWorld::new_with_transparency(seed, &[LAPTOP, PHONE])?;
    let root = world.root_folder_id()?;
    world.start_all()?;
    let folder = world.device(LAPTOP)?.create_folder(&root, folder_name)?;
    world.settle()?;
    Ok((world, folder))
}

pub(super) fn publish_synced_note(
    world: &mut AppWorld,
    dev: &str,
    folder: &str,
    body: &str,
) -> Result<(String, String), SimError> {
    let local_id = world.device(dev)?.create_note(folder, body)?;
    world.settle()?;
    let doc_id = world
        .device(dev)?
        .server_document_id(&local_id)?
        .ok_or_else(|| SimError::Internal(format!("{dev}: note did not sync remotely")))?;
    Ok((local_id, doc_id))
}

fn doc_storage_counts(
    world: &mut AppWorld,
    dev: &str,
    doc_id: &str,
) -> Result<(i64, i64, i64), SimError> {
    let db = world.device(dev)?.database()?;
    let count = |db: &mut tearleads_sqlite::NativeSqliteConnection,
                 sql: &str,
                 id: &str|
     -> Result<i64, SimError> {
        let res = db.exec(&SqlQuery {
            sql: sql.to_owned(),
            bindings: vec![SqlValue::Text(id.to_owned())],
        })?;
        match res.rows.first().and_then(|r| r.columns.get("cnt")) {
            Some(SqlValue::Integer(n)) => Ok(*n),
            other => Err(SimError::Internal(format!(
                "expected integer cnt for {sql}, got {other:?}"
            ))),
        }
    };
    let checkpoints = count(
        db,
        "SELECT COUNT(*) AS cnt FROM access_manifest_checkpoints WHERE object_kind = 'document' AND object_id = ?1",
        doc_id,
    )?;
    let snapshots = count(
        db,
        "SELECT COUNT(*) AS cnt FROM document_history_checkpoints WHERE local_id = ?1",
        doc_id,
    )?;
    let attribution = count(
        db,
        "SELECT COUNT(*) AS cnt FROM document_verified_attribution WHERE local_id = ?1",
        doc_id,
    )?;
    Ok((checkpoints, snapshots, attribution))
}

pub(super) fn assert_doc_not_decrypted(
    world: &mut AppWorld,
    dev: &str,
    doc_id: &str,
    context: &str,
) -> Result<(), SimError> {
    let text = note_text_opt(world, dev, doc_id)?;
    assert!(
        text.as_deref().is_none_or(str::is_empty),
        "{context}: {dev} decrypted text unexpectedly: {text:?}"
    );
    let (checkpoints, snapshots, attribution) = doc_storage_counts(world, dev, doc_id)?;
    assert_eq!(checkpoints, 0, "{context}: checkpoint committed pre-proof");
    assert_eq!(snapshots, 0, "{context}: snapshot persisted pre-proof");
    assert_eq!(attribution, 0, "{context}: attribution persisted pre-proof");
    Ok(())
}

/// PHONE reads the note once the server answers honestly again.
pub(super) fn assert_phone_recovers(
    world: &mut AppWorld,
    doc_id: &str,
    text: &str,
) -> Result<(), SimError> {
    world.server()?.clear_transparency_faults();
    world.refresh(PHONE)?;
    world.settle()?;
    assert_eq!(note_text(world, PHONE, doc_id), text);
    Ok(())
}

pub(super) fn faults_injected_count(world: &AppWorld) -> Result<u64, SimError> {
    Ok(world
        .server()?
        .transparency
        .as_ref()
        .expect("transparency enabled")
        .audit
        .faults_injected)
}

pub(super) fn assert_no_internal_proof_errors(world: &AppWorld) -> Result<(), SimError> {
    let errs = world
        .server()?
        .transparency
        .as_ref()
        .expect("transparency enabled")
        .audit
        .internal_proof_errors;
    assert_eq!(errs, 0, "simulated transparency server hit internal errors");
    Ok(())
}

pub(super) fn pin_sizes(world: &mut AppWorld, dev: &str, log_id: &str) -> (u64, u64) {
    let pin = world
        .device(dev)
        .unwrap()
        .transparency_log_pin(log_id)
        .unwrap()
        .expect("expected durable transparency_log_pins row");
    (
        pin.latest_seen_checkpoint.unsigned.tree_size,
        pin.latest_witnessed_checkpoint
            .as_ref()
            .map_or(0, |w| w.unsigned.tree_size),
    )
}

#[test]
fn honest_multi_device_and_cross_org_sharing_enforces_prod_quorum_and_attribution()
-> Result<(), SimError> {
    let mut world = AppWorld::new_with_transparency_config(
        0xC377_1001,
        &[LAPTOP, PHONE],
        SimTransparencyConfig::production_quorum(),
    )?;
    let log_id = world.server()?.transparency_log_id().expect("prod log id");
    assert_eq!(log_id, "transparency.tearleads.com/v1/prod");

    let alice_root = world.root_folder_id()?;
    let bob_uid = world.add_member_user(&[BOB_LAPTOP])?;
    world.start_all()?;
    let shared = world
        .device(LAPTOP)?
        .create_folder(&alice_root, "ProdShared")?;
    world.settle()?;

    let (note_local, note_doc_id) = publish_synced_note(
        &mut world,
        LAPTOP,
        &shared,
        "Spec\nverified by 3-of-4 witnesses",
    )?;
    world
        .device(LAPTOP)?
        .attach_file(&note_local, "proof.txt", b"witnessed attachment payload")?;
    world.settle()?;
    assert_eq!(
        world.device(PHONE)?.read_file(&note_doc_id, "proof.txt")?,
        Some(b"witnessed attachment payload".to_vec())
    );

    world
        .device(LAPTOP)?
        .share_folder(&shared, &bob_uid, "write")?;
    world.settle()?;
    assert!(
        world
            .device(LAPTOP)?
            .take_remote_workflow_results()
            .iter()
            .any(|r| r.ok && r.operation == "share")
    );
    assert_eq!(folder_names(&mut world, BOB_LAPTOP), ["ProdShared"]);
    assert_eq!(
        note_text(&mut world, BOB_LAPTOP, &note_doc_id),
        "Spec\nverified by 3-of-4 witnesses"
    );

    world
        .device(BOB_LAPTOP)?
        .write_text(&note_doc_id, "Spec\nverified by 3-of-4 witnesses\nbob edit")?;
    let (_, bob_doc_id) =
        publish_synced_note(&mut world, BOB_LAPTOP, &shared, "BobNote\ncross-user")?;
    assert_eq!(
        note_text(&mut world, PHONE, &bob_doc_id),
        "BobNote\ncross-user"
    );

    let archive = world
        .device(LAPTOP)?
        .create_folder(&alice_root, "Archive")?;
    let (movable_local, _) = publish_synced_note(&mut world, LAPTOP, &shared, "Movable\nrelinked")?;
    world
        .device(LAPTOP)?
        .move_document(&movable_local, &shared, &archive)?;
    world.settle()?;
    world
        .device(LAPTOP)?
        .revoke_folder_access(&shared, &bob_uid)?;
    world.settle()?;
    assert_eq!(folder_names(&mut world, BOB_LAPTOP), Vec::<String>::new());

    world.recover_device("tablet")?;
    world.device("tablet")?.start_sync()?;
    world.settle()?;
    assert_eq!(
        note_text(&mut world, "tablet", &note_doc_id),
        "Spec\nverified by 3-of-4 witnesses\nbob edit"
    );
    assert_prod_quorum_audit_and_attribution(&mut world, &log_id, &note_doc_id)
}

fn assert_prod_quorum_audit_and_attribution(
    world: &mut AppWorld,
    log_id: &str,
    note_doc_id: &str,
) -> Result<(), SimError> {
    {
        let srv = world.server()?;
        let t = srv.transparency.as_ref().unwrap();
        assert_eq!(t.audit.internal_proof_errors, 0);
        assert!(t.audit.envelopes_attached >= 10);
        assert!(t.audit.seen_known_checkpoints_headers >= 10);
        assert!(t.log.tree_size() >= 8);
    }
    let (checkpoints, snapshots, attribution) = doc_storage_counts(world, "tablet", note_doc_id)?;
    assert!(
        checkpoints >= 1 && snapshots >= 1 && attribution >= 1,
        "expected non-zero storage rows for decrypted note: ({checkpoints}, {snapshots}, {attribution})"
    );
    for dev in [LAPTOP, PHONE, BOB_LAPTOP, "tablet"] {
        let (seen, wit) = pin_sizes(world, dev, log_id);
        assert!(seen >= 2, "{dev} must hold durable seen pin");
        assert_eq!(seen, wit, "{dev} witness pin must match seen tip");
        assert_eq!(world.device(dev)?.security_incident_count()?, 0);
    }
    let spans = world
        .device("tablet")?
        .verified_attribution_spans(note_doc_id)?;
    assert!(
        spans.iter().any(|s| {
            s.transparency.log_id.as_deref() == Some(log_id)
                && s.transparency.tree_size.is_some_and(|n| n >= 1)
                && s.transparency.leaf_index.is_some()
        }),
        "expected verified attribution transparency coordinates on tablet, got: {spans:?}"
    );
    Ok(())
}

#[test]
fn crash_restart_persists_monotonic_pins_and_catches_post_restart_rollback() -> Result<(), SimError>
{
    let (mut world, folder) = settled_folder_world(0xC377_1002, "Journal")?;
    let (_, first_doc_id) =
        publish_synced_note(&mut world, LAPTOP, &folder, "Day 1\nbefore crash")?;
    assert_eq!(
        note_text(&mut world, PHONE, &first_doc_id),
        "Day 1\nbefore crash"
    );

    let (pin_before_seen, pin_before_wit) = pin_sizes(&mut world, PHONE, SIM_TRANSPARENCY_LOG_ID);
    assert!(pin_before_seen >= 2);

    world.device(PHONE)?.close();
    world.device(PHONE)?.open()?;
    assert_eq!(
        pin_sizes(&mut world, PHONE, SIM_TRANSPARENCY_LOG_ID),
        (pin_before_seen, pin_before_wit),
        "durable transparency pin must survive cold SQLite restart"
    );
    world.device(PHONE)?.start_sync()?;
    world.settle()?;

    let faults_before = faults_injected_count(&world)?;
    world.server()?.push_transparency_fault(
        TransparencyFaultRule::persistent(TransparencyFault::RollbackToTreeSize(1))
            .for_device(PHONE)
            .for_path("/documents/writer-projections/query"),
    );
    let (_, second_doc_id) = publish_synced_note(
        &mut world,
        LAPTOP,
        &folder,
        "Day 2\nmust not decrypt on rollback",
    )?;
    assert!(faults_injected_count(&world)? > faults_before);
    assert_no_internal_proof_errors(&world)?;
    assert_doc_not_decrypted(&mut world, PHONE, &second_doc_id, "post-restart rollback")?;

    let (pin_after_seen, pin_after_wit) = pin_sizes(&mut world, PHONE, SIM_TRANSPARENCY_LOG_ID);
    assert!(pin_after_seen >= pin_before_seen && pin_after_wit >= pin_before_wit);
    let incidents = world.device(PHONE)?.security_incidents()?;
    assert!(
        incidents.iter().any(|i| i.code == "rollback"),
        "expected durable rollback security incident on PHONE, got: {incidents:?}"
    );

    assert_phone_recovers(&mut world, &first_doc_id, "Day 1\nbefore crash")?;
    assert_eq!(
        note_text(&mut world, PHONE, &second_doc_id),
        "Day 2\nmust not decrypt on rollback"
    );
    Ok(())
}

fn start_import_user_workflow(
    world: &mut AppWorld,
    dev: &str,
    target_uid: &str,
) -> Result<(), SimError> {
    let mut req = pb::RemoteOrgWorkflowRequest::default();
    req.operation = pb::RemoteOrgWorkflowOperation::ImportVerifiedUser.into();
    req.user_id = Some(target_uid.to_owned());
    req.provenance = pb::IdentityPinProvenance::Link.into();
    let _ = world.device(dev)?.sync_call(
        "tearleads.engine.v1.EngineRemoteWorkflowService/RemoteOrgWorkflow",
        &req,
    )?;
    Ok(())
}

/// Stages a concurrent pin race on `PHONE`: holds `doc_id`'s projection query
/// (carrying `pin_before`), advances `PHONE`'s durable pin via a concurrent
/// foreground `ImportVerifiedUser(member_uid)` to `pin_mid > pin_before`, then
/// advances the server tip past `pin_mid` before returning `doc_id` ready to release.
fn stage_concurrent_bridge_race(
    world: &mut AppWorld,
    folder_a: &str,
    folder_b: &str,
    member_uid: &str,
    body: &str,
) -> Result<String, SimError> {
    let (pin_before, _) = pin_sizes(world, PHONE, SIM_TRANSPARENCY_LOG_ID);
    world
        .device(PHONE)?
        .hold_http_matching("/documents/writer-projections/query");
    let (_, doc_id) = publish_synced_note(world, LAPTOP, folder_a, body)?;
    assert!(world.device(PHONE)?.held_http_count() >= 1);

    start_import_user_workflow(world, PHONE, member_uid)?;
    world.settle()?;
    let (pin_mid, _) = pin_sizes(world, PHONE, SIM_TRANSPARENCY_LOG_ID);
    assert!(
        pin_mid > pin_before,
        "concurrent ImportVerifiedUser must advance PHONE pin ({pin_before} -> {pin_mid})"
    );
    let _ = publish_synced_note(world, LAPTOP, folder_b, "AdvanceTip\npush server past mid")?;
    let tip = world
        .server()?
        .transparency
        .as_ref()
        .unwrap()
        .log
        .tree_size();
    assert!(tip > pin_mid, "server tip ({tip}) must exceed ({pin_mid})");
    Ok(doc_id)
}

#[test]
fn concurrent_pin_advance_triggers_live_consistency_bridge_and_tampered_bridge_fails_closed()
-> Result<(), SimError> {
    let mut world = AppWorld::new_with_transparency(0xC377_1003, &[LAPTOP, PHONE])?;
    let root = world.root_folder_id()?;
    let bob_uid = world.add_member_user(&[BOB_LAPTOP])?;
    let charlie_uid = world.add_member_user(&["charlie-laptop"])?;
    let dave_uid = world.add_member_user(&["dave-laptop"])?;
    world.start_all()?;

    let folder_a = world.device(LAPTOP)?.create_folder(&root, "BridgeA")?;
    let folder_b = world.device(LAPTOP)?.create_folder(&root, "BridgeB")?;
    world.settle()?;

    // 1. Honest bridge follow-up reconciles and decrypts cleanly with zero incidents.
    let honest_doc = stage_concurrent_bridge_race(
        &mut world,
        &folder_a,
        &folder_b,
        &bob_uid,
        "BridgeNoteA\nheld in flight",
    )?;
    world.device(PHONE)?.clear_http_holds();
    assert!(world.device(PHONE)?.release_held_http() >= 1);
    world.settle()?;
    assert_eq!(
        note_text(&mut world, PHONE, &honest_doc),
        "BridgeNoteA\nheld in flight"
    );
    assert_eq!(world.device(PHONE)?.security_incident_count()?, 0);
    assert!(
        world
            .server()?
            .transparency
            .as_ref()
            .unwrap()
            .audit
            .consistency_queries_served
            >= 1
    );

    // 2. Transient HTTP 500 on consistency bridge fails closed with 0 incidents and recovers.
    let http500_doc = stage_concurrent_bridge_race(
        &mut world,
        &folder_a,
        &folder_b,
        &dave_uid,
        "BridgeHttp500\ntransient outage",
    )?;
    let faults_500 = faults_injected_count(&world)?;
    world.server()?.push_transparency_fault(
        TransparencyFaultRule::persistent(TransparencyFault::FailConsistencyBridgeHttp(500))
            .for_device(PHONE),
    );
    world.device(PHONE)?.clear_http_holds();
    let _ = world.device(PHONE)?.release_held_http();
    world.settle()?;
    assert!(faults_injected_count(&world)? > faults_500);
    assert_no_internal_proof_errors(&world)?;
    assert_doc_not_decrypted(&mut world, PHONE, &http500_doc, "bridge HTTP 500")?;
    assert_eq!(world.device(PHONE)?.security_incident_count()?, 0);
    assert_phone_recovers(&mut world, &http500_doc, "BridgeHttp500\ntransient outage")?;

    // 3. Tampered consistency bridge fails closed and records `hash_mismatch` incident.
    let tamper_doc = stage_concurrent_bridge_race(
        &mut world,
        &folder_a,
        &folder_b,
        &charlie_uid,
        "BridgeNoteD\ntampered bridge",
    )?;
    let faults_tamper = faults_injected_count(&world)?;
    world.server()?.push_transparency_fault(
        TransparencyFaultRule::persistent(TransparencyFault::TamperConsistencyBridgeResponse)
            .for_device(PHONE),
    );
    world.device(PHONE)?.clear_http_holds();
    world
        .device(PHONE)?
        .set_http_delivery_mode(HttpDeliveryMode::Fifo);
    let _ = world.device(PHONE)?.release_held_http();
    world.settle()?;
    assert!(faults_injected_count(&world)? > faults_tamper);
    assert_no_internal_proof_errors(&world)?;
    assert_doc_not_decrypted(&mut world, PHONE, &tamper_doc, "tampered bridge")?;
    let incidents = world.device(PHONE)?.security_incidents()?;
    assert!(
        incidents.iter().any(|i| i.code == "hash_mismatch"),
        "tampered consistency bridge must record hash_mismatch, got: {incidents:?}"
    );
    Ok(())
}
