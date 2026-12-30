//! Regression tests for group-membership downgrade before folder rekey: a
//! server 403 on either `DocumentSync` or `AttachmentSync` refreshes cached
//! write-granting group policies when no direct write grant covers the author.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::HttpRequest;
use tearleads_client::repos::attachments::list_pending_attachments;
use tearleads_client::repos::documents::{
    DocumentSyncFailure, WRITE_ACCESS_DENIED_REFUSAL_CODE, get_document,
};
use tearleads_core::canonical::StringMap;

use crate::admin::group_commit::GroupCommitChange;
use crate::admin::tests::admin_group_commit_fixtures::{ADMINS, ORG as GRP_ORG, Organization};
use crate::blobs::{MemoryBlobStore, PureRustBulkCrypto};
use crate::sync::tests::sync_container_query_helpers::{
    encode_document_query_response, share_container_to,
};
use crate::sync::tests::sync_container_test_helpers::{
    DynamicMockHttp, SplitMixRng, authed_mock_client, make_root_plan, signer_keys_for, status_resp,
};
use crate::test_support::TestRng;

use crate::sync::SyncError;
use crate::sync::keys::content_key_signer_fixture::{
    BundleSpec, DOC, SIGNED_AT, content_key_bundle, document_projection, link_document,
};
use crate::sync::keys::content_key_signer_folder::FIRST_KEY;
use crate::sync::mutations::ContainerShareRecipient;
use crate::sync::proj::projections_wire::HeldProjectionCitations;
use crate::sync::runner::executor::DefaultSyncLaneExecutor;
use crate::sync::steps::attach::step_attach::AttachmentSyncStepMachine;
use crate::sync::steps::attach::step_attach_refused_tests::{
    CLOCK, replace_loro_slots, seed_unfailed_pending_attachment,
};
use crate::sync::steps::doc::step_doc::DocumentSyncStepMachine;
use crate::sync::steps::doc::step_doc_refused_fixtures::{
    answer_sync, carries_an_edit, multi_linked_note,
};
use crate::sync::steps::doc::step_doc_refused_group_tests::{
    GroupReply, LOCAL, policies_served, run_attachment_group_pass,
};
use crate::sync::steps::repair::step_recipient_refresh_fixtures::{
    Folder, group_of, policy_answer,
};
use crate::sync::steps::repair::step_repair_stale_tests::lane_of;
use crate::sync::steps::step_http::{
    run_step_machine_blocking, run_step_machine_blocking_with_blobs,
};
use crate::sync::steps::step_machine_repair_tests::{
    seed_queued_doc, seed_typed_places_from_projection,
};
use crate::sync::trust::served_organization_tests::{DOCUMENT, document_in};

struct GroupRemovalWorld {
    org: Organization,
    after: StringMap<Value>,
    note: Value,
    lane: DefaultSyncLaneExecutor,
    blobs: MemoryBlobStore,
}

fn warmed_group_removal_world(via_attach: bool, removed: bool) -> GroupRemovalWorld {
    let (mut org, mut later) = (Organization::new(), Organization::new());
    for site in [&mut org, &mut later] {
        let add = site.bob.addition();
        let c = site.author("add-bob", ADMINS, &add).unwrap();
        site.apply(&c);
    }
    if removed {
        let rem = GroupCommitChange::RemoveUser {
            user_id: later.bob.id.to_owned(),
        };
        let c = later.author("rm-bob", ADMINS, &rem).unwrap();
        later.apply(&c);
    }
    let (before, after) = (policies_served(&mut org), policies_served(&mut later));
    let admins = group_of(&mut org, ADMINS);
    let (alice, bob) = (org.alice.actor(), org.bob.actor());
    let folder = Folder::new(
        &alice,
        &ContainerShareRecipient::User {
            target: &bob.target,
            access_level: "read",
        },
        "ctr-rm-grp",
    )
    .current;
    let (folder, _) = share_container_to(
        &mut SplitMixRng(71),
        &folder,
        &alice,
        &ContainerShareRecipient::Group {
            policy: &admins,
            access_level: "write",
        },
        SIGNED_AT,
    );
    let note = document_in(&alice, &folder);
    seed_queued_doc(
        &mut org.storage,
        LOCAL,
        DOCUMENT,
        "11111111-2222-4333-8444-5555555555d0",
    );
    seed_typed_places_from_projection(&mut org.storage, "documents", LOCAL, &note);
    let mut blobs = MemoryBlobStore::new();
    let mut lane = lane_of(&bob);
    for (identity, key) in signer_keys_for(&[&alice, &bob]) {
        lane.register_trusted_signer_key(identity, key).unwrap();
    }
    // Warm cached projection + ADMINS policy (with Bob still a member).
    let (warm, _, _) = run_attachment_group_pass(
        &mut lane,
        &mut org.storage,
        &note,
        &before,
        GroupReply::Current,
        true,
    );
    warm.unwrap();
    if via_attach {
        replace_loro_slots(
            &mut org.storage,
            LOCAL,
            &[("slot-own", b"own"), ("slot-remote", b"remote")],
        );
        seed_unfailed_pending_attachment(&mut org.storage, &mut blobs, LOCAL, "slot-own", b"own");
        seed_typed_places_from_projection(&mut org.storage, "documents", LOCAL, &note);
    }
    GroupRemovalWorld {
        org,
        after,
        note,
        lane,
        blobs,
    }
}

pub(in crate::sync) fn run_doc_or_attach_step(
    lane: &mut DefaultSyncLaneExecutor,
    storage: &mut tearleads_sqlite::NativeSqliteConnection,
    blobs: &mut MemoryBlobStore,
    http: &mut dyn tearleads_client::ports::HttpPort,
    local_id: &str,
    doc_id: &str,
    via_attach: bool,
) -> Result<(), SyncError> {
    let mut client = authed_mock_client(http, &CLOCK);
    let mut rng = SplitMixRng(0x6900);
    let mut held = HeldProjectionCitations::default();
    if via_attach {
        let mut m = AttachmentSyncStepMachine::new(local_id, doc_id);
        run_step_machine_blocking_with_blobs(
            lane,
            storage,
            blobs,
            &mut client,
            &PureRustBulkCrypto,
            &mut rng,
            &mut held,
            SIGNED_AT,
            |d, i| m.step(d, i),
        )
    } else {
        let mut m = DocumentSyncStepMachine::new("documents", local_id, doc_id);
        run_step_machine_blocking(
            lane,
            storage,
            &mut client,
            &PureRustBulkCrypto,
            &mut rng,
            &mut held,
            SIGNED_AT,
            |d, i| m.step(d, i),
        )
    }
}

fn run_refused_group_removal_pass(
    w: &mut GroupRemovalWorld,
    via_attach: bool,
) -> (Result<(), SyncError>, usize, usize, usize) {
    let (mut refusals, mut group_reads, mut reads) = (0usize, 0usize, 0usize);
    let mut http = DynamicMockHttp::new(|req: &HttpRequest| {
        if req.url.ends_with("/documents/writer-projections/query") {
            return encode_document_query_response(&w.note);
        }
        if req.url.contains("/principals/") {
            group_reads += usize::from(req.url.contains(ADMINS));
            return policy_answer(&w.after, req).unwrap();
        }
        if req.url.ends_with("/sync") {
            let body: Value = serde_json::from_slice(&req.body).unwrap();
            if carries_an_edit(&body) {
                refusals += 1;
            } else {
                reads += 1;
            }
            return answer_sync(DOCUMENT, &body, None, true);
        }
        if req.url.ends_with("/blobs/stages/multipart") {
            refusals += 1;
            return status_resp(
                403,
                &json!({ "code": "write_access_denied", "error": "Forbidden" }),
            );
        }
        if req.url.ends_with("/attachments") {
            reads += 1;
            return status_resp(200, &json!({ "attachments": [] }));
        }
        status_resp(404, &json!({ "error": "not found" }))
    });
    let res = run_doc_or_attach_step(
        &mut w.lane,
        &mut w.org.storage,
        &mut w.blobs,
        &mut http,
        LOCAL,
        DOCUMENT,
        via_attach,
    );
    drop(http);
    (res, refusals, group_reads, reads)
}

#[test]
fn group_removal_403_refreshes_group_policy_before_folder_rekey() {
    for (via_attach, removed) in [(false, true), (false, false), (true, true), (true, false)] {
        let mut w = warmed_group_removal_world(via_attach, removed);
        let (res, refusals, group_reads, reads) =
            run_refused_group_removal_pass(&mut w, via_attach);
        assert_eq!(refusals, 1, "via_attach={via_attach} removed={removed}");
        assert!(
            group_reads >= 1,
            "via_attach={via_attach} removed={removed}"
        );
        assert!(reads >= 1, "via_attach={via_attach} removed={removed}");
        let failure = get_document(&mut w.org.storage, "documents", LOCAL)
            .unwrap()
            .unwrap()
            .sync_failure;
        if removed {
            res.unwrap();
            assert!(failure.is_write_access_denied());
        } else {
            assert!(matches!(
                res, Err(SyncError::HttpStatus(http)) if http.status == 403));
            assert_eq!(failure, DocumentSyncFailure::None);
        }
    }
}

/// On a multi-linked note, a downgrade can cause `/attachment-bindings` to
/// return `409 attachment_access_state_stale` or `409 attachment_document_changed`
/// before returning 403; the refreshed read-only projection intentionally omits
/// unshared `linkedContainerPublicPaths`. `AttachmentSync` must re-check
/// `may_write` before building wrap targets, store `write_access_denied`, and
/// hydrate remote attachments instead of failing with a missing-head protocol error.
#[test]
fn attachment_409_refresh_after_multi_linked_downgrade_records_refusal_and_hydrates() {
    for conflict_code in [
        "attachment_access_state_stale",
        "attachment_document_changed",
    ] {
        let (mut note, _, _, _, served_write, served_read, _) = multi_linked_note();
        let mut blobs = MemoryBlobStore::new();
        let local_id = note.device.local_id;
        replace_loro_slots(
            &mut note.device.storage,
            local_id,
            &[("slot-own", b"own"), ("slot-remote", b"remote")],
        );
        seed_unfailed_pending_attachment(
            &mut note.device.storage,
            &mut blobs,
            local_id,
            "slot-own",
            b"own",
        );
        seed_typed_places_from_projection(
            &mut note.device.storage,
            "documents",
            local_id,
            &served_write,
        );
        let (mut proj_reads, mut bind_posts, mut attach_lists) = (0usize, 0usize, 0usize);
        let mut http = DynamicMockHttp::new(|req: &HttpRequest| {
            if req.url.ends_with("/documents/writer-projections/query") {
                let served = if proj_reads == 0 {
                    &served_write
                } else {
                    &served_read
                };
                proj_reads += 1;
                return encode_document_query_response(served);
            }
            if req.url.ends_with("/blobs/stages/multipart") {
                let body: Value = serde_json::from_slice(&req.body).unwrap();
                return status_resp(
                    200,
                    &json!({
                        "stageId": "stage-409",
                        "uploadId": "upload-409",
                        "organizationId": body["organizationId"],
                        "byteLength": body["byteLength"],
                        "sha256": body["sha256"],
                        "completed": true,
                        "expiresAt": SIGNED_AT,
                        "uploadedParts": [],
                        "partUploads": [],
                    }),
                );
            }
            if req.url.ends_with("/attachment-bindings") {
                bind_posts += 1;
                return status_resp(409, &json!({ "code": conflict_code, "error": "stale" }));
            }
            if req.url.ends_with("/sync") {
                let body: Value = serde_json::from_slice(&req.body).unwrap();
                return answer_sync(DOC, &body, None, false);
            }
            if req.url.ends_with(&format!("/documents/{DOC}/attachments")) {
                attach_lists += 1;
                return status_resp(200, &json!({ "attachments": [] }));
            }
            status_resp(404, &json!({ "error": "not found" }))
        });
        let res = run_doc_or_attach_step(
            &mut note.device.exec,
            &mut note.device.storage,
            &mut blobs,
            &mut http,
            local_id,
            DOC,
            true,
        );
        drop(http);
        res.unwrap();
        assert_eq!(bind_posts, 1, "{conflict_code}");
        assert!(proj_reads >= 2, "{conflict_code}");
        assert!(attach_lists >= 1, "{conflict_code}");
        assert_eq!(
            note.stored_reason().as_deref(),
            Some(WRITE_ACCESS_DENIED_REFUSAL_CODE),
            "{conflict_code}"
        );
        assert_eq!(
            list_pending_attachments(&mut note.device.storage, local_id)
                .unwrap()
                .len(),
            1,
            "{conflict_code}"
        );
    }
}

fn build_incomplete_multi_linked_proj(w: &GroupRemovalWorld) -> Value {
    let alice = w.org.alice.actor();
    let shared = w.note["authorizingContainerPaths"][0].clone();
    let mut rng = SplitMixRng(0x7777);
    let private =
        make_root_plan(&mut TestRng(77), GRP_ORG, "ctr-private", &alice).writer_projection;
    let d1 = link_document(&mut rng, &shared, &alice, &FIRST_KEY, None);
    let d2 = link_document(&mut rng, &private, &alice, &FIRST_KEY, Some(&d1));
    let spec = BundleSpec {
        signer: &alice,
        epoch: 1,
        key: &FIRST_KEY,
        opening: &[&shared, &private],
        targets: &[&shared, &private],
    };
    let bundle = content_key_bundle(&mut rng, &d2, &spec);
    let mut proj = document_projection(&d2, &[&shared, &private], &[&shared, &private], &bundle);
    proj["authorizingContainerPaths"] = json!([shared]);
    proj["linkedContainerPublicPaths"] = json!([]);
    proj
}

/// On a multi-linked document with an unshared private folder, removing Bob
/// from a write-granting group before folder rekey causes the server to omit
/// `linkedContainerPublicPaths` while Bob's cached group policy still grants
/// write. Both `DocumentSync` and `AttachmentSync` must refresh write groups
/// before building wrap targets: removal stores `write_access_denied` and
/// pulls/hydrates, while a dishonest omission when Bob is still in the group
/// still fails closed with `SyncError::Protocol`.
#[test]
fn multi_linked_group_removal_refreshes_groups_for_doc_and_attach() {
    for (via_attach, removed) in [(false, true), (false, false), (true, true), (true, false)] {
        let mut w = warmed_group_removal_world(via_attach, removed);
        let read_proj = build_incomplete_multi_linked_proj(&w);
        seed_queued_doc(
            &mut w.org.storage,
            LOCAL,
            DOC,
            "11111111-2222-4333-8444-5555555555e1",
        );
        if via_attach {
            replace_loro_slots(
                &mut w.org.storage,
                LOCAL,
                &[("slot-own", b"own"), ("slot-remote", b"remote")],
            );
            seed_unfailed_pending_attachment(
                &mut w.org.storage,
                &mut w.blobs,
                LOCAL,
                "slot-own",
                b"own",
            );
        }
        seed_typed_places_from_projection(&mut w.org.storage, "documents", LOCAL, &read_proj);
        let (mut group_reads, mut reads) = (0usize, 0usize);
        let mut http = DynamicMockHttp::new(|req: &HttpRequest| {
            if req.url.ends_with("/documents/writer-projections/query") {
                return encode_document_query_response(&read_proj);
            }
            if req.url.contains("/principals/") {
                group_reads += usize::from(req.url.contains(ADMINS));
                return policy_answer(&w.after, req).unwrap();
            }
            if req.url.ends_with("/sync") {
                let body: Value = serde_json::from_slice(&req.body).unwrap();
                reads += usize::from(!carries_an_edit(&body));
                return answer_sync(DOC, &body, None, false);
            }
            if req.url.ends_with(&format!("/documents/{DOC}/attachments")) {
                reads += 1;
                return status_resp(200, &json!({ "attachments": [] }));
            }
            status_resp(404, &json!({ "error": "not found" }))
        });
        let res = run_doc_or_attach_step(
            &mut w.lane,
            &mut w.org.storage,
            &mut w.blobs,
            &mut http,
            LOCAL,
            DOC,
            via_attach,
        );
        drop(http);
        assert!(
            group_reads >= 1,
            "via_attach={via_attach} removed={removed}"
        );
        let failure = get_document(&mut w.org.storage, "documents", LOCAL)
            .unwrap()
            .unwrap()
            .sync_failure;
        if removed {
            res.unwrap();
            assert!(reads >= 1, "via_attach={via_attach}");
            assert!(failure.is_write_access_denied(), "via_attach={via_attach}");
        } else {
            assert!(
                matches!(res, Err(SyncError::Protocol(_))),
                "via_attach={via_attach}: {res:?}"
            );
            assert_eq!(failure, DocumentSyncFailure::None);
        }
    }
}
