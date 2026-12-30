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

pub(super) fn note_text_opt(world: &mut AppWorld, dev: &str, local_id: &str) -> Option<String> {
    world
        .device(dev)
        .ok()?
        .slice(pb::DocumentSessionSliceParams {
            local_id: Some(local_id.to_owned()),
        })
        .ok()?
        .state
        .document
        .as_ref()
        .map(|d| d.text.clone())
}

pub(super) fn assert_doc_not_decrypted(
    world: &mut AppWorld,
    dev: &str,
    doc_id: &str,
    context: &str,
) -> Result<(), SimError> {
    let text = note_text_opt(world, dev, doc_id);
    assert!(
        text.as_deref().is_none_or(str::is_empty),
        "{context}: {dev} decrypted text unexpectedly: {text:?}"
    );
    let db = world.device(dev)?.database()?;
    let count = |db: &mut tearleads_sqlite::NativeSqliteConnection, sql: &str, id: &str| -> i64 {
        let res = db
            .exec(&SqlQuery {
                sql: sql.to_owned(),
                bindings: vec![SqlValue::Text(id.to_owned())],
            })
            .unwrap();
        match res.rows.first().and_then(|r| r.columns.get("cnt")) {
            Some(SqlValue::Integer(n)) => *n,
            _ => 0,
        }
    };
    assert_eq!(
        count(
            db,
            "SELECT COUNT(*) AS cnt FROM access_manifest_checkpoints WHERE object_kind = 'document' AND object_id = ?1",
            doc_id,
        ),
        0,
        "{context}: {dev} committed access_manifest_checkpoints for {doc_id} before proof"
    );
    assert_eq!(
        count(
            db,
            "SELECT COUNT(*) AS cnt FROM document_history_updates WHERE local_id = ?1",
            doc_id,
        ),
        0,
        "{context}: {dev} persisted decrypted document_history_updates for {doc_id} before proof"
    );
    assert_eq!(
        count(
            db,
            "SELECT COUNT(*) AS cnt FROM document_verified_attribution WHERE local_id = ?1",
            doc_id,
        ),
        0,
        "{context}: {dev} persisted document_verified_attribution for {doc_id} before proof"
    );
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
    let archive = world
        .device(LAPTOP)?
        .create_folder(&alice_root, "Archive")?;
    world.settle()?;

    let note_local = world
        .device(LAPTOP)?
        .create_note(&shared, "Spec\nverified by 3-of-4 witnesses")?;
    world.settle()?;
    let note_doc_id = world
        .device(LAPTOP)?
        .server_document_id(&note_local)?
        .expect("note created remotely");

    // Attachment bind + list under full transparency enforcement.
    world
        .device(LAPTOP)?
        .attach_file(&note_local, "proof.txt", b"witnessed attachment payload")?;
    world.settle()?;
    assert_eq!(
        world.device(PHONE)?.read_file(&note_doc_id, "proof.txt")?,
        Some(b"witnessed attachment payload".to_vec())
    );

    // Cross-org/member share -> Bob reads, edits, and creates a collaborative note.
    world
        .device(LAPTOP)?
        .share_folder(&shared, &bob_uid, "write")?;
    world.settle()?;
    let share_res = world.device(LAPTOP)?.take_remote_workflow_results();
    assert!(
        share_res.iter().any(|r| r.ok && r.operation == "share"),
        "share under 3-of-4 transparency quorum failed: {share_res:?}"
    );
    assert_eq!(folder_names(&mut world, BOB_LAPTOP), ["ProdShared"]);
    assert_eq!(
        note_text(&mut world, BOB_LAPTOP, &note_doc_id),
        "Spec\nverified by 3-of-4 witnesses"
    );

    world
        .device(BOB_LAPTOP)?
        .write_text(&note_doc_id, "Spec\nverified by 3-of-4 witnesses\nbob edit")?;
    let bob_local = world
        .device(BOB_LAPTOP)?
        .create_note(&shared, "BobNote\ncross-user")?;
    world.settle()?;
    let bob_doc_id = world
        .device(BOB_LAPTOP)?
        .server_document_id(&bob_local)?
        .expect("bob note synced");
    assert_eq!(
        note_text(&mut world, PHONE, &bob_doc_id),
        "BobNote\ncross-user"
    );

    // Document link-set move + revocation + new recovered device.
    let movable_local = world
        .device(LAPTOP)?
        .create_note(&shared, "Movable\nrelinked")?;
    world.settle()?;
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
        assert!(t.audit.envelopes_attached >= 10);
        assert!(t.audit.seen_known_checkpoints_headers >= 10);
        assert!(t.log.tree_size() >= 8);
    }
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
    let mut world = AppWorld::new_with_transparency(0xC377_1002, &[LAPTOP, PHONE])?;
    let root = world.root_folder_id()?;
    world.start_all()?;

    let folder = world.device(LAPTOP)?.create_folder(&root, "Journal")?;
    world.settle()?;
    let first_local = world
        .device(LAPTOP)?
        .create_note(&folder, "Day 1\nbefore crash")?;
    world.settle()?;
    let first_doc_id = world
        .device(LAPTOP)?
        .server_document_id(&first_local)?
        .expect("first note synced");
    assert_eq!(
        note_text(&mut world, PHONE, &first_doc_id),
        "Day 1\nbefore crash"
    );

    let (pin_before_seen, pin_before_wit) = pin_sizes(&mut world, PHONE, SIM_TRANSPARENCY_LOG_ID);
    assert!(
        pin_before_seen >= 2,
        "expected tree size >= 2 before crash, got {pin_before_seen}"
    );

    // Cold crash + reopen encrypted SQLite on PHONE -> durable pin MUST survive.
    world.device(PHONE)?.close();
    world.device(PHONE)?.open()?;
    assert_eq!(
        pin_sizes(&mut world, PHONE, SIM_TRANSPARENCY_LOG_ID),
        (pin_before_seen, pin_before_wit),
        "durable transparency pin must survive cold SQLite restart"
    );
    world.device(PHONE)?.start_sync()?;
    world.settle()?;

    // Arm persistent rollback to treeSize=1 against PHONE on document writer-projections while
    // Alice publishes a new secret note.
    world.server()?.push_transparency_fault(
        TransparencyFaultRule::persistent(TransparencyFault::RollbackToTreeSize(1))
            .for_device(PHONE)
            .for_path("/documents/writer-projections/query"),
    );
    let second_local = world
        .device(LAPTOP)?
        .create_note(&folder, "Day 2\nmust not decrypt on rollback")?;
    world.settle()?;
    let second_doc_id = world
        .device(LAPTOP)?
        .server_document_id(&second_local)?
        .expect("second note created");

    // PHONE must refuse before key unwrap, record rollback incident, and never regress pin.
    assert_doc_not_decrypted(&mut world, PHONE, &second_doc_id, "post-restart rollback")?;
    let (pin_after_seen, pin_after_wit) = pin_sizes(&mut world, PHONE, SIM_TRANSPARENCY_LOG_ID);
    assert!(pin_after_seen >= pin_before_seen);
    assert!(pin_after_wit >= pin_before_wit);
    let incidents = world.device(PHONE)?.security_incidents()?;
    assert!(
        incidents.iter().any(|i| i.code == "rollback"),
        "expected durable rollback security incident on PHONE, got: {incidents:?}"
    );

    // Honest proofs recover on subsequent refresh without losing Day 1.
    world.server()?.clear_transparency_faults();
    world.refresh(PHONE)?;
    world.settle()?;
    assert_eq!(
        note_text(&mut world, PHONE, &first_doc_id),
        "Day 1\nbefore crash"
    );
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

#[test]
fn concurrent_pin_advance_triggers_live_consistency_bridge_and_tampered_bridge_fails_closed()
-> Result<(), SimError> {
    let mut world = AppWorld::new_with_transparency(0xC377_1003, &[LAPTOP, PHONE])?;
    let root = world.root_folder_id()?;
    let bob_uid = world.add_member_user(&[BOB_LAPTOP])?;
    let charlie_uid = world.add_member_user(&["charlie-laptop"])?;
    world.start_all()?;

    let folder_a = world.device(LAPTOP)?.create_folder(&root, "BridgeA")?;
    let folder_b = world.device(LAPTOP)?.create_folder(&root, "BridgeB")?;
    world.settle()?;

    // Hold PHONE's document writer-projections query so Request 1 captures pin=T1,
    // then run a concurrent foreground `ImportVerifiedUser(bob)` on PHONE so PHONE's
    // durable pin advances T1 -> T2, then create a second note pushing the server log
    // to T3 > T2 BEFORE Request 1 is released -> live /proofs/consistency?first=T2&second=T3!
    let (pin_t1, _) = pin_sizes(&mut world, PHONE, SIM_TRANSPARENCY_LOG_ID);
    world
        .device(PHONE)?
        .hold_http_matching("/documents/writer-projections/query");
    let note_a_local = world
        .device(LAPTOP)?
        .create_note(&folder_a, "BridgeNoteA\nheld in flight")?;
    world.settle()?;
    let note_a_id = world
        .device(LAPTOP)?
        .server_document_id(&note_a_local)?
        .expect("note_a created");
    assert!(
        world.device(PHONE)?.held_http_count() >= 1,
        "expected PHONE to hold /documents/writer-projections/query"
    );

    // Concurrent foreground workflow advances PHONE's durable pin T1 -> T2 while Request 1 is held.
    start_import_user_workflow(&mut world, PHONE, &bob_uid)?;
    world.settle()?;
    let (pin_t2, _) = pin_sizes(&mut world, PHONE, SIM_TRANSPARENCY_LOG_ID);
    assert!(
        pin_t2 > pin_t1,
        "expected concurrent ImportVerifiedUser to advance PHONE pin ({pin_t1} -> {pin_t2})"
    );
    let _note_advance = world
        .device(LAPTOP)?
        .create_note(&folder_b, "AdvanceTip\npush server past T2")?;
    world.settle()?;
    let server_tip = world
        .server()?
        .transparency
        .as_ref()
        .unwrap()
        .log
        .tree_size();
    assert!(
        server_tip > pin_t2,
        "expected server tip ({server_tip}) > PHONE pin ({pin_t2})"
    );

    // Release the held requests -> server answers Request 1 (sent with T1) at T3 > T2,
    // forcing WasmSyncRuntime into a live GET /transparency/logs/.../proofs/consistency?first=T2&second=T3 bridge!
    world.device(PHONE)?.clear_http_holds();
    let released = world.device(PHONE)?.release_held_http();
    assert!(released >= 1);
    world.settle()?;

    assert_eq!(
        note_text(&mut world, PHONE, &note_a_id),
        "BridgeNoteA\nheld in flight"
    );
    assert_eq!(world.device(PHONE)?.security_incident_count()?, 0);
    let bridge_count = world
        .server()?
        .transparency
        .as_ref()
        .unwrap()
        .audit
        .consistency_queries_served;
    assert!(
        bridge_count >= 1,
        "expected live /proofs/consistency bridge follow-up, got {bridge_count}"
    );

    // Now repeat the concurrent race with a TAMPERED consistency bridge response ->
    // PHONE MUST fail closed with a durable security incident and NOT decrypt the note!
    assert_tampered_consistency_bridge_fails_closed(&mut world, &folder_a, &folder_b, &charlie_uid)
}

fn assert_tampered_consistency_bridge_fails_closed(
    world: &mut AppWorld,
    folder_a: &str,
    folder_b: &str,
    charlie_uid: &str,
) -> Result<(), SimError> {
    let (before_pin, _) = pin_sizes(world, PHONE, SIM_TRANSPARENCY_LOG_ID);
    world
        .device(PHONE)?
        .hold_http_matching("/documents/writer-projections/query");
    let tamper_local = world
        .device(LAPTOP)?
        .create_note(folder_a, "BridgeNoteD\ntampered bridge")?;
    world.settle()?;
    let tamper_doc_id = world
        .device(LAPTOP)?
        .server_document_id(&tamper_local)?
        .expect("tamper note created");
    assert!(world.device(PHONE)?.held_http_count() >= 1);

    start_import_user_workflow(world, PHONE, charlie_uid)?;
    world.settle()?;
    let (advanced_pin, _) = pin_sizes(world, PHONE, SIM_TRANSPARENCY_LOG_ID);
    assert!(advanced_pin > before_pin);
    let _note_advance_2 = world
        .device(LAPTOP)?
        .create_note(folder_b, "AdvanceTip2\npush server past T2")?;
    world.settle()?;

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

    assert_doc_not_decrypted(world, PHONE, &tamper_doc_id, "tampered consistency bridge")?;
    let incidents = world.device(PHONE)?.security_incidents()?;
    assert!(
        !incidents.is_empty(),
        "tampered consistency bridge must record a durable security incident"
    );
    Ok(())
}
