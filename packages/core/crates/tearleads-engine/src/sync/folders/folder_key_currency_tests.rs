//! Whoever is removed from a folder keeps the key it had. A folder below keeps
//! its own key, which that key opens, until somebody writes there. Nothing new
//! may be encrypted for it before then, whatever the server says of it.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::attachments::list_pending_attachments;
use tearleads_client::repos::history::list_queued_history_updates;
use tearleads_core::hash::sha256_bytes;

use crate::blobs::PureRustBulkCrypto;
use crate::sync::mutations::{
    MoveMode, create_container, move_container, rebase_container_writer_projection,
    rekey_container, revoke_container,
};
use crate::sync::tests::sync_container_query_helpers::share_container_with_writer;
use crate::sync::tests::sync_container_stale_projection_helpers::{NOW, folder_in, opened_with};
use crate::sync::tests::sync_container_test_helpers::{RecordedRequest, SplitMixRng};
use crate::test_support::TestRng;

use super::fixture::{
    DOCUMENT, EVERY_ANSWER, NOTE, Removed, SUB, Served, epoch_id, key_epoch_of, last_kek, served_in,
};
use super::server_fixture::{Lane, Server, sync_the_file};
use crate::sync::attachments::unwrap_blob_content_key_from_targets;
use crate::sync::documents::document_link_set::{DocumentLinkSetOp, mutate_document_link_set};
use crate::sync::hex_lower;
use crate::sync::keys::crypto_kek::derive_container_kek_wrapping_key_pair;
use crate::sync::runner::executor_workflows::DocumentSyncPrefetchOptions;

const QUERY: &str = "/containers/writer-projections/query";
const REKEY_SUB: &str = "/containers/ctr-sub/rekey";

/// The answers for something that exists, and whether this device has the key of
/// `SUB` in memory since before Bob was removed.
const WITH_AND_WITHOUT_THE_KEY: [(Served, bool); 5] = [
    (Served::Honest, false),
    (Served::Honest, true),
    (Served::Relabelled, false),
    (Served::Relabelled, true),
    (Served::WrappedByBob, false),
];

/// How many folder keys in `sent` are wrapped for the key of `SUB` that Bob has.
fn opened_below(case: &Removed, sent: &[RecordedRequest]) -> usize {
    let kek = case.bobs_keys.values().next().unwrap();
    let pair = derive_container_kek_wrapping_key_pair(SUB, kek).unwrap();
    let fingerprint = hex_lower(&sha256_bytes(&pair.public_key));
    opened_with(sent, &[(&pair.secret_key, &fingerprint)])
}

/// That `target` was encrypted for the key that `SUB` has on `server` now.
fn assert_for_the_new_key(case: &Removed, server: &Server, target: &Value) {
    let now = epoch_id(last_kek(&server.folder(&json!(SUB))));
    assert!(!case.bobs_keys.contains_key(&now), "SUB got no new key");
    assert_eq!(target["containerKeyEpochId"], json!(now));
}

#[test]
fn bob_cannot_read_a_new_note() {
    for answer in EVERY_ANSWER {
        let mut case = Removed::new();
        case.write_note(None, SUB);
        let (lane, server) = (case.lane(), Server::of(&[&case.served(answer)], None));
        let sent = case.run(lane, &server, |l| {
            let exec = &mut *l.exec;
            exec.promote_local_document(
                l.db,
                l.client,
                l.rng,
                l.held,
                crate::sync::PromoteLocalDocumentParams::new("documents", NOTE, SUB, NOW),
            )
            .map(drop)
        });
        for note in sent.bodies("/documents") {
            let id = note["event"]["objectId"].as_str().unwrap();
            let update = &note["initialSync"]["outgoingUpdates"][0];
            let read = case.bob_reads(id, &note["contentKeyBundle"], update);
            assert_eq!(read, None, "{answer:?}: Bob reads the note");
        }
        if answer != Served::Honest {
            sent.assert_refused_as_forged("new note");
            continue;
        }
        assert_eq!(sent.steps(), [QUERY, REKEY_SUB, QUERY, "/documents"]);
        let bundle = &sent.bodies("/documents")[0]["contentKeyBundle"];
        assert_for_the_new_key(&case, &server, &bundle["targets"][0]);
    }
}

fn sync_the_note(l: &mut Lane<'_, '_>) -> Result<(), crate::sync::SyncError> {
    let options = DocumentSyncPrefetchOptions::default();
    let mut ports = crate::sync::coordinator::SyncLanePorts::new(
        l.db,
        l.client,
        &PureRustBulkCrypto,
        l.rng,
        l.held,
    );
    l.exec
        .sync_document_with_prefetch(
            &mut ports,
            crate::sync::coordinator::DocumentSyncTarget::new("documents", NOTE, DOCUMENT, NOW),
            options,
        )
        .map(drop)
}

/// Also if the document's own key is outdated, as `SUB` changed since.
#[test]
fn bob_cannot_read_an_edit() {
    for shared_since in [false, true] {
        for (answer, knows_sub) in WITH_AND_WITHOUT_THE_KEY {
            let label = format!("shared since {shared_since}, {answer:?}, knows {knows_sub}");
            let mut case = if shared_since {
                Removed::shared_since()
            } else {
                Removed::new()
            };
            case.write_note(Some(DOCUMENT), SUB);
            let folder = case.served(answer);
            let document = served_in(&case.document_in(&case.made_in), &folder);
            let (lane, server) = (
                case.lane_with(knows_sub),
                Server::of(&[&folder], Some(&document)),
            );
            let sent = case.run(lane, &server, sync_the_note);
            let queued = list_queued_history_updates(&mut case.world.db, "documents", NOTE);
            let present = &document["contentKeyBundle"];
            for push in sent.bodies("/sync") {
                let bundle = push.get("contentKeyBundle").filter(|b| b.is_object());
                for update in push["outgoingUpdates"].as_array().into_iter().flatten() {
                    let read = case.bob_reads(DOCUMENT, bundle.unwrap_or(present), update);
                    assert_eq!(read, None, "{label}: Bob reads the edit");
                }
            }
            if answer != Served::Honest {
                sent.assert_refused_as_forged(&label);
                assert_eq!(queued.unwrap().len(), 1, "{label}: the edit was lost");
                continue;
            }
            sent.result.as_ref().unwrap();
            assert!(queued.unwrap().is_empty(), "{label}: the edit was not sent");
            let push = sent.bodies("/sync");
            let edit = push
                .iter()
                .find(|body| body["outgoingUpdates"][0].is_object())
                .unwrap();
            let bundle = &edit["contentKeyBundle"];
            assert_eq!(key_epoch_of(bundle), 2, "{label}");
            let linked_now = &server.document()["documentManifest"]["manifestHash"];
            let signed_for = &bundle["signedBundle"]["linkSetManifestHash"];
            assert_eq!(signed_for, linked_now, "{label}");
            assert_for_the_new_key(&case, &server, &bundle["targets"][0]);
        }
    }
}

#[test]
fn bob_gets_no_key_of_a_document_that_is_linked() {
    for answer in EVERY_ANSWER {
        let mut case = Removed::new();
        let document = case.document_in(&case.world.other.writer_projection);
        let server = Server::of(&[&case.served(answer)], Some(&document));
        let sent = case.run(case.lane(), &server, |l| {
            let mut ports = crate::sync::MutationPorts::new(
                l.exec,
                l.db,
                l.client,
                &PureRustBulkCrypto,
                l.rng,
                l.held,
            );
            mutate_document_link_set(&mut ports, DOCUMENT, SUB, DocumentLinkSetOp::Link, NOW)
                .map(drop)
        });
        for link in sent.bodies("/link") {
            let opened = case.bob_opens(DOCUMENT, &link["contentKeyBundle"]);
            assert!(opened.is_none(), "{answer:?}: Bob opens the document key");
        }
        if answer != Served::Honest {
            sent.assert_refused_as_forged("link");
            continue;
        }
        sent.result.as_ref().unwrap();
        let targets = &sent.bodies("/link")[0]["contentKeyBundle"]["targets"];
        let for_sub = targets.as_array().unwrap().iter();
        let for_sub = for_sub.clone().find(|target| target["containerId"] == SUB);
        assert_for_the_new_key(&case, &server, for_sub.unwrap());
    }
}

#[test]
fn bob_gets_no_key_of_an_attachment() {
    for (answer, knows_sub) in WITH_AND_WITHOUT_THE_KEY {
        let label = format!("{answer:?}, knows {knows_sub}");
        let mut case = Removed::new();
        case.write_note(Some(DOCUMENT), SUB);
        let folder = case.served(answer);
        let document = served_in(&case.document_in(&case.made_in), &folder);
        let mut blobs = case.attach_file();
        let server = Server::of(&[&folder], Some(&document));
        let lane = case.lane_with(knows_sub);
        let sent = case.run(lane, &server, |l| sync_the_file(l, &mut blobs));
        let pending = list_pending_attachments(&mut case.world.db, NOTE).unwrap();
        assert_eq!(pending.len(), 1, "{label}: the file was lost");
        let mut bodies = sent.requests.iter().filter_map(|req| req.body.as_ref());
        let Some(bound) = bodies.find(|body| body["stagedBlob"].is_object()) else {
            assert_ne!(answer, Served::Honest, "{label}: {:?}", sent.steps());
            sent.assert_refused_as_forged(&label);
            continue;
        };
        let targets = bound["contentKeyBundle"]["targets"].as_array().unwrap();
        let parsed_targets = crate::sync::attachments::parse_blob_wrapped_key_targets(targets);
        let opened = unwrap_blob_content_key_from_targets(
            crate::sync::ids::BlobId::new(bound["body"]["blobId"].as_str().unwrap()),
            1,
            targets[0]["bindingId"].as_str().unwrap(),
            crate::sync::ids::DocumentId::new(DOCUMENT),
            &parsed_targets,
            &case.bobs_keys,
        );
        assert!(opened.is_err(), "{label}: Bob opens the file's key");
        assert_for_the_new_key(&case, &server, &targets[0]);
    }
}

#[test]
fn bob_gets_no_key_of_a_new_folder() {
    for (answer, knows_sub) in WITH_AND_WITHOUT_THE_KEY {
        let mut case = Removed::new();
        let folder = case.served(answer);
        let (lane, server) = (case.lane_with(knows_sub), Server::of(&[&folder], None));
        let sent = case.run(lane, &server, |l| {
            let author = l.exec.author_for_organization("org-1");
            let (ctx, keks) = l.exec.split_mutation_context_with_author_mut(&author, NOW);
            let mut lane = crate::sync::mutations::SyncLanePorts::new(
                l.db,
                l.client,
                &PureRustBulkCrypto,
                l.rng,
                l.held,
            );
            let spec = crate::sync::mutations::CreateContainerSpec {
                container_id: Some("ctr-new"),
                metadata_document_id: Some("meta-new"),
                system_slot: None,
                initial_group_grants: &[],
            };
            create_container(&mut lane, folder.clone(), &spec, &ctx, keks).map(drop)
        });
        let opened = opened_below(&case, &sent.requests);
        assert_eq!(opened, 0, "{answer:?}: Bob opens the new folder's key");
        if answer != Served::Honest {
            sent.assert_refused_as_forged("new folder");
            continue;
        }
        let last = *sent.steps().last().unwrap();
        assert_eq!(last, "/containers/with-metadata-document");
    }
}

/// The worst case: Alice removes Bob from a folder, and the new key that this
/// gives it is wrapped for the folder above, whose old key Bob still has.
#[test]
fn bob_gets_no_new_key_of_the_folder_he_is_removed_from() {
    for op in ["revoke", "rekey", "move"] {
        for answer in EVERY_ANSWER {
            let label = format!("{op}, {answer:?}");
            let mut case = Removed::new();
            let (alice, bob) = (&case.world.alice, &case.world.bob);
            let deep = folder_in(&mut TestRng(92), &case.made_in, "ctr-deep", alice);
            let rng = &mut SplitMixRng(0xDEE9);
            let (deep, _) = share_container_with_writer(rng, &deep, alice, bob, NOW);
            let above = case.served(answer);
            let deep = rebase_container_writer_projection(&deep, &above).unwrap();
            let child = case.world.child_current.clone();
            let (lane, server) = (case.lane(), Server::of(&[&above, &deep, &child], None));
            let sent = case.run(lane, &server, |l| change_key(l, op, &deep, &child, &above));
            let opened = opened_below(&case, &sent.requests);
            assert_eq!(opened, 0, "{label}: Bob opens the new key");
            if answer != Served::Honest {
                sent.assert_refused_as_forged(&label);
                continue;
            }
            let writes: Vec<_> = sent.steps().into_iter().filter(|s| *s != QUERY).collect();
            let changed = if op == "move" {
                "ctr-child"
            } else {
                "ctr-deep"
            };
            assert_eq!(
                writes,
                [REKEY_SUB, &format!("/containers/{changed}/{op}")],
                "{label}"
            );
        }
    }
}

/// Removes Bob from `deep`, or rekeys it, or moves `child` into `above`.
fn change_key(
    l: &mut Lane<'_, '_>,
    op: &str,
    deep: &Value,
    child: &Value,
    above: &Value,
) -> Result<(), crate::sync::SyncError> {
    let aes = &PureRustBulkCrypto;
    let author = l.exec.author_for_organization("org-1");
    let (ctx, keks) = l.exec.split_mutation_context_with_author_mut(&author, NOW);
    let mut lane = crate::sync::mutations::SyncLanePorts::new(l.db, l.client, aes, l.rng, l.held);
    let deep_wire = crate::sync::mutations::ContainerProjectionWire::from_wire(deep);
    match op {
        "revoke" => revoke_container(&mut lane, deep_wire, "user", "bob", &ctx, keks).map(drop),
        "rekey" => rekey_container(&mut lane, deep_wire, None, &ctx, keks).map(drop),
        _ => move_container(
            &mut lane,
            crate::sync::mutations::ContainerProjectionWire::from_wire(child),
            crate::sync::mutations::ContainerProjectionWire::from_wire(above),
            MoveMode::Direct,
            &ctx,
            keks,
        )
        .map(drop),
    }
}
