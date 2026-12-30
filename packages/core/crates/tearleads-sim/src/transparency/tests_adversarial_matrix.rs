//! Adversarial Gate 3 Part C threat-matrix tests on [`AppWorld`]:
//! - Split-view / authenticated equivocation (single device & cross-device)
//! - Frozen / stale witness STH (`>15m` degraded vs `>24h` fail-closed + offline read survival)
//! - Quiet-log re-cosign bounded unwitnessed suffix (`>24h`)
//! - Omitted, tampered inclusion, and unpinned `logId` proofs across read and mutation paths
//! - Negative control proving enforcement is actually active (`#3771`).

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use crate::AppWorld;
use crate::app_mutation_tests::{BOB_LAPTOP, note_text};
use crate::app_scenario_fixture::{LAPTOP, PHONE};
use crate::error::SimError;
use crate::transparency::tests_threat_matrix::{assert_doc_not_decrypted, pin_sizes};
use crate::transparency::{SIM_TRANSPARENCY_LOG_ID, TransparencyFault, TransparencyFaultRule};

const SIXTEEN_MINUTES_MS: u64 = 16 * 60 * 1_000;
const TWENTY_FIVE_HOURS_MS: u64 = 25 * 3_600 * 1_000;

#[test]
fn split_view_equivocation_detected_before_key_unwrap_on_same_size_and_forked_tip()
-> Result<(), SimError> {
    let mut world = AppWorld::new_with_transparency(0xC377_2001, &[LAPTOP, PHONE])?;
    let root = world.root_folder_id()?;
    world.start_all()?;

    let folder = world.device(LAPTOP)?.create_folder(&root, "SplitView")?;
    world.settle()?;
    let base_local = world
        .device(LAPTOP)?
        .create_note(&folder, "HonestBase\nknown root")?;
    world.settle()?;
    let base_id = world
        .device(LAPTOP)?
        .server_document_id(&base_local)?
        .expect("base note synced");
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

    // 1. Same-size authenticated split-view equivocation (signed with real ML-DSA-87 + witness key!)
    //    targeting PHONE on /documents/writer-projections/query.
    world.server()?.push_transparency_fault(
        TransparencyFaultRule::persistent(TransparencyFault::SplitViewEquivocation {
            at_tree_size: Some(honest_size),
            branch_tag: "branch-evil-same-size".to_owned(),
            cosign_witness: true,
        })
        .for_device(PHONE)
        .for_path("/documents/writer-projections/query"),
    );
    let evil_local = world
        .device(LAPTOP)?
        .create_note(&folder, "SecretSplit\nmust never unwrap")?;
    world.settle()?;
    let evil_id = world
        .device(LAPTOP)?
        .server_document_id(&evil_local)?
        .expect("evil note created on laptop");

    assert_doc_not_decrypted(
        &mut world,
        PHONE,
        &evil_id,
        "same-size split-view equivocation",
    )?;
    let pin_after = world
        .device(PHONE)?
        .transparency_log_pin(SIM_TRANSPARENCY_LOG_ID)?
        .expect("PHONE pin preserved");
    assert_eq!(
        pin_after.latest_seen_checkpoint.unsigned.log_root,
        honest_root
    );
    let incidents = world.device(PHONE)?.security_incidents()?;
    assert!(
        incidents.iter().any(|i| i.code == "equivocation"),
        "expected durable equivocation incident on PHONE, got: {incidents:?}"
    );
    let incidents_after_same_size = incidents.len();

    // 2. Divergent tip split-view (`treeSize = tip > honest_size`) where the server
    //    signs a forked root at the newer tree size so the consistency proof from
    //    PHONE's honest pin fails -> fails closed with incident, zero decryption!
    world.server()?.clear_transparency_faults();
    world.server()?.push_transparency_fault(
        TransparencyFaultRule::persistent(TransparencyFault::SplitViewEquivocation {
            at_tree_size: None,
            branch_tag: "branch-evil-divergent-tip".to_owned(),
            cosign_witness: true,
        })
        .for_device(PHONE)
        .for_path("/documents/writer-projections/query"),
    );
    let fork_local = world
        .device(LAPTOP)?
        .create_note(&folder, "ForkedTip\nmust never unwrap")?;
    world.settle()?;
    let fork_id = world
        .device(LAPTOP)?
        .server_document_id(&fork_local)?
        .expect("fork note created");

    assert_doc_not_decrypted(&mut world, PHONE, &fork_id, "divergent-tip split-view")?;
    assert!(
        world.device(PHONE)?.security_incidents()?.len() > incidents_after_same_size,
        "divergent forked root must record a new durable security incident"
    );
    // LAPTOP remained on the honest tree and still sees all honest notes with zero incidents.
    assert_eq!(world.device(LAPTOP)?.security_incident_count()?, 0);
    Ok(())
}

#[test]
fn frozen_witness_degrades_after_15m_fails_closed_after_24h_and_keeps_offline_reads()
-> Result<(), SimError> {
    let mut world = AppWorld::new_with_transparency(0xC377_2002, &[LAPTOP, PHONE])?;
    let root = world.root_folder_id()?;
    world.start_all()?;

    let folder = world.device(LAPTOP)?.create_folder(&root, "WitnessBox")?;
    world.settle()?;
    let cached_local = world
        .device(LAPTOP)?
        .create_note(&folder, "OfflineSafe\nalready verified")?;
    world.settle()?;
    let cached_id = world
        .device(LAPTOP)?
        .server_document_id(&cached_local)?
        .expect("cached note synced");
    assert_eq!(
        note_text(&mut world, PHONE, &cached_id),
        "OfflineSafe\nalready verified"
    );

    // Freeze witness cosignature timestamp at t0.
    let frozen_ts = world.now_unix_seconds();
    world.server()?.push_transparency_fault(
        TransparencyFaultRule::persistent(TransparencyFault::FreezeWitness {
            timestamp_unix_seconds: frozen_ts,
            frozen_witnessed_tree_size: None,
        })
        .for_device(PHONE),
    );

    // Phase 1: +16 minutes (>15m degraded threshold, <24h fail-closed) -> reads STILL succeed!
    world.advance_clock_ms(SIXTEEN_MINUTES_MS);
    let degraded_local = world
        .device(LAPTOP)?
        .create_note(&folder, "DegradedRead\nallowed at 16m")?;
    world.settle()?;
    let degraded_id = world
        .device(LAPTOP)?
        .server_document_id(&degraded_local)?
        .expect("degraded note synced");
    assert_eq!(
        note_text(&mut world, PHONE, &degraded_id),
        "DegradedRead\nallowed at 16m"
    );
    assert_eq!(world.device(PHONE)?.security_incident_count()?, 0);
    let (degraded_seen, _) = pin_sizes(&mut world, PHONE, SIM_TRANSPARENCY_LOG_ID);

    // Phase 2: +25 hours (>24h fail-closed window) -> online reads MUST fail closed,
    // monotonic `seen` pin advances, ZERO false security incidents, offline reads survive!
    world.advance_clock_ms(TWENTY_FIVE_HOURS_MS);
    let blocked_local = world
        .device(LAPTOP)?
        .create_note(&folder, "Blocked24h\nwitness expired")?;
    world.settle()?;
    let blocked_id = world
        .device(LAPTOP)?
        .server_document_id(&blocked_local)?
        .expect("blocked note created on laptop");

    assert_doc_not_decrypted(&mut world, PHONE, &blocked_id, "witness expired >24h")?;
    assert_eq!(
        world.device(PHONE)?.security_incident_count()?,
        0,
        "expired witness freshness must NOT emit false equivocation/rollback incidents"
    );
    let (expired_seen, _) = pin_sizes(&mut world, PHONE, SIM_TRANSPARENCY_LOG_ID);
    assert!(
        expired_seen > degraded_seen,
        "monotonic seen pin must still advance during witness outage ({expired_seen} > {degraded_seen})"
    );
    // Already-synced offline note remains readable!
    assert_eq!(
        note_text(&mut world, PHONE, &cached_id),
        "OfflineSafe\nalready verified"
    );

    // Phase 3: Witness recovers -> PHONE catches up cleanly.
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
    let mut world = AppWorld::new_with_transparency(0xC377_2003, &[LAPTOP, PHONE])?;
    let root = world.root_folder_id()?;
    world.start_all()?;

    let folder = world.device(LAPTOP)?.create_folder(&root, "LagWitness")?;
    world.settle()?;
    let (lag_wit_size, _) = pin_sizes(&mut world, PHONE, SIM_TRANSPARENCY_LOG_ID);

    // Server keeps re-cosigning `lag_wit_size` with a FRESH timestamp (`now`)
    // while `currentCheckpoint` grows past `lag_wit_size`.
    world.server()?.push_transparency_fault(
        TransparencyFaultRule::persistent(TransparencyFault::LagWitnessAtTreeSize {
            witnessed_tree_size: lag_wit_size,
        })
        .for_device(PHONE),
    );

    // At t0: PHONE accepts the new unwitnessed checkpoint into `unwitnessed_checkpoints`.
    let n1_local = world
        .device(LAPTOP)?
        .create_note(&folder, "Unwit1\nwithin 24h")?;
    world.settle()?;
    let n1_id = world
        .device(LAPTOP)?
        .server_document_id(&n1_local)?
        .expect("n1 created");
    assert_eq!(note_text(&mut world, PHONE, &n1_id), "Unwit1\nwithin 24h");
    let pin_mid = world
        .device(PHONE)?
        .transparency_log_pin(SIM_TRANSPARENCY_LOG_ID)?
        .expect("PHONE pin");
    assert!(
        !pin_mid.unwitnessed_checkpoints.entries().is_empty(),
        "expected unwitnessed_checkpoints queue to track suffix past lag_wit_size"
    );

    // Advance 25 hours: witness cosignature on `lag_wit_size` is brand-new (0s old),
    // yet the unwitnessed suffix aged >24h -> PHONE MUST fail closed with 0 incidents!
    world.advance_clock_ms(TWENTY_FIVE_HOURS_MS);
    let n2_local = world
        .device(LAPTOP)?
        .create_note(&folder, "Unwit2\nsuffix expired")?;
    world.settle()?;
    let n2_id = world
        .device(LAPTOP)?
        .server_document_id(&n2_local)?
        .expect("n2 created");
    assert_doc_not_decrypted(
        &mut world,
        PHONE,
        &n2_id,
        "quiet-log unwitnessed suffix >24h",
    )?;
    assert_eq!(world.device(PHONE)?.security_incident_count()?, 0);

    // Clear lag -> witness catches up, unwitnessed queue empties, n2 syncs cleanly.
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

    // 1. Read path: OmitProof, TamperInclusionProof, WrongLogId all block key unwrap
    //    on PHONE with zero false security incidents, then recover cleanly.
    let faults = [
        ("omit", TransparencyFault::OmitProof),
        ("tamper_inclusion", TransparencyFault::TamperInclusionProof),
        (
            "wrong_log_id",
            TransparencyFault::WrongLogId("transparency.tearleads.com/v1/unpinned".to_owned()),
        ),
    ];
    for (label, fault) in faults {
        world.server()?.push_transparency_fault(
            TransparencyFaultRule::persistent(fault)
                .for_device(PHONE)
                .for_path("/documents/writer-projections/query"),
        );
        let note_local = world
            .device(LAPTOP)?
            .create_note(&folder, &format!("Blocked {label}\nsecret"))?;
        world.settle()?;
        let doc_id = world
            .device(LAPTOP)?
            .server_document_id(&note_local)?
            .expect("doc synced from laptop");
        assert_doc_not_decrypted(&mut world, PHONE, &doc_id, label)?;
        assert_eq!(
            world.device(PHONE)?.security_incident_count()?,
            0,
            "{label} must not emit false rollback/equivocation incident"
        );
        world.server()?.clear_transparency_faults();
        world.refresh(PHONE)?;
        world.settle()?;
        assert_eq!(
            note_text(&mut world, PHONE, &doc_id),
            format!("Blocked {label}\nsecret")
        );
    }

    // 2. Mutation-seeded path: tampered proof on `POST /containers/:id/share` fails
    //    closed with `transparency_proof_refused` and zero false incidents.
    let (pin_before_share, _) = pin_sizes(&mut world, LAPTOP, SIM_TRANSPARENCY_LOG_ID);
    world.server()?.push_transparency_fault(
        TransparencyFaultRule::once(TransparencyFault::TamperInclusionProof)
            .for_device(LAPTOP)
            .for_path("/share"),
    );
    world
        .device(LAPTOP)?
        .share_folder(&folder, &bob_uid, "read")?;
    world.settle()?;
    let share_results = world.device(LAPTOP)?.take_remote_workflow_results();
    let share_res = share_results
        .iter()
        .find(|r| r.operation == "share")
        .expect("expected share workflow result");
    assert!(!share_res.ok, "tampered share response must fail closed");
    assert_eq!(
        share_res.error_code.as_deref(),
        Some("transparency_proof_refused")
    );
    let (pin_after_share, _) = pin_sizes(&mut world, LAPTOP, SIM_TRANSPARENCY_LOG_ID);
    assert_eq!(
        pin_after_share, pin_before_share,
        "failed mutation response must not advance durable transparency pin"
    );
    assert_eq!(world.device(LAPTOP)?.security_incident_count()?, 0);

    // 3. Mutation-seeded path: omitted proof on `POST /documents` fails closed on LAPTOP
    //    and leaves the local note unsynced (no server_document_id committed!).
    world.server()?.push_transparency_fault(
        TransparencyFaultRule::once(TransparencyFault::OmitProof)
            .for_device(LAPTOP)
            .for_path("/documents"),
    );
    let blocked_create = world
        .device(LAPTOP)?
        .create_note(&folder, "CreateBlocked\nomitted proof")?;
    world.settle()?;
    assert!(
        world
            .device(LAPTOP)?
            .server_document_id(&blocked_create)?
            .is_none(),
        "POST /documents with omitted transparencyProof must not commit remote document_id"
    );
    assert_eq!(world.device(LAPTOP)?.security_incident_count()?, 0);
    Ok(())
}

#[test]
fn negative_control_omitted_proof_passes_only_when_manifest_is_disabled() -> Result<(), SimError> {
    let mut world = AppWorld::new_with_transparency(0xC377_2005, &[LAPTOP, PHONE])?;
    let root = world.root_folder_id()?;
    // Explicitly disable transparency manifest on PHONE while server still runs
    // transparency -> proves the tests above actually enforce via the manifest.
    world
        .device(PHONE)?
        .set_transparency_trust_manifest_json(None);
    world.start_all()?;

    let folder = world.device(LAPTOP)?.create_folder(&root, "NegControl")?;
    world.settle()?;
    world.server()?.push_transparency_fault(
        TransparencyFaultRule::once(TransparencyFault::OmitProof)
            .for_device(PHONE)
            .for_path("/documents/writer-projections/query"),
    );
    let note_local = world
        .device(LAPTOP)?
        .create_note(&folder, "Unenforced\npasses without manifest")?;
    world.settle()?;
    let doc_id = world
        .device(LAPTOP)?
        .server_document_id(&note_local)?
        .expect("doc created");
    assert_eq!(
        note_text(&mut world, PHONE, &doc_id),
        "Unenforced\npasses without manifest"
    );
    Ok(())
}
