//! Bolero schedule-fuzzed multi-user `AppWorld` scenarios exercising sharing,
//! concurrent edits, folder/note mutations, response reordering, partitions,
//! and cold crashes interleaved at individual HTTP delivery steps.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_proto::engine::v1 as pb;

use crate::AppWorld;
use crate::app_network::HttpDeliveryMode;
use crate::error::SimError;
use crate::rng::SimRng;

const ALICE_A: &str = "alice-a";
const ALICE_B: &str = "alice-b";
const BOB_A: &str = "bob-a";
const ALL_DEVICES: [&str; 3] = [ALICE_A, ALICE_B, BOB_A];

#[test]
fn bolero_multiuser_mutations_and_crash_at_http_steps_preserve_invariants() {
    bolero::check!()
        .with_type::<(u64, [u8; 10])>()
        .with_iterations(6)
        .for_each(|(seed, schedule)| {
            let res = run_multiuser_schedule(*seed, schedule);
            assert!(
                res.is_ok(),
                "multi-user bolero schedule failed (seed={seed:#x}): {res:?}"
            );
        });
}

fn read_text(world: &mut AppWorld, dev: &str, local_id: &str) -> Option<String> {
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

struct BoleroState {
    shared_folder: String,
    private_folder: String,
    shared_local: String,
    shared_doc_id: String,
    bob_uid: String,
    offline: [bool; 3],
    bob_has_access: bool,
    ever_revoked_bob: bool,
    created_alice_docs: Vec<String>,
}

fn apply_bolero_step(
    world: &mut AppWorld,
    state: &mut BoleroState,
    step_idx: usize,
    op: u8,
) -> Result<(), SimError> {
    let dev_idx = usize::from(op % 3);
    let dev = ALL_DEVICES[dev_idx];
    let local_for_shared = if dev == ALICE_A {
        state.shared_local.as_str()
    } else {
        state.shared_doc_id.as_str()
    };
    match (op / 3) % 8 {
        0 | 1 => {
            if dev != BOB_A || state.bob_has_access {
                let cur = read_text(world, dev, local_for_shared)
                    .unwrap_or_else(|| "Team Log".to_owned());
                let next = format!("{cur}\ns{step_idx}-{dev}");
                let _ = world.device(dev)?.write_text(local_for_shared, &next);
            }
        }
        2 => {
            let steps = usize::from((op % 3) + 1);
            for _ in 0..steps {
                if !world.deliver_one_step(dev)? {
                    break;
                }
            }
            world.device(dev)?.close();
            world.device(dev)?.open()?;
            world.device(dev)?.start_sync()?;
        }
        3 => {
            state.offline[dev_idx] = !state.offline[dev_idx];
            if state.offline[dev_idx] {
                world.device(dev)?.go_offline()?;
            } else {
                world.device(dev)?.go_online()?;
            }
        }
        4 => world.device(dev)?.lose_socket(),
        5 => {
            if !state.offline[0] {
                let local_id = world
                    .device(ALICE_A)?
                    .create_note(&state.private_folder, &format!("Private {step_idx}\nbody"))?;
                state.created_alice_docs.push(local_id);
            }
        }
        6 => {
            if !state.offline[0] {
                world.settle()?;
                let expected_op = if state.bob_has_access {
                    world
                        .device(ALICE_A)?
                        .revoke_folder_access(&state.shared_folder, &state.bob_uid)?;
                    state.bob_has_access = false;
                    state.ever_revoked_bob = true;
                    "revoke"
                } else {
                    world.device(ALICE_A)?.share_folder(
                        &state.shared_folder,
                        &state.bob_uid,
                        "write",
                    )?;
                    state.bob_has_access = true;
                    "share"
                };
                world.settle()?;
                let results = world.device(ALICE_A)?.take_remote_workflow_results();
                assert!(
                    results.iter().any(|r| r.ok && r.operation == expected_op),
                    "bolero {expected_op} workflow failed: {results:?}"
                );
            }
        }
        _ => {
            let _ = world.deliver_one_step(dev)?;
        }
    }
    Ok(())
}

fn run_multiuser_schedule(seed: u64, schedule: &[u8; 10]) -> Result<(), SimError> {
    let mut world = AppWorld::new(seed ^ 0x51A7_0001, &[ALICE_A, ALICE_B])?;
    let alice_root = world.root_folder_id()?;
    let bob_uid = world.add_member_user(&[BOB_A])?;
    world.start_all()?;

    let shared_folder = world.device(ALICE_A)?.create_folder(&alice_root, "Team")?;
    let private_folder = world
        .device(ALICE_A)?
        .create_folder(&alice_root, "Private")?;
    world.settle()?;
    let shared_local = world
        .device(ALICE_A)?
        .create_note(&shared_folder, "Team Log\nstart")?;
    world.settle()?;
    let shared_doc_id = world
        .device(ALICE_A)?
        .server_document_id(&shared_local)?
        .expect("shared doc created");

    world
        .device(ALICE_A)?
        .share_folder(&shared_folder, &bob_uid, "write")?;
    world.settle()?;
    let _ = world.device(ALICE_A)?.take_remote_workflow_results();

    for (idx, dev) in ALL_DEVICES.iter().enumerate() {
        let mode = HttpDeliveryMode::SeededShuffle(SimRng::new(
            seed.wrapping_add(u64::try_from(idx + 1).unwrap_or(1)),
        ));
        world.device(dev)?.set_http_delivery_mode(mode);
    }

    let mut state = BoleroState {
        shared_folder,
        private_folder,
        shared_local,
        shared_doc_id,
        bob_uid,
        offline: [false; 3],
        bob_has_access: true,
        ever_revoked_bob: false,
        created_alice_docs: Vec::new(),
    };
    for (step_idx, &op) in schedule.iter().enumerate() {
        apply_bolero_step(&mut world, &mut state, step_idx, op)?;
    }

    for (idx, dev) in ALL_DEVICES.iter().enumerate() {
        world
            .device(dev)?
            .set_http_delivery_mode(HttpDeliveryMode::Fifo);
        if state.offline[idx] {
            world.device(dev)?.go_online()?;
        }
    }
    world.settle()?;
    assert_bolero_invariants(&mut world, &state)
}

fn assert_bolero_invariants(world: &mut AppWorld, state: &BoleroState) -> Result<(), SimError> {
    {
        let srv = world.server()?;
        assert_eq!(srv.audit.r2_bearer_leaks, 0, "R2 bearer leak detected");
        assert_eq!(
            srv.audit.paused_org_http_violations, 0,
            "paused-org HTTP violation detected"
        );
        assert_eq!(
            srv.audit.auth_signature_rejections, 0,
            "unexpected auth signature rejection"
        );
        assert_eq!(
            srv.audit.write_header_rejections, 0,
            "unexpected WriteHeader rejection"
        );
        if !state.ever_revoked_bob {
            assert_eq!(
                srv.audit.write_access_denials, 0,
                "unexpected write access denial without revocation"
            );
        }
        assert_eq!(
            srv.audit.access_event_rejections, 0,
            "unexpected AccessEvent rejection"
        );
    }
    for dev in ALL_DEVICES {
        assert_eq!(
            world.device(dev)?.security_incident_count()?,
            0,
            "{dev} recorded unexpected security incident"
        );
    }
    let first_alice_text =
        read_text(world, ALICE_A, &state.shared_local).expect("ALICE_A shared note");
    let second_alice_text =
        read_text(world, ALICE_B, &state.shared_doc_id).expect("ALICE_B shared note");
    assert_eq!(first_alice_text, second_alice_text);
    if state.bob_has_access {
        let bob_text = read_text(world, BOB_A, &state.shared_doc_id).expect("BOB_A shared note");
        assert_eq!(first_alice_text, bob_text);
    }
    for local_id in &state.created_alice_docs {
        let srv_id = world
            .device(ALICE_A)?
            .server_document_id(local_id)?
            .expect("private note must sync to server");
        assert_eq!(
            read_text(world, ALICE_A, local_id),
            read_text(world, ALICE_B, &srv_id),
            "Alice devices diverged on private note {srv_id}"
        );
    }
    Ok(())
}
