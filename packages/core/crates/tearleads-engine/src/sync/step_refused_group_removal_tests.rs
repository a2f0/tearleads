//! Regression tests for group-membership downgrade before folder rekey: a
//! server 403 on either `DocumentSync` or `AttachmentSync` refreshes cached
//! write-granting group policies when no direct write grant covers the author.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::HttpRequest;
use tearleads_client::repos::documents::{DocumentSyncFailure, get_document};
use tearleads_core::canonical::StringMap;

use crate::admin::group_commit::GroupCommitChange;
use crate::admin_group_commit_fixtures::{ADMINS, Organization};
use crate::blobs::{MemoryBlobStore, PureRustBulkCrypto};
use crate::sync_container_query_helpers::{encode_document_query_response, share_container_to};
use crate::sync_container_test_helpers::{
    DynamicMockHttp, SplitMixRng, authed_mock_client, signer_keys_for, status_resp,
};

use super::SyncError;
use super::content_key_signer_fixture::SIGNED_AT;
use super::executor::DefaultSyncLaneExecutor;
use super::mutations::ContainerShareRecipient;
use super::projections_wire::HeldProjectionCitations;
use super::served_organization_tests::{DOCUMENT, document_in};
use super::step_attach::AttachmentSyncStepMachine;
use super::step_attach_refused_tests::{
    CLOCK, replace_loro_slots, seed_unfailed_pending_attachment,
};
use super::step_doc::DocumentSyncStepMachine;
use super::step_doc_refused_fixtures::{answer_sync, carries_an_edit};
use super::step_doc_refused_group_tests::{
    GroupReply, LOCAL, policies_served, run_attachment_group_pass,
};
use super::step_http::{run_step_machine_blocking, run_step_machine_blocking_with_blobs};
use super::step_machine_repair_tests::seed_queued_doc;
use super::step_recipient_refresh_fixtures::{Folder, group_of, policy_answer};
use super::step_repair_stale_tests::lane_of;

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
    }
    GroupRemovalWorld {
        org,
        after,
        note,
        lane,
        blobs,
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
            return status_resp(200, &json!([]));
        }
        status_resp(404, &json!({ "error": "not found" }))
    });
    let mut client = authed_mock_client(&mut http, &CLOCK);
    let mut rng = SplitMixRng(0x6900);
    let mut held = HeldProjectionCitations::default();
    let res = if via_attach {
        let mut m = AttachmentSyncStepMachine::new(LOCAL, DOCUMENT);
        run_step_machine_blocking_with_blobs(
            &mut w.lane,
            &mut w.org.storage,
            &mut w.blobs,
            &mut client,
            &PureRustBulkCrypto,
            &mut rng,
            &mut held,
            SIGNED_AT,
            |d, i| m.step(d, i),
        )
    } else {
        let mut m = DocumentSyncStepMachine::new("documents", LOCAL, DOCUMENT);
        run_step_machine_blocking(
            &mut w.lane,
            &mut w.org.storage,
            &mut client,
            &PureRustBulkCrypto,
            &mut rng,
            &mut held,
            SIGNED_AT,
            |d, i| m.step(d, i),
        )
    };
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
                res,
                Err(SyncError::HttpStatus { status: 403, .. })
            ));
            assert_eq!(failure, DocumentSyncFailure::None);
        }
    }
}
