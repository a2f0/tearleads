//! Bob is named in a folder as a reader, and a group gives "write". Whether he is in
//! the group decides about his waiting edit, and the folder does not say it.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{HttpRequest, HttpResponse};
use tearleads_client::repos::documents::{
    DocumentSyncFailure, WRITE_ACCESS_DENIED_REFUSAL_CODE, get_document,
};
use tearleads_client::repos::history::list_queued_history_updates;
use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_core::canonical::StringMap;

use super::SyncError;
use super::document_link_set_authority::groups_without_author;
use super::mutations::ContainerShareRecipient;
use super::projections_wire::HeldProjectionCitations;
use super::served_organization_tests::{DOCUMENT, document_in};
use super::step_attach::AttachmentSyncStepMachine;
use super::step_doc::DocumentSyncStepMachine;
use super::step_doc_refused_fixtures::{
    answer_sync, carries_an_edit, seed_refused_pending_attachment,
};
use super::step_http::run_step_machine_blocking;
use super::step_machine_repair_tests::seed_queued_doc;
use super::step_recipient_refresh_fixtures::{CLOCK, Folder, group_of, policy_answer};
use super::step_repair_stale_tests::lane_of;
use crate::admin_group_commit_fixtures::{ADMINS, ORG, Organization, SIGNED_AT};
use crate::blobs::PureRustBulkCrypto;
use crate::sync_container_query_helpers::{encode_document_query_response, share_container_to};
use crate::sync_container_test_helpers::{
    DynamicMockHttp, SplitMixRng, authed_mock_client, signer_keys_for, status_resp,
};

pub(super) const LOCAL: &str = "local-doc";
const EDIT_ID: &str = "11111111-2222-4333-8444-5555555555c0";

pub(super) fn policies_served(org: &mut Organization) -> StringMap<Value> {
    let policies = [("organization", ORG), ("group", ADMINS)];
    StringMap::from(policies.map(|(kind, id)| (id.to_owned(), org.served(kind, id))))
}

/// Bob's device, and the note as the server has it.
pub(super) struct World {
    pub(super) org: Organization,
    /// What the server says of the groups when the device reads the note, and later.
    pub(super) before: StringMap<Value>,
    pub(super) now: StringMap<Value>,
    pub(super) note: Value,
}

/// What became of Bob's edit.
struct Outcome {
    result: Result<(), SyncError>,
    sent: usize,
    /// How often the note was read without sending anything.
    pulls: usize,
    group_reads: usize,
    queued: usize,
    reason: Option<String>,
    incidents: usize,
}

/// The group is without Bob, unless he `joins` it after his device has read it.
/// Adding Bob to `ADMINS` wraps the existing group key epoch without re-signing
/// the folder.
pub(super) fn world(joins: bool) -> World {
    let (mut org, mut elsewhere) = (Organization::new(), Organization::new());
    if joins {
        let addition = elsewhere.bob.addition();
        let commit = elsewhere.author("add-bob", ADMINS, &addition).unwrap();
        elsewhere.apply(&commit);
    }
    let admins = group_of(&mut org, ADMINS);
    let (before, now) = (policies_served(&mut org), policies_served(&mut elsewhere));

    let (alice, bob) = (org.alice.actor(), org.bob.actor());
    let by_name = ContainerShareRecipient::User {
        target: &bob.target,
        access_level: "read",
    };
    let by_group = ContainerShareRecipient::Group {
        policy: &admins,
        access_level: "write",
    };
    let folder = Folder::new(&alice, &by_name, "ctr-team").current;
    let rng = &mut SplitMixRng(63);
    let (folder, _) = share_container_to(rng, &folder, &alice, &by_group, SIGNED_AT);
    seed_queued_doc(&mut org.storage, LOCAL, DOCUMENT, EDIT_ID);
    World {
        note: document_in(&alice, &folder),
        org,
        before,
        now,
    }
}

/// What the server returns when Bob asks for `TEAM` a second time.
#[derive(Clone, Copy)]
pub(super) enum GroupReply {
    Current,
    Status(u16),
    TwoFactor,
    Malformed,
    Forged,
}

fn forge_policy_response(
    mut resp: tearleads_client::ports::HttpResponse,
) -> tearleads_client::ports::HttpResponse {
    let mut body: Value = serde_json::from_slice(&resp.body).unwrap();
    let sig = body["currentState"]["signature"].as_str().unwrap();
    let bad = if let Some(rest) = sig.strip_prefix('A') {
        format!("B{rest}")
    } else {
        format!("A{}", &sig[1..])
    };
    body["currentState"]["signature"] = json!(bad);
    resp.body = serde_json::to_vec(&body).unwrap();
    resp
}

fn run_doc_or_attach(
    lane: &mut super::executor::DefaultSyncLaneExecutor,
    db: &mut tearleads_sqlite::NativeSqliteConnection,
    http: &mut dyn tearleads_client::ports::HttpPort,
    via_attach: bool,
) -> Result<(), SyncError> {
    let mut client = authed_mock_client(http, &CLOCK);
    let mut rng = SplitMixRng(0xED17);
    let mut held = HeldProjectionCitations::default();
    if via_attach {
        let mut attach = AttachmentSyncStepMachine::new(LOCAL, DOCUMENT);
        run_step_machine_blocking(
            lane,
            db,
            &mut client,
            &PureRustBulkCrypto,
            &mut rng,
            &mut held,
            SIGNED_AT,
            |deps, incoming| attach.step(deps, incoming),
        )
    } else {
        let mut doc = DocumentSyncStepMachine::new("documents", LOCAL, DOCUMENT);
        run_step_machine_blocking(
            lane,
            db,
            &mut client,
            &PureRustBulkCrypto,
            &mut rng,
            &mut held,
            SIGNED_AT,
            |deps, incoming| doc.step(deps, incoming),
        )
        .map(drop)
    }
}

/// Bob's device syncs the note. It reads the team without him first, and then
/// asks for it again. When `after_403` is true, the first projection still grants
/// Bob direct `"write"`, his push gets 403, and the re-read switches to `note`.
fn sync_of_bob(joins: bool, reply: GroupReply, after_403: bool) -> Outcome {
    let World {
        mut org,
        before,
        now,
        note,
    } = world(joins);
    let (alice, bob) = (org.alice.actor(), org.bob.actor());
    let initial_note = if after_403 {
        let direct_write = ContainerShareRecipient::User {
            target: &bob.target,
            access_level: "write",
        };
        let folder = Folder::new(&alice, &direct_write, "ctr-team").current;
        document_in(&alice, &folder)
    } else {
        note.clone()
    };
    let db = &mut org.storage;
    let mut lane = lane_of(&bob);
    for (identity, key) in signer_keys_for(&[&alice, &bob]) {
        lane.register_trusted_signer_key(identity, key).unwrap();
    }
    let (mut reads, mut sent, mut pulls, mut group_reads) = (0, 0, 0, 0);
    let mut http = DynamicMockHttp::new(|request: &HttpRequest| {
        if request.url.ends_with("/documents/writer-projections/query") {
            reads += 1;
            let served = if reads == 1 { &initial_note } else { &note };
            return encode_document_query_response(served);
        }
        if request.url.contains("/principals/") {
            if reads < 2 {
                return policy_answer(&before, request).unwrap();
            }
            group_reads += usize::from(request.url.contains(ADMINS));
            return answer_group_reply(&now, reply, request);
        }
        if request.url.ends_with("/sync") {
            let body: Value = serde_json::from_slice(&request.body).unwrap();
            let has_edit = carries_an_edit(&body);
            sent += usize::from(has_edit);
            pulls += usize::from(!has_edit);
            return answer_sync(DOCUMENT, &body, None, after_403);
        }
        status_resp(404, &json!({ "error": "not found" }))
    });
    let result = run_doc_or_attach(&mut lane, db, &mut http, false);
    drop(http);
    let stored = get_document(db, "documents", LOCAL).unwrap().unwrap();
    Outcome {
        result,
        sent,
        pulls,
        group_reads,
        queued: list_queued_history_updates(db, "documents", LOCAL)
            .unwrap()
            .len(),
        reason: match stored.sync_failure {
            DocumentSyncFailure::Failed { code, .. } => code,
            _ => None,
        },
        incidents: list_security_incidents(db, 8).unwrap().len(),
    }
}

#[test]
fn an_edit_is_kept_back_once_the_group_is_known_not_to_have_its_author() {
    let outcome = sync_of_bob(false, GroupReply::Current, false);
    outcome.result.unwrap();
    assert_eq!((outcome.sent, outcome.queued), (0, 1));
    assert_eq!((outcome.pulls, outcome.group_reads), (1, 1));
    assert_eq!(
        outcome.reason.as_deref(),
        Some(WRITE_ACCESS_DENIED_REFUSAL_CODE)
    );
    assert_eq!(outcome.incidents, 0);
}

/// The folder is not signed again when somebody joins the group.
#[test]
fn an_edit_is_sent_once_its_author_has_joined_a_group_that_may_write() {
    let outcome = sync_of_bob(true, GroupReply::Current, false);
    outcome.result.unwrap();
    assert_eq!((outcome.sent, outcome.queued), (1, 0));
    assert_eq!(outcome.group_reads, 1);
    assert_eq!(outcome.reason, None);
}

/// Bob may have joined the group for all that his device knows. So he is not asked
/// to discard his edit, and newer text arrives all the same.
#[test]
fn a_group_that_cannot_be_read_leaves_the_reason_open() {
    for status in [403, 404, 429, 503] {
        let outcome = sync_of_bob(true, GroupReply::Status(status), false);
        let case = format!("{status}: {:?}", outcome.result);
        assert!(outcome.result.is_err(), "{case}");
        assert_eq!((outcome.sent, outcome.queued), (0, 1), "{case}");
        assert_eq!((outcome.pulls, outcome.group_reads), (1, 1), "{case}");
        assert_eq!(outcome.reason, None, "{case}");
        assert_eq!(outcome.incidents, 0, "{case}");
    }
}

/// A forged, malformed, unauthorized, or 2FA-challenged group policy read must
/// abort immediately, never pull from the server, and never hide behind a 403.
#[test]
fn non_retryable_group_policy_errors_stop_the_pass_without_pulling() {
    for after_403 in [false, true] {
        let forged = sync_of_bob(true, GroupReply::Forged, after_403);
        let case = format!("forged after_403={after_403}: {:?}", forged.result);
        assert!(matches!(forged.result, Err(SyncError::Keying(_))), "{case}");
        assert_eq!((forged.pulls, forged.queued), (0, 1), "{case}");
        assert_eq!(forged.reason, None, "{case}");
        assert!(forged.incidents >= 1, "{case}");

        let malformed = sync_of_bob(true, GroupReply::Malformed, after_403);
        let case = format!("malformed after_403={after_403}: {:?}", malformed.result);
        assert!(
            matches!(malformed.result, Err(SyncError::Protocol(_))),
            "{case}"
        );
        assert_eq!((malformed.pulls, malformed.queued), (0, 1), "{case}");
        assert_eq!(malformed.reason, None, "{case}");

        let two_factor = sync_of_bob(true, GroupReply::TwoFactor, after_403);
        let case = format!("2fa after_403={after_403}: {:?}", two_factor.result);
        assert!(
            matches!(
                two_factor.result,
                Err(SyncError::HttpStatus { status: 403, code: Some(ref code), .. })
                    if code == "organization_two_factor_required"
            ),
            "{case}"
        );
        assert_eq!((two_factor.pulls, two_factor.queued), (0, 1), "{case}");
        assert_eq!(two_factor.reason, None, "{case}");

        let unauth = sync_of_bob(true, GroupReply::Status(401), after_403);
        let case = format!("401 after_403={after_403}: {:?}", unauth.result);
        assert!(
            matches!(
                unauth.result,
                Err(SyncError::HttpStatus { status: 401, .. })
            ),
            "{case}"
        );
        assert_eq!((unauth.pulls, unauth.queued), (0, 1), "{case}");
        assert_eq!(unauth.reason, None, "{case}");
    }
}

/// Without its state, a group looks as if Bob were not in it. So it has to be read
/// before that counts.
#[test]
fn a_group_that_was_never_read_is_asked_for() {
    let World { org, note, .. } = world(true);
    let folders = note["authorizingContainerPaths"].as_array().unwrap();
    let lane = lane_of(&org.bob.actor());
    assert!(lane.group_policies().is_empty());
    let asked = groups_without_author(&lane, folders.iter(), ORG).groups;
    let ids: Vec<&str> = asked
        .iter()
        .map(|group| group.head.principal_id.as_str())
        .collect();
    assert_eq!(ids, [ADMINS]);
}

fn answer_group_reply(
    policies: &StringMap<Value>,
    reply: GroupReply,
    request: &HttpRequest,
) -> HttpResponse {
    match reply {
        GroupReply::Status(status) => status_resp(status, &json!({ "error": "no" })),
        GroupReply::TwoFactor => status_resp(
            403,
            &json!({ "code": "organization_two_factor_required", "error": "2fa" }),
        ),
        GroupReply::Malformed => status_resp(200, &json!({})),
        GroupReply::Current => policy_answer(policies, request).unwrap(),
        GroupReply::Forged => {
            let resp = policy_answer(policies, request).unwrap();
            if request.url.contains(ADMINS) {
                forge_policy_response(resp)
            } else {
                resp
            }
        }
    }
}

pub(super) fn run_attachment_group_pass(
    lane: &mut super::executor::DefaultSyncLaneExecutor,
    db: &mut tearleads_sqlite::NativeSqliteConnection,
    note: &Value,
    policies: &StringMap<Value>,
    reply: GroupReply,
    via_attach: bool,
) -> (Result<(), SyncError>, usize, usize) {
    let (mut group_reads, mut attach_list_reads) = (0usize, 0usize);
    let mut http = DynamicMockHttp::new(|request: &HttpRequest| {
        if request.url.ends_with("/documents/writer-projections/query") {
            return encode_document_query_response(note);
        }
        if request.url.contains("/principals/") {
            group_reads += usize::from(request.url.contains(ADMINS));
            return answer_group_reply(policies, reply, request);
        }
        if request.url.ends_with("/sync") {
            let body: Value = serde_json::from_slice(&request.body).unwrap();
            return answer_sync(DOCUMENT, &body, None, false);
        }
        if request.url.ends_with("/attachments") {
            attach_list_reads += 1;
            return status_resp(200, &json!([]));
        }
        status_resp(404, &json!({ "error": "not found" }))
    });
    let res = run_doc_or_attach(lane, db, &mut http, via_attach);
    drop(http);
    (res, group_reads, attach_list_reads)
}

fn warmed_attachment_world(
    joins: bool,
    slot_id: &str,
) -> (World, super::executor::DefaultSyncLaneExecutor) {
    let mut w = world(joins);
    let (alice, bob) = (w.org.alice.actor(), w.org.bob.actor());
    seed_refused_pending_attachment(&mut w.org.storage, "documents", LOCAL, slot_id);
    let mut lane = lane_of(&bob);
    for (identity, key) in signer_keys_for(&[&alice, &bob]) {
        lane.register_trusted_signer_key(identity, key).unwrap();
    }
    let (warmup, _, _) = run_attachment_group_pass(
        &mut lane,
        &mut w.org.storage,
        &w.note,
        &w.before,
        GroupReply::Current,
        false,
    );
    warmup.unwrap();
    assert!(
        get_document(&mut w.org.storage, "documents", LOCAL)
            .unwrap()
            .unwrap()
            .sync_failure
            .is_write_access_denied()
    );
    (w, lane)
}

/// An attachment-only refused note (zero queued text edits, 1 waiting file) whose
/// folder manifest did not change stays read-only while Bob is outside the group,
/// and recovers once he joins — through both `DocumentSync` (clearing
/// `write_access_denied`) and `AttachmentSync` (refreshing the group and entering
/// the upload phase instead of `ReadOnly`).
#[test]
fn an_attachment_only_note_recovers_once_its_author_joins_a_write_group() {
    for (joins, via_attach) in [(false, true), (true, false), (true, true)] {
        let (mut w, mut lane) = warmed_attachment_world(joins, "slot-grp");
        let (res, group_reads, attach_list_reads) = run_attachment_group_pass(
            &mut lane,
            &mut w.org.storage,
            &w.note,
            &w.now,
            GroupReply::Current,
            via_attach,
        );
        res.unwrap();
        assert!(group_reads >= 1, "group policy was not refreshed");
        if via_attach {
            // `UploadPendingAttachmentsStep` queries `GET /attachments` only when
            // `outgoing == Send`; `ReadOnly` skips uploads when no slots exist.
            assert_eq!(
                attach_list_reads,
                usize::from(joins),
                "joins={joins} via_attach={via_attach}"
            );
        } else {
            assert_eq!(
                get_document(&mut w.org.storage, "documents", LOCAL)
                    .unwrap()
                    .unwrap()
                    .sync_failure,
                DocumentSyncFailure::None
            );
        }
    }
}

/// Group-policy refresh errors during `AttachmentSync` must never strand pending
/// uploads by returning `Ok(())`: transient HTTP failures defer and return `Err`
/// after hydration, while forged/auth/2FA errors abort immediately.
#[test]
fn attachment_sync_group_refresh_errors_propagate_retryable_and_forged() {
    for reply in [
        GroupReply::Status(503),
        GroupReply::Status(401),
        GroupReply::TwoFactor,
        GroupReply::Forged,
    ] {
        let (mut w, mut lane) = warmed_attachment_world(true, "slot-err");
        let (res, group_reads, attach_list_reads) =
            run_attachment_group_pass(&mut lane, &mut w.org.storage, &w.note, &w.now, reply, true);
        assert!(group_reads >= 1);
        assert_eq!(attach_list_reads, 0);
        match reply {
            GroupReply::Status(503) => assert!(matches!(
                res,
                Err(SyncError::HttpStatus { status: 503, .. })
            )),
            GroupReply::Status(401) => assert!(matches!(
                res,
                Err(SyncError::HttpStatus { status: 401, .. })
            )),
            GroupReply::TwoFactor => assert!(matches!(
                res,
                Err(SyncError::HttpStatus { status: 403, code: Some(ref c), .. })
                    if c == "organization_two_factor_required"
            )),
            GroupReply::Forged => {
                assert!(matches!(res, Err(SyncError::Keying(_))));
                assert_ne!(
                    list_security_incidents(&mut w.org.storage, 8)
                        .unwrap()
                        .len(),
                    0
                );
            }
            _ => unreachable!(),
        }
    }
}
