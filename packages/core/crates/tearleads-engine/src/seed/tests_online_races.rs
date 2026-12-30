#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

//! Regression tests for online seed attachment races (`seedUncachedAttachment`,
//! `seedBusyDocument`, `seedAttachmentRace`, `seedOfflineRemoval`, and remote
//! binding short-circuiting in `collect_held_attachment_slots`).

use std::cell::RefCell;

use serde_json::json;
use tearleads_client::ports::HttpRequest;
use tearleads_core::canonical::StringMap;

use crate::blobs::{BlobStorePort, MemoryBlobStore};
use crate::crdt::derive_peer_id;
use crate::crdt::document_shape::{
    DocumentAttachment, RawFieldValue, add_document_attachments,
    list_document_attachments as list_loro_attachments, read_raw_structured_fields,
    remove_document_attachments, write_structured_fields,
};
use crate::sync::projections_wire::HeldProjectionCitations;
use crate::sync::tail_settlement::reconstruct_document_from_storage;
use crate::sync::tests::sync_container_stale_projection_helpers::rekeyed;
use crate::sync::tests::sync_container_test_helpers::{
    DynamicMockHttp, UserActor, authed_mock_client, make_root_plan, status_resp,
};
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db, seed_container};

use super::deterministic::{derive_stable_document_id, seed_local_id};
use super::spec::load_continuity_assets;
use super::tests_doc_recovery::run_recovery_online;
use super::tests_online_race_harness::{
    RaceMockServer, build_signed_peer_update, count_pending_rows, handle_race_mock_http,
};
use super::tests_online_resume::build_mini_online_source;

#[test]
fn remote_binding_skip_avoids_staging_and_download_on_ephemeral_rerun() {
    let dir = TempTestDir::new("seed-remote-binding-skip");
    let mut rng = TestRng(201);
    let clock = FixedClock(1_775_001_600_000);
    let alice = UserActor::new(&mut rng, "org-1", "user-alice", "dev-alice");
    let root = make_root_plan(&mut rng, "org-1", "ctr-root", &alice);
    let signing_key = [71_u8; 32];
    let srv = RefCell::new(RaceMockServer::new(root.writer_projection.clone()));
    let mut http = DynamicMockHttp::new(|req: &HttpRequest| handle_race_mock_http(req, &srv));
    let mut client = authed_mock_client(&mut http, &clock);
    let mut source = build_mini_online_source();
    let mut held = HeldProjectionCitations::default();

    let mut db1 = open_chacha_db(&dir, "d1.db", 202);
    let mut blobs1 = MemoryBlobStore::new();
    seed_container(&mut db1, "ctr-root", "org-1", None, true);
    let r1 = run_recovery_online(
        &mut db1,
        &mut blobs1,
        &mut client,
        &mut rng,
        &clock,
        &mut source,
        &mut held,
        &alice,
        &root.writer_projection,
        &signing_key,
    )
    .unwrap();
    assert_eq!(r1.attachments_uploaded, 1);

    // Run 2 on a fresh ephemeral DB hits 409 recovery; server reports the
    // active remote binding via GET /documents/{id}/attachments and refuses
    // downloads with 503. Seeder skips staging, binding, and downloading.
    srv.borrow_mut().force_409_existing = true;
    let stages_before = srv.borrow().blob_stages;
    let binds_before = srv.borrow().bind_posts;
    let mut db2 = open_chacha_db(&dir, "d2.db", 203);
    let mut blobs2 = MemoryBlobStore::new();
    seed_container(&mut db2, "ctr-root", "org-1", None, true);
    let r2 = run_recovery_online(
        &mut db2,
        &mut blobs2,
        &mut client,
        &mut rng,
        &clock,
        &mut source,
        &mut held,
        &alice,
        &root.writer_projection,
        &signing_key,
    )
    .unwrap();
    assert_eq!(r2.documents_skipped_existing, 4);
    assert_eq!(r2.attachments_uploaded, 0);
    assert_eq!(srv.borrow().blob_stages, stages_before);
    assert_eq!(srv.borrow().bind_posts, binds_before);
    assert_eq!(srv.borrow().downloads, 0);
}

#[test]
fn bind_refusal_pulls_unrelated_peer_edit_and_retries_bind_without_restaging() {
    let dir = TempTestDir::new("seed-busy-doc");
    let mut rng = TestRng(211);
    let clock = FixedClock(1_775_001_600_000);
    let alice = UserActor::new(&mut rng, "org-1", "user-alice", "dev-alice");
    let root = make_root_plan(&mut rng, "org-1", "ctr-root", &alice);
    let signing_key = [72_u8; 32];
    let mut source = build_mini_online_source();
    let assets = load_continuity_assets(&mut source).unwrap();
    let file_local =
        seed_local_id(&signing_key, "ctr-root", &assets.dataset_sha256, "file/0").unwrap();
    let file_doc_id = derive_stable_document_id(&file_local);

    let srv = RefCell::new(RaceMockServer::new(root.writer_projection.clone()));
    let mut http = DynamicMockHttp::new(|req: &HttpRequest| handle_race_mock_http(req, &srv));
    let mut client = authed_mock_client(&mut http, &clock);
    let mut held = HeldProjectionCitations::default();
    let mut db1 = open_chacha_db(&dir, "d1.db", 212);
    let mut blobs1 = MemoryBlobStore::new();
    seed_container(&mut db1, "ctr-root", "org-1", None, true);
    let _ = run_recovery_online(
        &mut db1,
        &mut blobs1,
        &mut client,
        &mut rng,
        &clock,
        &mut source,
        &mut held,
        &alice,
        &root.writer_projection,
        &signing_key,
    )
    .unwrap();

    let peer_upd = {
        let st = srv.borrow();
        build_signed_peer_update(
            &mut rng,
            &alice,
            &root.container_key_epoch_id,
            &root.container_kek,
            &file_doc_id,
            &st.doc_projections[&file_doc_id],
            &st.stored_updates[&file_doc_id],
            |doc| {
                let fields = StringMap::from([(
                    "title".to_owned(),
                    Some("Receipt (Peer Annotated)".to_owned()),
                )]);
                write_structured_fields(doc, &fields).unwrap();
            },
        )
    };
    {
        let mut st = srv.borrow_mut();
        st.remote_attachments.clear();
        st.force_409_existing = true;
        st.blob_stages = 0;
        st.bind_posts = 0;
        st.refuse_first_bind_with_peer_update = Some((file_doc_id, peer_upd));
    }

    let mut db2 = open_chacha_db(&dir, "d2.db", 213);
    let mut blobs2 = MemoryBlobStore::new();
    seed_container(&mut db2, "ctr-root", "org-1", None, true);
    let r2 = run_recovery_online(
        &mut db2,
        &mut blobs2,
        &mut client,
        &mut rng,
        &clock,
        &mut source,
        &mut held,
        &alice,
        &root.writer_projection,
        &signing_key,
    )
    .unwrap();
    assert_eq!(r2.attachments_uploaded, 1);
    assert_eq!(srv.borrow().blob_stages, 1);
    assert_eq!(srv.borrow().bind_posts, 2);
    assert_eq!(count_pending_rows(&mut db2), 0);
    let recon = reconstruct_document_from_storage(
        &mut db2,
        "documents",
        &file_local,
        derive_peer_id(file_local.as_bytes()),
    )
    .unwrap();
    assert_eq!(
        read_raw_structured_fields(&recon.doc).get("title"),
        Some(&RawFieldValue::String(
            "Receipt (Peer Annotated)".to_owned()
        ))
    );
}

/// The server says that the container has changed. What it then sends is either
/// that container with a new key or another one with its id.
#[test]
fn stale_access_retries_the_bind_only_for_the_container_already_verified() {
    for (same, refusals, seed) in [(true, 1, 221), (true, 9, 222), (false, 1, 223)] {
        let dir = TempTestDir::new("seed-stale-access");
        let mut rng = TestRng(seed);
        let clock = FixedClock(1_775_001_600_000);
        let alice = UserActor::new(&mut rng, "org-1", "user-alice", "dev-alice");
        let root = make_root_plan(&mut rng, "org-1", "ctr-root", &alice);
        let other = make_root_plan(&mut rng, "org-1", "ctr-root", &alice);
        let next = if same {
            rekeyed(&root.writer_projection, &alice)
        } else {
            other.writer_projection
        };
        let next_key = next["containerKeks"][0]["containerKeyEpochId"].clone();
        let sent_after = RefCell::new(String::new());
        let srv = RefCell::new(RaceMockServer::new(root.writer_projection.clone()));
        let mut http = DynamicMockHttp::new(|req: &HttpRequest| {
            if req.url.ends_with("/attachment-bindings") && srv.borrow().bind_posts < refusals {
                let mut st = srv.borrow_mut();
                st.bind_posts += 1;
                st.projections.insert("ctr-root".to_owned(), next.clone());
                let code = "attachment_access_state_stale";
                return status_resp(409, &json!({ "code": code, "error": "changed" }));
            }
            if srv.borrow().bind_posts > 0 {
                sent_after
                    .borrow_mut()
                    .push_str(&String::from_utf8_lossy(&req.body));
            }
            handle_race_mock_http(req, &srv)
        });
        let mut db = open_chacha_db(&dir, "d.db", 223);
        seed_container(&mut db, "ctr-root", "org-1", None, true);
        let seeded = run_recovery_online(
            &mut db,
            &mut MemoryBlobStore::new(),
            &mut authed_mock_client(&mut http, &clock),
            &mut rng,
            &clock,
            &mut build_mini_online_source(),
            &mut HeldProjectionCitations::default(),
            &alice,
            &root.writer_projection,
            &[73_u8; 32],
        );
        assert_eq!(srv.borrow().blob_stages, 1);
        if refusals > 1 {
            let exhausted = seeded.unwrap_err().to_string();
            assert!(exhausted.contains("stale retries exhausted"), "{exhausted}");
            assert_eq!(srv.borrow().bind_posts, 4);
            continue;
        }
        if same {
            assert_eq!(seeded.unwrap().attachments_uploaded, 1);
            assert_eq!(srv.borrow().bind_posts, 2);
            // Neither the bind nor a later document uses the replaced key.
            let sent = sent_after.borrow();
            assert!(sent.contains(next_key.as_str().unwrap()));
            assert!(!sent.contains(&root.container_key_epoch_id));
        } else {
            let refused = seeded.unwrap_err().to_string();
            assert!(refused.contains("checkpoint"), "{refused}");
            assert_eq!(srv.borrow().bind_posts, 1);
        }
        assert_eq!(count_pending_rows(&mut db), 0);
    }
}

#[test]
fn bind_refusal_abandons_on_peer_slot_removal_or_rename_and_skips_offline_removal() {
    for mode in ["remove_in_flight", "rename_in_flight", "offline_removed"] {
        run_abandon_race_mode(mode);
    }
}

fn run_abandon_race_mode(mode: &str) {
    let dir = TempTestDir::new(&format!("seed-race-{mode}"));
    let mut rng = TestRng(221);
    let clock = FixedClock(1_775_001_600_000);
    let alice = UserActor::new(&mut rng, "org-1", "user-alice", "dev-alice");
    let root = make_root_plan(&mut rng, "org-1", "ctr-root", &alice);
    let signing_key = [73_u8; 32];
    let mut source = build_mini_online_source();
    let assets = load_continuity_assets(&mut source).unwrap();
    let file_local =
        seed_local_id(&signing_key, "ctr-root", &assets.dataset_sha256, "file/0").unwrap();
    let file_doc_id = derive_stable_document_id(&file_local);

    let srv = RefCell::new(RaceMockServer::new(root.writer_projection.clone()));
    let mut http = DynamicMockHttp::new(|req: &HttpRequest| handle_race_mock_http(req, &srv));
    let mut client = authed_mock_client(&mut http, &clock);
    let mut held = HeldProjectionCitations::default();
    let mut db1 = open_chacha_db(&dir, "d1.db", 222);
    let mut blobs1 = MemoryBlobStore::new();
    seed_container(&mut db1, "ctr-root", "org-1", None, true);
    let _ = run_recovery_online(
        &mut db1,
        &mut blobs1,
        &mut client,
        &mut rng,
        &clock,
        &mut source,
        &mut held,
        &alice,
        &root.writer_projection,
        &signing_key,
    )
    .unwrap();

    let mut slot_id = String::new();
    let peer_upd = {
        let st = srv.borrow();
        build_signed_peer_update(
            &mut rng,
            &alice,
            &root.container_key_epoch_id,
            &root.container_kek,
            &file_doc_id,
            &st.doc_projections[&file_doc_id],
            &st.stored_updates[&file_doc_id],
            |doc| {
                let mut att = list_loro_attachments(doc).remove(0);
                slot_id.clone_from(&att.slot_id);
                if mode == "rename_in_flight" {
                    att.name = "renamed-by-user.pdf".to_owned();
                    add_document_attachments(doc, &[DocumentAttachment { ..att }]).unwrap();
                } else {
                    remove_document_attachments(doc, &[slot_id.as_str()]).unwrap();
                }
            },
        )
    };
    {
        let mut st = srv.borrow_mut();
        st.remote_attachments.clear();
        st.force_409_existing = true;
        st.blob_stages = 0;
        st.bind_posts = 0;
        if mode == "offline_removed" {
            st.stored_updates
                .entry(file_doc_id)
                .or_default()
                .push(peer_upd);
        } else {
            st.refuse_first_bind_with_peer_update = Some((file_doc_id, peer_upd));
        }
    }

    let mut db2 = open_chacha_db(&dir, "d2.db", 223);
    let mut blobs2 = MemoryBlobStore::new();
    seed_container(&mut db2, "ctr-root", "org-1", None, true);
    let r2 = run_recovery_online(
        &mut db2,
        &mut blobs2,
        &mut client,
        &mut rng,
        &clock,
        &mut source,
        &mut held,
        &alice,
        &root.writer_projection,
        &signing_key,
    )
    .unwrap();
    assert_eq!(r2.attachments_uploaded, 0, "mode={mode}");
    assert_eq!(count_pending_rows(&mut db2), 0, "mode={mode}");
    assert!(
        blobs2
            .read_blob(&format!("pending-{file_local}-{slot_id}"))
            .unwrap()
            .is_none(),
        "mode={mode}"
    );
    if mode == "offline_removed" {
        assert_eq!(srv.borrow().blob_stages, 0);
        assert_eq!(srv.borrow().bind_posts, 0);
    } else {
        assert_eq!(srv.borrow().bind_posts, 1);
    }
}
