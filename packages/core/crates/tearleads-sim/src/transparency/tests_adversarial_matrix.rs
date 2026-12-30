//! Adversarial Gate 3 Part C threat-matrix tests on [`AppWorld`]:
//! - Split-view / authenticated equivocation (witnessed, unwitnessed, and forked tip)
//! - Frozen / stale witness STH (`>15m` degraded vs `>24h` fail-closed + offline read survival)
//! - Quiet-log re-cosign bounded unwitnessed suffix (`>24h`)
//! - Omitted, tampered inclusion/consistency, and unpinned `logId` proofs across read & mutation paths
//! - Negative control proving enforcement is actually active (`#3771`).

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use crate::AppWorld;
use crate::app_mutation_tests::{BOB_LAPTOP, note_text};
use crate::app_scenario_fixture::{LAPTOP, PHONE};
use crate::error::SimError;
use crate::transparency::tests_threat_matrix::{
    assert_doc_not_decrypted, assert_no_internal_proof_errors, faults_injected_count, pin_sizes,
    publish_synced_note, settled_folder_world,
};
use crate::transparency::{SIM_TRANSPARENCY_LOG_ID, TransparencyFault, TransparencyFaultRule};

const SIXTEEN_MINUTES_MS: u64 = 16 * 60 * 1_000;
const TWENTY_FIVE_HOURS_MS: u64 = 25 * 3_600 * 1_000;

fn assert_split_view_case(
    world: &mut AppWorld,
    folder: &str,
    fault: TransparencyFault,
    note_body: &str,
    expected_code: &str,
) -> Result<(), SimError> {
    world.server()?.clear_transparency_faults();
    let faults_before = faults_injected_count(world)?;
    let code_before = world
        .device(PHONE)?
        .security_incidents()?
        .iter()
        .filter(|i| i.code == expected_code)
        .count();
    world.server()?.push_transparency_fault(
        TransparencyFaultRule::persistent(fault)
            .for_device(PHONE)
            .for_path("/documents/writer-projections/query"),
    );
    let (_, doc_id) = publish_synced_note(world, LAPTOP, folder, note_body)?;
    assert!(faults_injected_count(world)? > faults_before);
    assert_no_internal_proof_errors(world)?;
    assert_doc_not_decrypted(world, PHONE, &doc_id, expected_code)?;
    let incidents = world.device(PHONE)?.security_incidents()?;
    assert!(
        incidents.iter().filter(|i| i.code == expected_code).count() > code_before,
        "expected new {expected_code} incident on PHONE, got: {incidents:?}"
    );
    Ok(())
}

#[test]
fn split_view_equivocation_detected_before_key_unwrap_on_same_size_and_forked_tip()
-> Result<(), SimError> {
    let (mut world, folder) = settled_folder_world(0xC377_2001, "SplitView")?;
    let (_, base_id) = publish_synced_note(&mut world, LAPTOP, &folder, "HonestBase\nknown root")?;
    assert_eq!(
        note_text(&mut world, PHONE, &base_id),
        "HonestBase\nknown root"
    );

    let honest_pin = world
        .device(PHONE)?
        .transparency_log_pin(SIM_TRANSPARENCY_LOG_ID)?
        .expect("PHONE durable pin");
    let honest_size = honest_pin.latest_seen_checkpoint.unsigned.tree_size;
    let honest_root = honest_pin.latest_seen_checkpoint.unsigned.log_root.clone();

    assert_split_view_case(
        &mut world,
        &folder,
        TransparencyFault::SplitViewEquivocation {
            at_tree_size: Some(honest_size),
            branch_tag: "branch-evil-same-size".to_owned(),
            cosign_witness: true,
        },
        "SecretSplit\nmust never unwrap",
        "equivocation",
    )?;
    let pin_after = world
        .device(PHONE)?
        .transparency_log_pin(SIM_TRANSPARENCY_LOG_ID)?
        .expect("PHONE pin preserved");
    assert_eq!(
        pin_after.latest_seen_checkpoint.unsigned.log_root,
        honest_root
    );

    assert_split_view_case(
        &mut world,
        &folder,
        TransparencyFault::SplitViewEquivocation {
            at_tree_size: Some(honest_size),
            branch_tag: "branch-evil-unwitnessed".to_owned(),
            cosign_witness: false,
        },
        "UnwitSplit\nmust never unwrap",
        "equivocation",
    )?;

    assert_split_view_case(
        &mut world,
        &folder,
        TransparencyFault::SplitViewEquivocation {
            at_tree_size: None,
            branch_tag: "branch-evil-divergent-tip".to_owned(),
            cosign_witness: true,
        },
        "ForkedTip\nmust never unwrap",
        "hash_mismatch",
    )?;
    assert_eq!(world.device(LAPTOP)?.security_incident_count()?, 0);
    Ok(())
}

#[test]
fn frozen_witness_degrades_after_15m_fails_closed_after_24h_and_keeps_offline_reads()
-> Result<(), SimError> {
    let (mut world, folder) = settled_folder_world(0xC377_2002, "WitnessBox")?;
    let (_, cached_id) =
        publish_synced_note(&mut world, LAPTOP, &folder, "OfflineSafe\nalready verified")?;
    assert_eq!(
        note_text(&mut world, PHONE, &cached_id),
        "OfflineSafe\nalready verified"
    );

    let frozen_ts = world.now_unix_seconds();
    let (frozen_wit_size, _) = pin_sizes(&mut world, PHONE, SIM_TRANSPARENCY_LOG_ID);
    let faults_before = faults_injected_count(&world)?;
    world.server()?.push_transparency_fault(
        TransparencyFaultRule::persistent(TransparencyFault::FreezeWitness {
            timestamp_unix_seconds: frozen_ts,
            frozen_witnessed_tree_size: Some(frozen_wit_size),
        })
        .for_device(PHONE),
    );

    world.advance_clock_ms(SIXTEEN_MINUTES_MS);
    let (_, degraded_id) =
        publish_synced_note(&mut world, LAPTOP, &folder, "DegradedRead\nallowed at 16m")?;
    assert_eq!(
        note_text(&mut world, PHONE, &degraded_id),
        "DegradedRead\nallowed at 16m"
    );
    assert_eq!(world.device(PHONE)?.security_incident_count()?, 0);
    let (degraded_seen, _) = pin_sizes(&mut world, PHONE, SIM_TRANSPARENCY_LOG_ID);

    world.advance_clock_ms(TWENTY_FIVE_HOURS_MS);
    let (_, blocked_id) =
        publish_synced_note(&mut world, LAPTOP, &folder, "Blocked24h\nwitness expired")?;
    assert!(faults_injected_count(&world)? > faults_before);
    assert_no_internal_proof_errors(&world)?;
    assert_doc_not_decrypted(&mut world, PHONE, &blocked_id, "witness expired >24h")?;
    assert_eq!(world.device(PHONE)?.security_incident_count()?, 0);

    let (expired_seen, _) = pin_sizes(&mut world, PHONE, SIM_TRANSPARENCY_LOG_ID);
    assert!(expired_seen > degraded_seen);
    assert_eq!(
        note_text(&mut world, PHONE, &cached_id),
        "OfflineSafe\nalready verified"
    );

    world.server()?.clear_transparency_faults();
    world.refresh(PHONE)?;
    world.settle()?;
    assert_eq!(
        note_text(&mut world, PHONE, &blocked_id),
        "Blocked24h\nwitness expired"
    );
    assert_eq!(world.device(PHONE)?.security_incident_count()?, 0);
    Ok(())
}

#[test]
fn quiet_log_rewitness_still_fails_closed_when_unwitnessed_suffix_exceeds_24h()
-> Result<(), SimError> {
    let (mut world, folder) = settled_folder_world(0xC377_2003, "LagWitness")?;
    let (lag_wit_size, _) = pin_sizes(&mut world, PHONE, SIM_TRANSPARENCY_LOG_ID);

    let faults_before = faults_injected_count(&world)?;
    world.server()?.push_transparency_fault(
        TransparencyFaultRule::persistent(TransparencyFault::LagWitnessAtTreeSize {
            witnessed_tree_size: lag_wit_size,
        })
        .for_device(PHONE),
    );

    let (_, n1_id) = publish_synced_note(&mut world, LAPTOP, &folder, "Unwit1\nwithin 24h")?;
    assert_eq!(note_text(&mut world, PHONE, &n1_id), "Unwit1\nwithin 24h");
    let pin_mid = world
        .device(PHONE)?
        .transparency_log_pin(SIM_TRANSPARENCY_LOG_ID)?
        .expect("PHONE pin");
    assert!(
        !pin_mid.unwitnessed_checkpoints.entries().is_empty(),
        "expected unwitnessed_checkpoints queue to track suffix past lag_wit_size"
    );

    world.advance_clock_ms(TWENTY_FIVE_HOURS_MS);
    let (_, n2_id) = publish_synced_note(&mut world, LAPTOP, &folder, "Unwit2\nsuffix expired")?;
    assert!(faults_injected_count(&world)? > faults_before);
    assert_no_internal_proof_errors(&world)?;
    assert_doc_not_decrypted(&mut world, PHONE, &n2_id, "unwitnessed suffix >24h")?;
    assert_eq!(world.device(PHONE)?.security_incident_count()?, 0);

    world.server()?.clear_transparency_faults();
    world.refresh(PHONE)?;
    world.settle()?;
    assert_eq!(
        note_text(&mut world, PHONE, &n2_id),
        "Unwit2\nsuffix expired"
    );
    let pin_recovered = world
        .device(PHONE)?
        .transparency_log_pin(SIM_TRANSPARENCY_LOG_ID)?
        .expect("PHONE pin after recovery");
    assert_eq!(pin_recovered.unwitnessed_checkpoints.entries(), []);
    Ok(())
}

#[test]
fn omitted_tampered_and_wrong_log_id_fail_closed_across_reads_and_mutations() -> Result<(), SimError>
{
    let mut world = AppWorld::new_with_transparency(0xC377_2004, &[LAPTOP, PHONE])?;
    let root = world.root_folder_id()?;
    let bob_uid = world.add_member_user(&[BOB_LAPTOP])?;
    world.start_all()?;
    let folder = world.device(LAPTOP)?.create_folder(&root, "FailClosed")?;
    world.settle()?;

    let faults = [
        ("omit", TransparencyFault::OmitProof),
        ("tamper_inclusion", TransparencyFault::TamperInclusionProof),
        (
            "wrong_log_id",
            TransparencyFault::WrongLogId("transparency.tearleads.com/v1/unpinned".to_owned()),
        ),
    ];
    for (label, fault) in faults {
        let faults_before = faults_injected_count(&world)?;
        world.server()?.push_transparency_fault(
            TransparencyFaultRule::persistent(fault)
                .for_device(PHONE)
                .for_path("/documents/writer-projections/query"),
        );
        let body = format!("Blocked {label}\nsecret");
        let (_, doc_id) = publish_synced_note(&mut world, LAPTOP, &folder, &body)?;
        assert!(faults_injected_count(&world)? > faults_before);
        assert_no_internal_proof_errors(&world)?;
        assert_doc_not_decrypted(&mut world, PHONE, &doc_id, label)?;
        assert_eq!(world.device(PHONE)?.security_incident_count()?, 0);
        world.server()?.clear_transparency_faults();
        world.refresh(PHONE)?;
        world.settle()?;
        assert_eq!(note_text(&mut world, PHONE, &doc_id), body);
    }

    let (pin_before_share, _) = pin_sizes(&mut world, LAPTOP, SIM_TRANSPARENCY_LOG_ID);
    let share_faults = faults_injected_count(&world)?;
    world.server()?.push_transparency_fault(
        TransparencyFaultRule::once(TransparencyFault::TamperInclusionProof)
            .for_device(LAPTOP)
            .for_path("/share"),
    );
    world
        .device(LAPTOP)?
        .share_folder(&folder, &bob_uid, "read")?;
    world.settle()?;
    assert!(faults_injected_count(&world)? > share_faults);
    assert_no_internal_proof_errors(&world)?;
    let share_results = world.device(LAPTOP)?.take_remote_workflow_results();
    let share_res = share_results
        .iter()
        .find(|r| r.operation == "share")
        .expect("expected share workflow result");
    assert!(!share_res.ok);
    assert_eq!(
        share_res.error_code.as_deref(),
        Some("transparency_proof_refused")
    );
    assert_eq!(
        pin_sizes(&mut world, LAPTOP, SIM_TRANSPARENCY_LOG_ID).0,
        pin_before_share
    );
    assert_eq!(world.device(LAPTOP)?.security_incident_count()?, 0);

    assert_omitted_doc_create_and_tampered_consistency(&mut world, &folder)
}

fn assert_omitted_doc_create_and_tampered_consistency(
    world: &mut AppWorld,
    folder: &str,
) -> Result<(), SimError> {
    let create_faults = faults_injected_count(world)?;
    world.server()?.push_transparency_fault(
        TransparencyFaultRule::persistent(TransparencyFault::OmitProof)
            .for_device(LAPTOP)
            .for_exact_path("/documents"),
    );
    let blocked_create = world
        .device(LAPTOP)?
        .create_note(folder, "CreateBlocked\nomitted proof")?;
    world.settle()?;
    assert!(faults_injected_count(world)? > create_faults);
    assert_no_internal_proof_errors(world)?;
    assert!(
        world
            .device(LAPTOP)?
            .server_document_id(&blocked_create)?
            .is_none()
    );
    assert_eq!(world.device(LAPTOP)?.security_incident_count()?, 0);

    assert_split_view_case(
        world,
        folder,
        TransparencyFault::TamperConsistencyProof,
        "BadCons\ncorrupted client consistency",
        "hash_mismatch",
    )
}

#[test]
fn negative_control_omitted_proof_passes_only_when_manifest_is_disabled() -> Result<(), SimError> {
    let mut world = AppWorld::new_with_transparency(0xC377_2005, &[LAPTOP, PHONE])?;
    let root = world.root_folder_id()?;
    world
        .device(PHONE)?
        .set_transparency_trust_manifest_json(None);
    world.start_all()?;

    let folder = world.device(LAPTOP)?.create_folder(&root, "NegControl")?;
    world.settle()?;
    let faults_before = faults_injected_count(&world)?;
    world.server()?.push_transparency_fault(
        TransparencyFaultRule::once(TransparencyFault::OmitProof)
            .for_device(PHONE)
            .for_path("/documents/writer-projections/query"),
    );
    let (_, doc_id) = publish_synced_note(
        &mut world,
        LAPTOP,
        &folder,
        "Unenforced\npasses without manifest",
    )?;
    assert!(
        faults_injected_count(&world)? > faults_before,
        "negative control must confirm OmitProof actually fired on PHONE"
    );
    assert_no_internal_proof_errors(&world)?;
    assert_eq!(
        note_text(&mut world, PHONE, &doc_id),
        "Unenforced\npasses without manifest"
    );
    Ok(())
}
