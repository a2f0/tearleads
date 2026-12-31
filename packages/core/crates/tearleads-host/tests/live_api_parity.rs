//! Live-API Parity Test Suite (`#3767` Stage 3 exit gate / `#3840` Section 2).
//!
//! Drives `tearleads-engine::sync::SyncEngine` + `DefaultSyncLaneExecutor` +
//! `tearleads-host` (`NativeAccountStore`, `NativeHttpPort`, `NativeWebSocketPort`)
//! directly against the real `@tearleads/api` Hono + `PGlite` + WebSocket server.
//!
//! Every test is marked `#[ignore]` so plain `cargo test --workspace` stays fast
//! and offline. Run the complete live suite via `bun run test:rust-live-api`.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::too_many_lines,
    clippy::indexing_slicing,
    unused_crate_dependencies
)]

#[path = "live-api-parity/harness.rs"]
mod harness;
#[path = "live-api-parity/provision.rs"]
mod provision;
#[path = "live-api-parity/scenarios_access_catchup.rs"]
mod scenarios_access_catchup;
#[path = "live-api-parity/scenarios_attach_policy.rs"]
mod scenarios_attach_policy;
#[path = "live-api-parity/scenarios_doc.rs"]
mod scenarios_doc;
#[path = "live-api-parity/scenarios_staged_rekey.rs"]
mod scenarios_staged_rekey;
#[path = "live-api-parity/scenarios_transparency.rs"]
mod scenarios_transparency;

use std::time::Duration;

use tearleads_core::canonical::device_signer_name;
use tearleads_core::hash::sha256_bytes;
use tearleads_engine::sync::document_pull::WriterKeyIdentity;
use tearleads_engine::sync::hex_lower;
use tearleads_engine::sync::mutations::ContainerShareRecipient;
use tearleads_engine::sync::mutations::workflows::{
    create_container, rekey_container, share_container,
};
use tearleads_engine::sync::mutations::workflows_move_recite::{
    MovedContainerOutcome, move_container,
};

use self::harness::{LiveClient, NOW_ISO, load_provision_data};

#[test]
#[ignore = "requires live @tearleads/api server; run via `bun run test:rust-live-api`"]
fn live_api_01_auth_device_chain_key_recovery_and_realtime_ws() {
    let provision = load_provision_data();
    let mut alice1 = LiveClient::boot(
        "s1-alice1",
        &provision,
        &provision.alice,
        0,
        &provision.alice.organization_id,
        101,
    );
    let mut alice2 = LiveClient::boot(
        "s1-alice2",
        &provision,
        &provision.alice,
        1,
        &provision.alice.organization_id,
        102,
    );
    let mut bob = LiveClient::boot(
        "s1-bob",
        &provision,
        &provision.bob,
        0,
        &provision.alice.organization_id,
        201,
    );

    assert_eq!(alice1.own_chain.devices.len(), 2);
    assert_eq!(alice2.own_chain.devices.len(), 2);
    assert_eq!(alice1.own_state_hashes.len(), 2);
    let alice_h1 = &alice1.own_state_hashes[0];
    let alice_h2 = &alice1.own_state_hashes[1];
    let d1_fp = hex_lower(&sha256_bytes(&provision.alice.devices[0].signing_pk));
    let d2_fp = hex_lower(&sha256_bytes(&provision.alice.devices[1].signing_pk));
    let d1_at_h1 = device_signer_name(&provision.alice.devices[0].device_id, alice_h1).unwrap();
    let d1_at_h2 = device_signer_name(&provision.alice.devices[0].device_id, alice_h2).unwrap();
    let d2_at_h1 = device_signer_name(&provision.alice.devices[1].device_id, alice_h1).unwrap();
    let d2_at_h2 = device_signer_name(&provision.alice.devices[1].device_id, alice_h2).unwrap();
    assert!(
        bob.executor
            .signer_public_keys()
            .contains_key(&WriterKeyIdentity::new(
                &provision.alice.user_id,
                &d1_at_h1,
                &d1_fp
            )),
        "Bob must retain Alice Device 1 trust at earlier v1 head"
    );
    assert!(
        bob.executor
            .signer_public_keys()
            .contains_key(&WriterKeyIdentity::new(
                &provision.alice.user_id,
                &d1_at_h2,
                &d1_fp
            )),
        "Bob must trust Alice Device 1 at current v2 head"
    );
    assert!(
        !bob.executor
            .signer_public_keys()
            .contains_key(&WriterKeyIdentity::new(
                &provision.alice.user_id,
                &d2_at_h1,
                &d2_fp
            )),
        "Bob must NOT trust Alice Device 2 at v1 before enrollment"
    );
    assert!(
        bob.executor
            .signer_public_keys()
            .contains_key(&WriterKeyIdentity::new(
                &provision.alice.user_id,
                &d2_at_h2,
                &d2_fp
            )),
        "Bob must trust Alice Device 2 at v2 after enrollment"
    );
    assert_eq!(
        *alice1.recovered_epoch1_secret, *alice2.recovered_epoch1_secret,
        "Device 1 and Device 2 must unwrap identical epoch-1 user encryption secrets via /auth/device-state/keys"
    );

    alice1.connect_realtime_and_crawl();
    alice2.connect_realtime_and_crawl();
    bob.connect_realtime_and_crawl();
}

#[test]
#[ignore = "requires live @tearleads/api server; run via `bun run test:rust-live-api`"]
fn live_api_02_containers_create_share_move_and_rekey() {
    let provision = load_provision_data();
    let mut alice = LiveClient::boot(
        "s2-alice",
        &provision,
        &provision.alice,
        0,
        &provision.alice.organization_id,
        301,
    );
    let mut bob = LiveClient::boot(
        "s2-bob",
        &provision,
        &provision.bob,
        0,
        &provision.alice.organization_id,
        401,
    );
    alice.connect_realtime_and_crawl();
    bob.connect_realtime_and_crawl();

    let root_proj = {
        let mut client = alice
            .engine
            .http_client(&mut alice.http, &alice.clock)
            .unwrap();
        alice
            .executor
            .verify_and_unwrap_container(
                alice.store.db_mut(),
                &mut client,
                &alice.crypto,
                alice.engine.held_citations_mut(),
                &provision.alice.root_container_id,
                false,
                &NOW_ISO,
            )
            .expect("verify Alice root container")
    };

    // Create Folder A, Folder B, and child Sub under Folder A.
    let folder_a = create_child(&mut alice, root_proj.projection.clone());
    let folder_b = create_child(&mut alice, root_proj.projection);
    let sub = create_child(&mut alice, folder_a.writer_projection.clone());
    let sub_id = sub.ack.container.container_id.clone();
    let folder_b_id = folder_b.ack.container.container_id.clone();

    // Move Sub from Folder A to Folder B via real POST /containers/{id}/move!
    let moved = {
        let mut client = alice
            .engine
            .http_client(&mut alice.http, &alice.clock)
            .unwrap();
        let ctx = alice.executor.mutation_context(&NOW_ISO);
        let mut known = alice.executor.known_container_keks().clone();
        let mut lane = tearleads_engine::sync::mutations::SyncLanePorts::new(
            alice.store.db_mut(),
            &mut client,
            &alice.crypto,
            &mut alice.rng,
            alice.engine.held_citations_mut(),
        );
        let out = move_container(
            &mut lane,
            tearleads_engine::sync::mutations::ContainerProjectionWire::from_wire(
                &sub.writer_projection,
            ),
            tearleads_engine::sync::mutations::ContainerProjectionWire::from_wire(
                &folder_b.writer_projection,
            ),
            false,
            &ctx,
            &mut known,
        )
        .expect("move_container Sub -> Folder B");
        *alice.executor.known_container_keks_mut() = known;
        out
    };
    let _moved_sub_proj = match moved {
        MovedContainerOutcome::Moved(rot) => rot.writer_projection,
        MovedContainerOutcome::AlreadyApplied(_) => panic!("expected fresh move rotation"),
    };

    // Share Folder B and directly share descendant Sub with Bob so rotating Folder B
    // triggers a real 409 container_descendant_rekeys_required carried rekey!
    let bob_target = alice
        .executor
        .mutation_context(&NOW_ISO)
        .user_targets
        .get(&provision.bob.user_id)
        .cloned()
        .expect("Bob target");
    {
        let mut client = alice
            .engine
            .http_client(&mut alice.http, &alice.clock)
            .unwrap();
        let ctx = alice.executor.mutation_context(&NOW_ISO);
        let mut known = alice.executor.known_container_keks().clone();
        let mut lane = tearleads_engine::sync::mutations::SyncLanePorts::new(
            alice.store.db_mut(),
            &mut client,
            &alice.crypto,
            &mut alice.rng,
            alice.engine.held_citations_mut(),
        );
        let _ack = share_container(
            &mut lane,
            &folder_b_id,
            folder_b.writer_projection,
            &ContainerShareRecipient::User {
                target: &bob_target,
                access_level: "write",
            },
            None,
            &ctx,
            &mut known,
        )
        .expect("share Folder B with Bob");
        *alice.executor.known_container_keks_mut() = known;
    }
    let fresh_sub_proj = {
        let mut client = alice
            .engine
            .http_client(&mut alice.http, &alice.clock)
            .unwrap();
        alice
            .executor
            .verify_and_unwrap_container(
                alice.store.db_mut(),
                &mut client,
                &alice.crypto,
                alice.engine.held_citations_mut(),
                &sub_id,
                false,
                &NOW_ISO,
            )
            .expect("refresh Sub projection after Folder B share")
    };
    // Create Grandchild under Sub and share Grandchild directly with Bob so Sub sits
    // on a granted path below Folder B -> rotating Folder B must carry Sub!
    let grandchild = create_child(&mut alice, fresh_sub_proj.projection);
    let grandchild_id = grandchild.ack.container.container_id.clone();
    {
        let mut client = alice
            .engine
            .http_client(&mut alice.http, &alice.clock)
            .unwrap();
        let ctx = alice.executor.mutation_context(&NOW_ISO);
        let mut known = alice.executor.known_container_keks().clone();
        let mut lane = tearleads_engine::sync::mutations::SyncLanePorts::new(
            alice.store.db_mut(),
            &mut client,
            &alice.crypto,
            &mut alice.rng,
            alice.engine.held_citations_mut(),
        );
        let _ack = share_container(
            &mut lane,
            &grandchild_id,
            grandchild.writer_projection,
            &ContainerShareRecipient::User {
                target: &bob_target,
                access_level: "write",
            },
            None,
            &ctx,
            &mut known,
        )
        .expect("share Grandchild directly with Bob");
        *alice.executor.known_container_keks_mut() = known;
    }

    let _ = bob.poll_ws_until(Duration::from_secs(5), |fx, _| fx.crawl_root_lane);
    bob.drain_sync();
    let bob_verified_b1 = {
        let mut client = bob.engine.http_client(&mut bob.http, &bob.clock).unwrap();
        bob.executor
            .verify_and_unwrap_container(
                bob.store.db_mut(),
                &mut client,
                &bob.crypto,
                bob.engine.held_citations_mut(),
                &folder_b_id,
                false,
                &NOW_ISO,
            )
            .expect("Bob verifies Folder B epoch 1")
    };
    assert_eq!(*bob_verified_b1.leaf_kek, *folder_b.container_kek);

    // Rekey Folder B via real POST /containers/{id}/rekey (carrying descendant Sub)!
    let fresh_b_proj = {
        let mut client = alice
            .engine
            .http_client(&mut alice.http, &alice.clock)
            .unwrap();
        alice
            .executor
            .verify_and_unwrap_container(
                alice.store.db_mut(),
                &mut client,
                &alice.crypto,
                alice.engine.held_citations_mut(),
                &folder_b_id,
                false,
                &NOW_ISO,
            )
            .expect("refresh Folder B projection")
    };
    let rotated = {
        let mut client = alice
            .engine
            .http_client(&mut alice.http, &alice.clock)
            .unwrap();
        let ctx = alice.executor.mutation_context(&NOW_ISO);
        let mut known = alice.executor.known_container_keks().clone();
        let mut lane = tearleads_engine::sync::mutations::SyncLanePorts::new(
            alice.store.db_mut(),
            &mut client,
            &alice.crypto,
            &mut alice.rng,
            alice.engine.held_citations_mut(),
        );
        let out = rekey_container(
            &mut lane,
            tearleads_engine::sync::mutations::ContainerProjectionWire::from_wire(
                &fresh_b_proj.projection,
            ),
            None,
            &ctx,
            &mut known,
        )
        .expect("rekey Folder B carrying Sub");
        *alice.executor.known_container_keks_mut() = known;
        out
    };
    assert_eq!(rotated.ack.carried_rekeys.len(), 1);
    assert_eq!(rotated.ack.carried_rekeys[0].container_id, sub_id);

    // Bob verifies rotated Folder B & recovers historical KEK log!
    let bob_verified_b2 = {
        let mut client = bob.engine.http_client(&mut bob.http, &bob.clock).unwrap();
        bob.executor
            .verify_and_unwrap_container(
                bob.store.db_mut(),
                &mut client,
                &bob.crypto,
                bob.engine.held_citations_mut(),
                &folder_b_id,
                true,
                &NOW_ISO,
            )
            .expect("Bob verifies rotated Folder B + KEK log")
    };
    assert_eq!(*bob_verified_b2.leaf_kek, *rotated.container_kek);
    assert_eq!(
        bob_verified_b2.leaf_key_epoch_id,
        rotated.container_key_epoch_id
    );
    assert!(
        bob.executor
            .known_container_keks()
            .contains_key(&bob_verified_b1.leaf_key_epoch_id),
        "Bob must retain/recover epoch-1 KEK alongside rotated epoch-2 KEK"
    );
}

#[test]
#[ignore = "requires live @tearleads/api server; run via `bun run test:rust-live-api`"]
fn live_api_03_multi_device_crdt_sync_conflict_recovery_and_realtime_invalidation() {
    let provision = load_provision_data();
    scenarios_doc::run_multi_device_crdt_and_conflict_scenario(&provision);
}

#[test]
#[ignore = "requires live @tearleads/api server; run via `bun run test:rust-live-api`"]
fn live_api_04_encrypted_attachment_v2_round_trip() {
    let provision = load_provision_data();
    scenarios_attach_policy::run_encrypted_attachment_v2_round_trip(&provision);
}

#[test]
#[ignore = "requires live @tearleads/api server; run via `bun run test:rust-live-api`"]
fn live_api_05_document_purge_proof_verification() {
    let provision = load_provision_data();
    scenarios_doc::run_document_purge_proof_scenario(&provision);
}

#[test]
#[ignore = "requires live @tearleads/api server; run via `bun run test:rust-live-api`"]
fn live_api_06_principal_policy_sync_and_org_read_model_v6() {
    let provision = load_provision_data();
    scenarios_attach_policy::run_principal_policy_and_org_read_model_scenario(&provision);
}

#[test]
#[ignore = "requires live @tearleads/api server; run via `bun run test:rust-live-api`"]
fn live_api_07_catchup_propagates_access_below_root() {
    let provision = load_provision_data();
    scenarios_access_catchup::run_catchup_access_propagation_below_root_scenario(&provision);
}

#[test]
#[ignore = "requires live @tearleads/api server; run via `bun run test:rust-live-api`"]
fn live_api_08_staged_carried_rekeys_exceeding_inline_cap() {
    let provision = load_provision_data();
    scenarios_staged_rekey::run_staged_carried_rekeys_exceeding_inline_cap_scenario(&provision);
}

#[test]
#[ignore = "requires live @tearleads/api server; run via `bun run test:rust-live-api`"]
fn live_api_09_transparency_pins_attribution_and_threat_matrix() {
    let provision = load_provision_data();
    scenarios_transparency::run_transparency_live_enforcement_and_threat_matrix_scenario(
        &provision,
    );
}

fn create_child(
    alice: &mut LiveClient,
    parent_projection: serde_json::Value,
) -> tearleads_engine::sync::mutations::workflows::CreatedContainerResult {
    let mut client = alice
        .engine
        .http_client(&mut alice.http, &alice.clock)
        .unwrap();
    let ctx = alice.executor.mutation_context(&NOW_ISO);
    let mut known = alice.executor.known_container_keks().clone();
    let mut lane = tearleads_engine::sync::mutations::SyncLanePorts::new(
        alice.store.db_mut(),
        &mut client,
        &alice.crypto,
        &mut alice.rng,
        alice.engine.held_citations_mut(),
    );
    let res = create_container(
        &mut lane,
        parent_projection,
        &tearleads_engine::sync::mutations::CreateContainerSpec::default(),
        &ctx,
        &mut known,
    )
    .expect("create child container");
    *alice.executor.known_container_keks_mut() = known;
    res
}
