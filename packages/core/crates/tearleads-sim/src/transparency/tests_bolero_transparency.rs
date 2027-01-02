//! Seeded Bolero schedule fuzzing under Gate 3 transparency enforcement,
//! mixing multi-user edits, sharing, cold crashes, clock advances, and
//! sporadic adversarial transparency faults while continuously asserting
//! monotonic durable pins and security-incident soundness (`#3771`).

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_engine::sync::coordinator_lanes::MAX_LANE_BACKOFF_MS;

use crate::AppWorld;
use crate::app_mutation_tests::folder_names;
use crate::bolero_seeds_tests::RANDOM_SCHEDULES_BY_DEFAULT;
use crate::error::SimError;
use crate::transparency::tests_threat_matrix::{
    assert_no_internal_proof_errors, faults_injected_count, note_text_opt, pin_sizes,
    publish_synced_note,
};
use crate::transparency::{SIM_TRANSPARENCY_LOG_ID, TransparencyFault, TransparencyFaultRule};

const ALICE_A: &str = "alice-a";
const ALICE_B: &str = "alice-b";
const BOB_A: &str = "bob-a";
const ALL_DEVS: [&str; 3] = [ALICE_A, ALICE_B, BOB_A];

struct ScheduleTracker {
    shared_folder: String,
    shared_local: String,
    shared_doc_id: String,
    bob_uid: String,
    bob_has_access: bool,
    high_water_seen: [u64; 3],
    high_water_wit: [u64; 3],
    rollbacks_served_to_alice_b: u64,
    offline: [bool; 3],
}

fn check_monotonic_pins(
    world: &mut AppWorld,
    tracker: &mut ScheduleTracker,
) -> Result<(), SimError> {
    assert_no_internal_proof_errors(world)?;
    for (idx, dev) in ALL_DEVS.iter().enumerate() {
        let (seen, wit) = pin_sizes(world, dev, SIM_TRANSPARENCY_LOG_ID);
        assert!(
            seen >= tracker.high_water_seen[idx],
            "{dev} durable seen pin regressed: {} -> {seen}",
            tracker.high_water_seen[idx]
        );
        assert!(
            wit >= tracker.high_water_wit[idx],
            "{dev} durable witnessed pin regressed: {} -> {wit}",
            tracker.high_water_wit[idx]
        );
        assert!(
            wit <= seen,
            "{dev} witnessed pin ({wit}) exceeded seen pin ({seen})"
        );
        tracker.high_water_seen[idx] = seen;
        tracker.high_water_wit[idx] = wit;
        let incidents = world.device(dev)?.security_incidents()?;
        if idx == 1 && tracker.rollbacks_served_to_alice_b > 0 {
            assert!(
                incidents.iter().any(|i| i.code == "rollback"),
                "served rollback to ALICE_B must record durable rollback incident: {incidents:?}"
            );
            assert!(
                incidents.iter().all(|i| i.code == "rollback"),
                "ALICE_B recorded unexpected non-rollback incident: {incidents:?}"
            );
        } else {
            assert_eq!(
                incidents.len(),
                0,
                "{dev} emitted a false security incident without rollback injection: {incidents:?}"
            );
        }
    }
    Ok(())
}

pub(crate) fn run_transparency_bolero_schedule(
    seed: u64,
    schedule: [u8; 8],
) -> Result<(), SimError> {
    let mut world = AppWorld::new_with_transparency(seed ^ 0x3771_B01E, &[ALICE_A, ALICE_B])?;
    let root = world.root_folder_id()?;
    let bob_uid = world.add_member_user(&[BOB_A])?;
    world.start_all()?;

    let shared_folder = world.device(ALICE_A)?.create_folder(&root, "BoleroTeam")?;
    world.settle()?;
    let (shared_local, shared_doc_id) =
        publish_synced_note(&mut world, ALICE_A, &shared_folder, "Bolero\nstart")?;
    world
        .device(ALICE_A)?
        .share_folder(&shared_folder, &bob_uid, "write")?;
    world.settle()?;
    let _ = world.device(ALICE_A)?.take_remote_workflow_results();

    let mut tracker = ScheduleTracker {
        shared_folder,
        shared_local,
        shared_doc_id,
        bob_uid,
        bob_has_access: true,
        high_water_seen: [0; 3],
        high_water_wit: [0; 3],
        rollbacks_served_to_alice_b: 0,
        offline: [false; 3],
    };
    check_monotonic_pins(&mut world, &mut tracker)?;

    for (step_idx, &op) in schedule.iter().enumerate() {
        apply_step(&mut world, &mut tracker, step_idx, op)?;
        check_monotonic_pins(&mut world, &mut tracker)?;
    }

    // Heal faults + offline devices, settle, and assert convergence + security invariants.
    world.server()?.clear_transparency_faults();
    for (idx, dev) in ALL_DEVS.iter().enumerate() {
        if tracker.offline[idx] {
            world.device(dev)?.go_online()?;
        }
    }
    world.settle()?;
    // Consecutive adversarial faults can back off a document lane up to
    // `MAX_LANE_BACKOFF_MS` (60s), beyond `AppWorld::settle`'s 2s horizon, and
    // `AppWorld::refresh` keeps `reset_backoff: false`. Advance past the max
    // backoff so backed-off lanes retry automatically before final refresh.
    world.advance_clock_ms(MAX_LANE_BACKOFF_MS);
    world.settle()?;
    for dev in ALL_DEVS {
        world.refresh(dev)?;
    }
    world.settle()?;
    check_monotonic_pins(&mut world, &mut tracker)?;

    let a_text = note_text_opt(&mut world, ALICE_A, &tracker.shared_local)?.expect("ALICE_A text");
    let b_text = note_text_opt(&mut world, ALICE_B, &tracker.shared_doc_id)?.expect("ALICE_B text");
    assert_eq!(a_text, b_text);
    if tracker.bob_has_access {
        let bob_text =
            note_text_opt(&mut world, BOB_A, &tracker.shared_doc_id)?.expect("BOB_A text");
        assert_eq!(a_text, bob_text);
    } else {
        assert!(!folder_names(&mut world, BOB_A).contains(&"BoleroTeam".to_owned()));
    }
    let srv = world.server()?;
    assert_eq!(srv.audit.r2_bearer_leaks, 0);
    assert_eq!(srv.audit.paused_org_http_violations, 0);
    assert_eq!(srv.audit.auth_signature_rejections, 0);
    assert!(srv.transparency.as_ref().unwrap().audit.envelopes_attached >= 5);
    Ok(())
}

fn apply_step(
    world: &mut AppWorld,
    tracker: &mut ScheduleTracker,
    step_idx: usize,
    op: u8,
) -> Result<(), SimError> {
    let dev_idx = usize::from(op % 3);
    let dev = ALL_DEVS[dev_idx];
    let local_for_shared = if dev == ALICE_A {
        tracker.shared_local.as_str()
    } else {
        tracker.shared_doc_id.as_str()
    };
    match (op / 3) % 7 {
        0 => {
            if !tracker.offline[dev_idx]
                && (dev != BOB_A || tracker.bob_has_access)
                && let Some(cur) = note_text_opt(world, dev, local_for_shared)?
            {
                world
                    .device(dev)?
                    .write_text(local_for_shared, &format!("{cur}\ns{step_idx}"))?;
            }
        }
        1 => {
            // Cold crash + encrypted SQLite restart.
            world.device(dev)?.close();
            world.device(dev)?.open()?;
            world.device(dev)?.start_sync()?;
            world.settle()?;
        }
        2 => {
            // Toggle offline/online.
            tracker.offline[dev_idx] = !tracker.offline[dev_idx];
            if tracker.offline[dev_idx] {
                world.device(dev)?.go_offline()?;
            } else {
                world.device(dev)?.go_online()?;
            }
        }
        3 => {
            // Inject transient non-violation proof refusal (OmitProof or TamperInclusionProof)
            // on ALICE_B while ALICE_A creates a note -> must NOT emit false incidents!
            if !tracker.offline[0] {
                let fault = if op & 1 == 0 {
                    TransparencyFault::OmitProof
                } else {
                    TransparencyFault::TamperInclusionProof
                };
                world.server()?.push_transparency_fault(
                    TransparencyFaultRule::once(fault)
                        .for_device(ALICE_B)
                        .for_path("/documents/writer-projections/query"),
                );
                let _ = world
                    .device(ALICE_A)?
                    .create_note(&tracker.shared_folder, &format!("Note {step_idx}\nbody"))?;
                world.settle()?;
            }
        }
        4 => {
            // Inject rollback to treeSize=1 on ALICE_B while both ALICE_A and ALICE_B are online
            // (clearing any queued non-violation fault first so `faults_injected` delta tracks ONLY
            // this rollback) -> pin must never regress and a durable `rollback` incident MUST fire!
            if !tracker.offline[0] && !tracker.offline[1] {
                world.server()?.clear_transparency_faults();
                let faults_before = faults_injected_count(world)?;
                world.server()?.push_transparency_fault(
                    TransparencyFaultRule::once(TransparencyFault::RollbackToTreeSize(1))
                        .for_device(ALICE_B)
                        .for_path("/documents/writer-projections/query"),
                );
                let _ = world
                    .device(ALICE_A)?
                    .create_note(&tracker.shared_folder, &format!("RbNote {step_idx}\nbody"))?;
                world.settle()?;
                let faults_after = faults_injected_count(world)?;
                assert!(
                    faults_after > faults_before,
                    "expected rollback fault to fire on online ALICE_B"
                );
                tracker.rollbacks_served_to_alice_b =
                    tracker.rollbacks_served_to_alice_b.saturating_add(1);
            }
        }
        5 => {
            // Advance clock by 20 minutes (within degraded window) and settle.
            world.advance_clock_ms(20 * 60 * 1_000);
            world.settle()?;
        }
        _ => {
            // Toggle Bob's share/revoke when ALICE_A is online.
            if !tracker.offline[0] {
                world.server()?.clear_transparency_faults();
                world.settle()?;
                if tracker.bob_has_access {
                    world
                        .device(ALICE_A)?
                        .revoke_folder_access(&tracker.shared_folder, &tracker.bob_uid)?;
                    tracker.bob_has_access = false;
                } else {
                    world.device(ALICE_A)?.share_folder(
                        &tracker.shared_folder,
                        &tracker.bob_uid,
                        "write",
                    )?;
                    tracker.bob_has_access = true;
                }
                world.settle()?;
                let _ = world.device(ALICE_A)?.take_remote_workflow_results();
            }
        }
    }
    Ok(())
}

#[test]
fn consecutive_transparency_faults_recover_after_backoff_expiry() -> Result<(), SimError> {
    // Regression seed captured from CI run 52854474886
    // (`BOLERO_RANDOM_SEED=79271152951412687840826406635338093192`): consecutive
    // faults on `ALICE_B` back off `doc:{shared_doc_id}` beyond `AppWorld::settle`'s
    // 2s horizon, so healing must advance past `MAX_LANE_BACKOFF_MS` to observe
    // automatic exponential-backoff recovery.
    run_transparency_bolero_schedule(
        3_569_062_575_517_335_937,
        [202, 169, 146, 243, 252, 34, 63, 220],
    )
}

#[test]
fn bolero_transparency_schedules_preserve_monotonic_pins_and_incident_soundness() {
    bolero::check!()
        .with_type::<(u64, [u8; 8])>()
        .with_iterations(RANDOM_SCHEDULES_BY_DEFAULT)
        .for_each(|&(seed, schedule)| {
            if let Err(err) = run_transparency_bolero_schedule(seed, schedule) {
                panic!("transparency bolero schedule failed (seed={seed:#x}): {err:?}");
            }
        });
}
