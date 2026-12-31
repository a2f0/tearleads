//! A note is put into a folder or taken out of one, and its other folder is shared with
//! a group. Bob is removed from the group after the note was read.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::cell::Cell;

use serde_json::{Value, json};
use tearleads_client::ports::{HttpRequest, HttpResponse};

use crate::admin::tests::admin_group_commit_fixtures::SIGNED_AT;
use crate::blobs::PureRustBulkCrypto;
use crate::sync::tests::sync_container_query_helpers::{
    encode_container_query_response, encode_document_query_response, share_container_to,
};
use crate::sync::tests::sync_container_stale_projection_helpers::{folder_in, rekeyed};
use crate::sync::tests::sync_container_test_helpers::{
    DynamicMockHttp, RecordedRequest, SplitMixRng, authed_mock_client,
};
use crate::sync::tests::sync_transport_tests::json_resp;
use crate::test_support::TestRng;

use super::server_fixture::Server;
use crate::sync::SyncError;
use crate::sync::documents::document_link_set::{DocumentLinkSetOp, mutate_document_link_set};
use crate::sync::keys::content_key_signer_fixture::{DOC, document_made_in};
use crate::sync::mutations::{ContainerShareRecipient, rebase_container_writer_projection};
use crate::sync::proj::projections_wire::HeldProjectionCitations;
use crate::sync::steps::repair::step_recipient_refresh_fixtures::{
    AFTER, BEFORE, CLOCK, Team, policy_answer,
};
use crate::sync::steps::step_machine_repair_tests::seed_typed_places_from_projection;

const ABOVE: &str = "ctr-above";
const BELOW: &str = "ctr-below";
const NOTE_READ: &str = "/documents/writer-projections/query";
const FOLDER_READ: &str = "/containers/writer-projections/query";

/// Changes whether the note is in `below`. `groups` says at which state the server has
/// the group, and `answer` gets everything else.
fn relink(
    team: &mut Team,
    op: DocumentLinkSetOp,
    below: &Value,
    groups: &Cell<usize>,
    mut answer: impl FnMut(&HttpRequest) -> HttpResponse,
) -> (Vec<RecordedRequest>, Result<(), SyncError>) {
    let (lane, db, served) = (&mut team.lane, &mut team.here.storage, &team.served);
    seed_typed_places_from_projection(db, "documents", "note-1", below);
    let mut http = DynamicMockHttp::new(|request: &HttpRequest| {
        policy_answer(&served[groups.get()], request).unwrap_or_else(|| answer(request))
    });
    let mut client = authed_mock_client(&mut http, &CLOCK);
    let mut rng = SplitMixRng(0x6209);
    let mut held = HeldProjectionCitations::default();
    let mut ports = crate::sync::MutationPorts::new(
        lane,
        db,
        &mut client,
        &PureRustBulkCrypto,
        &mut rng,
        &mut held,
    );
    let result = mutate_document_link_set(&mut ports, DOC, BELOW, op, SIGNED_AT);
    (http.requests, result.map(drop))
}

fn count(requests: &[RecordedRequest], route: &str) -> usize {
    let asked = requests.iter().filter(|it| it.url.ends_with(route));
    asked.count()
}

/// The folder below is read next. It names the one above with the key that this got
/// when Bob was removed.
fn relink_after_a_removal(op: DocumentLinkSetOp) {
    let mut team = Team::new();
    let above = team.folder_shared_with(BEFORE, ABOVE).current;
    let below = folder_in(&mut TestRng(97), &above, BELOW, &team.alice);
    let above_now = team.renewed(&above);
    let below_now = rebase_container_writer_projection(&below, &above_now).unwrap();
    let below_now = rekeyed(&below_now, &team.alice);
    let folders = if op == DocumentLinkSetOp::Unlink {
        2
    } else {
        1
    };
    let made_in = &[&above, &below][..folders];
    let current = &[&above_now, &below_now][..folders];
    let [first, second] = [made_in, current].map(|at| document_made_in(&team.alice, made_in, at));

    let state = Cell::new(BEFORE);
    let (requests, result) = relink(&mut team, op, &below_now, &state, |request| {
        if request.url.ends_with(FOLDER_READ) {
            state.set(AFTER);
            encode_container_query_response(&[&below_now])
        } else if request.url.ends_with(NOTE_READ) {
            let is_first = state.get() == BEFORE;
            encode_document_query_response(if is_first { &first } else { &second })
        } else {
            json_resp(200, &json!({ "attachments": [] }))
        }
    });
    assert!(result.is_ok(), "{result:?}");
    assert_eq!(count(&requests, NOTE_READ), 2);
    assert_eq!(count(&requests, "link"), 1);
}

#[test]
fn an_unlink_reads_the_note_again_once_the_group_of_its_other_folder_has_a_new_key() {
    relink_after_a_removal(DocumentLinkSetOp::Unlink);
}

#[test]
fn a_link_reads_the_note_again_once_the_group_of_its_other_folder_has_a_new_key() {
    relink_after_a_removal(DocumentLinkSetOp::Link);
}

/// Only the folder below names the group without Bob. So the link itself has to renew
/// the one above it, which the note is in.
#[test]
fn a_link_reads_the_note_again_once_it_has_renewed_the_folder_of_the_note() {
    let mut team = Team::new();
    let above = team.folder_shared_with(BEFORE, ABOVE).current;
    let below = folder_in(&mut TestRng(97), &above, BELOW, &team.alice);
    let recipient = ContainerShareRecipient::Group {
        policy: &team.states[AFTER],
        access_level: "write",
    };
    let (rng, alice) = (&mut SplitMixRng(98), &team.alice);
    let (below, _) = share_container_to(rng, &below, alice, &recipient, SIGNED_AT);
    let note = document_made_in(alice, &[&above], &[&above]);

    let server = Server::of(&[&above, &below], Some(&note));
    let (op, state) = (DocumentLinkSetOp::Link, Cell::new(AFTER));
    let (requests, result) = relink(&mut team, op, &below, &state, |it| server.answer(it));
    assert!(result.is_ok(), "{result:?}");
    assert_eq!(count(&requests, &format!("/{ABOVE}/rekey")), 1);
    assert_eq!(count(&requests, NOTE_READ), 2);
    assert_eq!(count(&requests, "link"), 1);
}
