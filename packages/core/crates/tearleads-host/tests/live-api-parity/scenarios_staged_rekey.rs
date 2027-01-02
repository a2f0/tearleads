//! Scenario 8 for the live-API parity suite (`#3602` / `#4574` Phase 3.3):
//! - Tree under Alice's root: `target` (depth 1, shared with Bob) with 64
//!   descendant chains totaling 257 intermediate containers (`63 * 4 + 5`)
//!   above 64 leaves directly shared with Bob (`257 > MAX_ROTATION_CONTAINER_REKEYS`
//!   = 256, within `MAX_STAGED_CARRIED_REKEYS` = 1,024, max depth 6 <= 100).
//! - Alice rotates `target` via real `rekey_container` against live `@tearleads/api`:
//!   1. Server refuses initial inline rekey with `409 container_descendant_rekeys_required`
//!      listing all 257 intermediate container IDs.
//!   2. Rust client fetches all 257 projections in paged batches, opens a real stage
//!      (`POST /containers/carried-rekey-stages`), streams 5 chunks (`64*4 + 1`) via
//!      `PUT /containers/carried-rekey-stages/{id}/chunks`, and promotes atomically
//!      via `POST /containers/{target}/rekey` with `carriedRekeyStageId`.
//!   3. All 257 carried rekey acknowledgements verify cryptographically.
//!   4. Bob independently verifies rotated `target` (KEK epoch 2 + epoch-1 history)
//!      and a leaf across its 4 carried intermediates against live `@tearleads/api`.

#![allow(clippy::unwrap_used, clippy::expect_used, unreachable_pub)]

use tearleads_core::canonical::StringSet;
use tearleads_engine::sync::mutations::MAX_ROTATION_CONTAINER_REKEYS;
use tearleads_engine::sync::mutations::workflows::rekey_container;

use super::harness::{LiveClient, NOW_ISO, ProvisionData};

const FULL_CHAIN_COUNT: usize = 63;
const FULL_CHAIN_LEN: usize = 4;
const TAIL_CHAIN_LEN: usize = 5;

pub fn run_staged_carried_rekeys_exceeding_inline_cap_scenario(provision: &ProvisionData) {
    let expected_carried_count = FULL_CHAIN_COUNT * FULL_CHAIN_LEN + TAIL_CHAIN_LEN;
    assert!(
        expected_carried_count > MAX_ROTATION_CONTAINER_REKEYS,
        "test must exceed inline carry cap {MAX_ROTATION_CONTAINER_REKEYS}"
    );

    let mut alice = LiveClient::boot(
        "s8-alice",
        provision,
        &provision.alice,
        0,
        &provision.alice.organization_id,
        801,
    );
    let mut bob = LiveClient::boot(
        "s8-bob",
        provision,
        &provision.bob,
        0,
        &provision.alice.organization_id,
        802,
    );

    let root_proj = alice
        .verify_container_projection(&provision.alice.root_container_id)
        .projection;
    let target_created = alice.create_child_container(root_proj);
    let target_id = target_created.ack.container.head.container_id.clone();

    // Share `target` with Bob first so Bob can verify `target` directly and every
    // descendant chain below builds on `target`'s epoch-2 projection.
    alice.share_container_with_user(
        &target_id,
        target_created.writer_projection,
        &provision.bob.user_id,
        "read",
    );
    let target_proj = alice.verify_container_projection(&target_id).projection;

    let mut expected_carried_ids = StringSet::new();
    let mut sample_leaf_id = String::new();
    let mut sample_deepest_carried_id = String::new();

    for (chain_idx, intermediate_count) in std::iter::repeat_n(FULL_CHAIN_LEN, FULL_CHAIN_COUNT)
        .chain(std::iter::once(TAIL_CHAIN_LEN))
        .enumerate()
    {
        let mut parent_proj = target_proj.clone();
        let mut last_intermediate_id = String::new();
        for _ in 0..intermediate_count {
            let created = alice.create_child_container(parent_proj);
            let cid = created.ack.container.head.container_id.clone();
            let _ = expected_carried_ids.insert(cid.clone());
            last_intermediate_id = cid;
            parent_proj = created.writer_projection;
        }
        let leaf = alice.create_child_container(parent_proj);
        let leaf_id = leaf.ack.container.head.container_id.clone();
        alice.share_container_with_user(
            &leaf_id,
            leaf.writer_projection,
            &provision.bob.user_id,
            "read",
        );
        if chain_idx == 0 {
            sample_leaf_id = leaf_id;
            sample_deepest_carried_id = last_intermediate_id;
        }
    }
    assert_eq!(expected_carried_ids.len(), expected_carried_count);

    // Bob verifies `target` at KEK epoch 1 before Alice's staged rotation.
    let bob_before = {
        let mut client = bob.engine.http_client(&mut bob.http, &bob.clock).unwrap();
        bob.executor
            .verify_and_unwrap_container(
                bob.store.db_mut(),
                &mut client,
                &bob.crypto,
                bob.engine.held_citations_mut(),
                tearleads_engine::sync::ContainerUnwrapRequest::new(&target_id, &NOW_ISO),
            )
            .expect("Bob verifies target before staged rekey")
    };

    // Rekey `target`: server requires all 257 intermediates -> staged 5-chunk upload + promote!
    let fresh_target = alice.verify_container_projection(&target_id).projection;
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
            tearleads_engine::sync::mutations::ContainerProjectionWire::from_wire(&fresh_target),
            None,
            &ctx,
            &mut known,
        )
        .expect("rekey target carrying 257 staged descendants");
        *alice.executor.known_container_keks_mut() = known;
        out
    };

    assert_eq!(rotated.ack.carried_rekeys.len(), expected_carried_count);
    let acked_ids: StringSet = rotated
        .ack
        .carried_rekeys
        .iter()
        .map(|ack| ack.head.container_id.clone())
        .collect();
    assert_eq!(
        acked_ids, expected_carried_ids,
        "every carried intermediate must be acknowledged in the promoted rotation"
    );
    for ack in &rotated.ack.carried_rekeys {
        assert_eq!(ack.head.manifest_epoch, 2);
        assert_eq!(ack.container_kek.container_key_epoch, 2);
    }

    // Bob verifies rotated `target` + KEK history log and unwraps the 4-intermediate leaf chain.
    let bob_after = {
        let mut client = bob.engine.http_client(&mut bob.http, &bob.clock).unwrap();
        bob.executor
            .verify_and_unwrap_container(
                bob.store.db_mut(),
                &mut client,
                &bob.crypto,
                bob.engine.held_citations_mut(),
                tearleads_engine::sync::ContainerUnwrapRequest::with_history(&target_id, &NOW_ISO),
            )
            .expect("Bob verifies rotated target + KEK log")
    };
    assert_eq!(*bob_after.leaf_kek, *rotated.container_kek);
    assert_eq!(bob_after.leaf_key_epoch_id, rotated.container_key_epoch_id);
    assert!(
        bob.executor
            .known_container_keks()
            .contains_key(&bob_before.leaf_key_epoch_id),
        "Bob must retain epoch-1 KEK alongside epoch-2 KEK after staged rotation"
    );

    let bob_leaf = bob.verify_container_projection(&sample_leaf_id);
    let expected_deepest_hash = rotated
        .ack
        .carried_rekeys
        .iter()
        .find(|ack| ack.head.container_id == sample_deepest_carried_id)
        .expect("deepest carried intermediate ack")
        .head
        .manifest_hash
        .as_str();
    let leaf_path = bob_leaf.projection["path"]
        .as_array()
        .expect("leaf projection path");
    assert_eq!(
        leaf_path.len(),
        1 + 1 + FULL_CHAIN_LEN + 1,
        "leaf path must span root + target + {FULL_CHAIN_LEN} carried intermediates + leaf"
    );
    let parent_entry = &leaf_path[leaf_path.len() - 2];
    assert_eq!(
        parent_entry["state"]["containerId"].as_str(),
        Some(sample_deepest_carried_id.as_str())
    );
    assert_eq!(
        parent_entry["manifestHash"].as_str(),
        Some(expected_deepest_hash),
        "Bob's verified deep leaf must cite the promoted epoch-2 carried parent manifest"
    );
}
