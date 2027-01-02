//! Scenario 7 for the live-API parity suite (`#3898`):
//! - Tree: `outer` -> `inner` -> `leaf` -> `note`.
//! - Alice shares `outer` with Bob at `"read"`, then grants Bob direct `"write"`
//!   on `inner` (leaving `leaf` and `note` untouched on the server), and finally
//!   revokes Bob's direct grant on `inner` so Bob retains `"read"` through `outer`
//!   and `inner` drops out of the root lane with no tombstone.
//! - Verifies that running ONLY a root crawl (no child or document lane re-crawl)
//!   propagates both the upgrade and the root-membership-only downgrade across
//!   `inner -> leaf -> note`, clears `inner.root_lane_member`, and works with the
//!   real `@tearleads/api` + `PGlite` `idsOnly: true` endpoint when the
//!   watermarked `"root"` lane returns zero rows.

#![allow(clippy::unwrap_used, clippy::expect_used, unreachable_pub)]

use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::containers::get_container;
use tearleads_client::repos::documents::get_document;
use tearleads_client::repos::watermarks::{ContainerSyncLane, get_container_sync_watermark};
use tearleads_engine::sync::mutations::SyncLanePorts;
use tearleads_engine::sync::mutations::workflows::revoke_container;

use super::harness::{APP_KIND, LiveClient, NOW_ISO, ProvisionData};

fn create_subfolder(alice: &mut LiveClient, parent_id: &str) -> String {
    let parent_proj = alice.verify_container_projection(parent_id).projection;
    alice
        .create_child_container(parent_proj)
        .ack
        .container
        .head
        .container_id
}

fn share_with_bob(alice: &mut LiveClient, bob_id: &str, container_id: &str, access_level: &str) {
    let proj = alice.verify_container_projection(container_id).projection;
    alice.share_container_with_user(container_id, proj, bob_id, access_level);
}

fn assert_bob_subtree_levels(
    bob: &mut LiveClient,
    inner_id: &str,
    leaf_id: &str,
    local_doc_id: &str,
    expected: &str,
    expected_inner_root_member: bool,
) {
    let inner = get_container(bob.store.db_mut(), inner_id)
        .unwrap()
        .expect("inner folder stored");
    assert_eq!(
        inner.effective_access_level, expected,
        "inner effective_access_level mismatch"
    );
    assert_eq!(
        inner.root_lane_member, expected_inner_root_member,
        "inner root_lane_member mismatch"
    );
    assert_eq!(
        get_container(bob.store.db_mut(), leaf_id)
            .unwrap()
            .expect("leaf folder stored")
            .effective_access_level,
        expected,
        "leaf effective_access_level mismatch"
    );
    assert_eq!(
        get_document(bob.store.db_mut(), APP_KIND, local_doc_id)
            .unwrap()
            .expect("note stored")
            .effective_access_level,
        expected,
        "note effective_access_level mismatch"
    );
}

fn overwrite_local_levels_for_ids_only_probe(
    bob: &mut LiveClient,
    inner_id: &str,
    leaf_id: &str,
    local_doc_id: &str,
    stale_level: &str,
) {
    let db = bob.store.db_mut();
    for cid in [inner_id, leaf_id] {
        let _ = db
            .exec(&SqlQuery {
                sql: r#"UPDATE "containers" SET effective_access_level = ?1 WHERE id = ?2"#
                    .to_owned(),
                bindings: vec![
                    SqlValue::Text(stale_level.to_owned()),
                    SqlValue::Text(cid.to_owned()),
                ],
            })
            .unwrap();
        let _ = db
            .exec(&SqlQuery {
                sql: r#"UPDATE "container_signed_places"
                        SET effective_access_level = ?1, listed_access_level = NULL
                        WHERE id = ?2"#
                    .to_owned(),
                bindings: vec![
                    SqlValue::Text(stale_level.to_owned()),
                    SqlValue::Text(cid.to_owned()),
                ],
            })
            .unwrap();
    }
    let _ = db
        .exec(&SqlQuery {
            sql: r#"UPDATE "documents" SET effective_access_level = ?1
                    WHERE app_kind = ?2 AND local_id = ?3"#
                .to_owned(),
            bindings: vec![
                SqlValue::Text(stale_level.to_owned()),
                SqlValue::Text(APP_KIND.to_owned()),
                SqlValue::Text(local_doc_id.to_owned()),
            ],
        })
        .unwrap();
}

pub fn run_catchup_access_propagation_below_root_scenario(provision: &ProvisionData) {
    let mut alice = LiveClient::boot(
        "s7-alice",
        provision,
        &provision.alice,
        0,
        &provision.alice.organization_id,
        9001,
    );
    let mut bob = LiveClient::boot(
        "s7-bob",
        provision,
        &provision.bob,
        0,
        &provision.alice.organization_id,
        9101,
    );
    alice.connect_realtime_and_crawl();
    bob.connect_realtime_and_crawl();

    // 1. Alice builds outer -> inner -> leaf -> note and shares `outer` with Bob at `read`.
    let outer_id = create_subfolder(&mut alice, &provision.alice.root_container_id);
    let inner_id = create_subfolder(&mut alice, &outer_id);
    let leaf_id = create_subfolder(&mut alice, &inner_id);
    let (alice_local_id, note_id) = alice.create_synced_note(
        &leaf_id,
        "local-s7",
        "Subfolder Note\nInitial text from Alice",
    );

    share_with_bob(&mut alice, &provision.bob.user_id, &outer_id, "read");

    // 2. Bob hydrates outer -> inner -> leaf -> note at `read`.
    bob.engine.request_container_crawl(None);
    bob.drain_sync();
    bob.engine.request_container_crawl(Some(outer_id.clone()));
    bob.drain_sync();
    bob.engine.request_container_crawl(Some(inner_id.clone()));
    bob.drain_sync();
    bob.engine.request_document_lane_crawl(leaf_id.clone());
    bob.drain_sync();

    let bob_local_id = bob.find_local_id(&note_id);
    assert_eq!(
        get_container(bob.store.db_mut(), &outer_id)
            .unwrap()
            .unwrap()
            .effective_access_level,
        "read"
    );
    assert_bob_subtree_levels(&mut bob, &inner_id, &leaf_id, &bob_local_id, "read", false);
    assert!(
        get_container_sync_watermark(bob.store.db_mut(), &ContainerSyncLane::Parent(None))
            .unwrap()
            .is_some(),
        "Bob must hold a saved root watermark before warm catch-up"
    );

    // 3. Alice grants Bob direct `write` on `inner` (`leaf` and `note` are untouched).
    //    Bob runs ONLY a root crawl and observes `write` propagated across inner -> leaf -> note.
    share_with_bob(&mut alice, &provision.bob.user_id, &inner_id, "write");
    bob.engine.request_container_crawl(None);
    bob.drain_sync();
    assert_eq!(
        get_container(bob.store.db_mut(), &outer_id)
            .unwrap()
            .unwrap()
            .effective_access_level,
        "read"
    );
    assert_bob_subtree_levels(&mut bob, &inner_id, &leaf_id, &bob_local_id, "write", true);

    // 4. Prove Bob can push an edit to `note` and Alice converges on it.
    let _ = bob.queue_note_edit(
        &bob_local_id,
        &note_id,
        "Subfolder Note\nEdited by Bob after root access upgrade",
        None,
    );
    bob.drain_sync();
    alice
        .engine
        .request_document_sync(alice_local_id.clone(), note_id);
    alice.drain_sync();
    let (alice_text, _) = alice.read_note_text_and_title(&alice_local_id);
    assert!(
        alice_text.contains("Edited by Bob after root access upgrade"),
        "Alice must observe Bob's synced note edit, got: {alice_text}"
    );

    // 5. Pure `idsOnly` upgrade check against real `@tearleads/api` + PGlite:
    //    Bob's saved root watermark is ALREADY past `inner`'s updated_at, so watermarked
    //    `root` returns zero items; ONLY the paired `root:membership` (`idsOnly: true`)
    //    lane returns `inner = write` and propagates it across inner -> leaf -> note.
    overwrite_local_levels_for_ids_only_probe(&mut bob, &inner_id, &leaf_id, &bob_local_id, "read");
    bob.engine.request_container_crawl(None);
    bob.drain_sync();
    assert_bob_subtree_levels(&mut bob, &inner_id, &leaf_id, &bob_local_id, "write", true);

    // 6. Genuine zero-tombstone downgrade: Alice revokes Bob's direct `write` grant on
    //    `inner`. Bob retains `read` via `outer`, so `inner` drops out of the root lane
    //    with NO tombstone. Running ONLY a root crawl reconciles `inner` out of root
    //    membership (`root_lane_member = false`) and derives `read` across inner -> leaf -> note!
    {
        let proj = alice.verify_container_projection(&inner_id).projection;
        let mut client = alice
            .engine
            .http_client(&mut alice.http, &alice.clock)
            .unwrap();
        let ctx = alice.executor.mutation_context(&NOW_ISO);
        let mut known = alice.executor.known_container_keks().clone();
        let mut lane = SyncLanePorts::new(
            alice.store.db_mut(),
            &mut client,
            &alice.crypto,
            &mut alice.rng,
            alice.engine.held_citations_mut(),
        );
        let _ = revoke_container(
            &mut lane,
            tearleads_engine::sync::mutations::ContainerProjectionWire::from_wire(&proj),
            "user",
            &provision.bob.user_id,
            &ctx,
            &mut known,
        )
        .expect("revoke Bob direct write grant on inner");
        *alice.executor.known_container_keks_mut() = known;
    }
    bob.engine.request_container_crawl(None);
    bob.drain_sync();
    assert_bob_subtree_levels(&mut bob, &inner_id, &leaf_id, &bob_local_id, "read", false);
}
