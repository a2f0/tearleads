//! A move that fails for a reason of its own, above all one into a folder that needs a new
//! key from somebody else. It names its reason, can be cancelled, and lets others go first.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::containers::get_container;
use tearleads_client::repos::documents::list_document_container_links;
use tearleads_core::canonical::StringMap;
use tearleads_engine::sync::mutations::CODE_CONTAINER_MUTATION_STATE_STALE;
use tearleads_proto::engine::v1::{PendingWriteOperationKind, PendingWriteStatus};

use crate::WasmEngineState;
use crate::documents::tests_child_projection_fixtures::{
    build_container_fixture, build_container_fixture_impl, projection_batch,
};
use crate::host_bridge::{HostRng, HostStoragePort};
use crate::remote::tests_mutations::ROOT_ID;
use crate::remote::tests_remote_mutations_fixtures::{
    behind_its_parent, build_doc_create_ack, build_move_ack, served,
};
use crate::sync::intents::tests_intent_replay_extra::upsert_synced_ctr;
use crate::sync::tests_live_sync::{
    CTR_ID, DOC_ID, ORG_ID, RUNTIME_SEED, setup_acknowledged_engine,
};
use crate::sync::tests_live_sync_fixtures::{
    build_doc_projection_for_container, deliver_http_json, find_http_effect, sync_step_json,
};
use crate::test_host::{
    NativeCallbackHost, cancel_container_move_proto, list_pending_writes_proto,
    list_security_incidents_proto,
};

const NOTE: &str = "moved-note";
/// The folder that needs a new key, and the one above it.
const TEAM: &str = "20000000-0000-4000-8000-0000000000b1";
const OFFICE: &str = "20000000-0000-4000-8000-0000000000b2";
const ARCHIVE: &str = "20000000-0000-4000-8000-0000000000b3";
const STUCK: &str = "20000000-0000-4000-8000-0000000000b4";
const OTHER: &str = "20000000-0000-4000-8000-0000000000b5";
const EMPTY: &str = "20000000-0000-4000-8000-0000000000b6";
const REASON: &str = "ancestor_repair_inaccessible";
const NEW_FOLDER: &str = "/containers/with-metadata-document";

/// A device with a few folders and a note, and its server, which refuses every change that
/// has no other status in `answers`.
struct Device {
    host: NativeCallbackHost,
    state: WasmEngineState,
    folders: StringMap<Value>,
    note: Value,
    /// The signed state of each folder before its move.
    states: StringMap<Value>,
    answers: StringMap<u16>,
    sent_texts: usize,
    invalidated: Vec<String>,
}

impl Device {
    fn new() -> Self {
        let (host, mut state, actor) = setup_acknowledged_engine();
        let mut rng = HostRng::new(&host);
        let root = build_container_fixture(&mut rng, ORG_ID, ROOT_ID, &actor);
        let office = build_container_fixture(&mut rng, ORG_ID, OFFICE, &actor);
        let mut inside = |id: &str, parent| {
            build_container_fixture_impl(&mut rng, ORG_ID, id, Some(parent), None, &actor, None)
        };
        let team = inside(TEAM, (OFFICE, &office));
        let owner = (&actor.author, &actor.target, &actor.kem_sk);
        let team = behind_its_parent(&host, &office, &team, owner, &StringMap::new());
        let mut folders = StringMap::from([(TEAM.to_owned(), served(&team))]);
        let mut states = StringMap::new();
        for id in [ARCHIVE, STUCK, OTHER, EMPTY] {
            let folder = inside(id, (ROOT_ID, &root));
            let _ = states.insert(id.to_owned(), folder.bundle["state"].clone());
            let _ = folders.insert(id.to_owned(), projection_batch(ORG_ID, &[&root, &folder]));
        }
        let drafts = inside(CTR_ID, (ROOT_ID, &root));
        let _ = states.insert(CTR_ID.to_owned(), drafts.bundle["state"].clone());
        let _ = folders.insert(
            CTR_ID.to_owned(),
            projection_batch(ORG_ID, &[&root, &drafts]),
        );
        let note = build_doc_projection_for_container(
            &mut rng,
            ORG_ID,
            CTR_ID,
            &drafts,
            Some(&root),
            DOC_ID,
            &actor,
        )
        .projection;

        upsert_synced_ctr(&host, &mut state, ROOT_ID, None, "Root", None);
        for (id, parent, name) in [
            (OFFICE, ROOT_ID, "Office"),
            (TEAM, OFFICE, "Team"),
            (ARCHIVE, ROOT_ID, "Archive"),
            (STUCK, ROOT_ID, "Stuck"),
            (OTHER, ROOT_ID, "Other"),
            (EMPTY, ROOT_ID, "Empty"),
            (CTR_ID, ROOT_ID, "Drafts"),
        ] {
            upsert_synced_ctr(&host, &mut state, id, Some(parent), name, None);
        }
        let mut device = Self {
            host,
            state,
            folders,
            note,
            states,
            answers: StringMap::new(),
            sent_texts: 0,
            invalidated: Vec::new(),
        };
        device.save_note(NOTE, Some(DOC_ID), CTR_ID);
        device
    }

    fn sync_step(&mut self) -> Value {
        sync_step_json(&self.host, &mut self.state)
    }

    fn save_note(&mut self, local_id: &str, document_id: Option<&str>, folder_id: &str) {
        crate::test_host::save_doc_proto(
            &self.host,
            &mut self.state,
            local_id,
            (document_id, Some(folder_id), Some(ORG_ID)),
            (RUNTIME_SEED, "note"),
        );
    }

    fn move_folder(&mut self, id: &str, parent_id: &str) {
        let moved =
            crate::test_host::move_container_proto(&self.host, &mut self.state, id, parent_id)
                .unwrap();
        assert!(moved.intent_enqueued);
        self.host.advance_ms(1);
    }

    fn move_note(&mut self, folder_id: &str) {
        let moved = crate::test_host::relink_document_proto(
            &self.host,
            &mut self.state,
            &crate::test_host::relink_move_req(NOTE, CTR_ID, folder_id),
        )
        .unwrap();
        assert!(moved.intent_enqueued, "{moved:?}");
    }

    fn folders_asked_for(&self, body: &Value) -> Value {
        let asked = body["containerIds"].as_array().unwrap().iter();
        let mut answers = asked.map(|id| self.folders.get(id.as_str().unwrap()).unwrap().clone());
        let mut all = answers.next().unwrap();
        for mut one in answers {
            let results = one["results"].as_array_mut().unwrap();
            all["results"].as_array_mut().unwrap().append(results);
            let bundles = one["bundles"].as_object().unwrap().clone();
            all["bundles"].as_object_mut().unwrap().extend(bundles);
        }
        all
    }

    /// Syncs while no time passes, until nothing more is asked for. Returns the changes that
    /// were asked for, in order.
    fn sync(&mut self) -> Vec<String> {
        let mut changes = Vec::new();
        self.invalidated.clear();
        let mut step = self.sync_step();
        loop {
            for effect in step["effects"].as_array().into_iter().flatten() {
                if effect["type"] == "invalidateSlices" {
                    for slice in effect["sliceKeys"].as_array().into_iter().flatten() {
                        if let Some(key) = slice.as_str() {
                            self.invalidated.push(key.to_owned());
                        }
                    }
                }
            }
            let Some((id, _, url, body)) = find_http_effect(&step) else {
                break;
            };
            let path = url.trim_start_matches("https://api.example");
            let (status, answer) = match path {
                "/containers/writer-projections/query" => (200, self.folders_asked_for(&body)),
                "/documents/writer-projections/query" => (200, self.note.clone()),
                path if path.ends_with("/attachments") => (200, json!({ "attachments": [] })),
                path if is_change(path) => {
                    changes.push(path.to_owned());
                    assert!(changes.len() < 20, "no pause: {changes:?}");
                    let status = self.answers.get(path).copied().unwrap_or(403);
                    let answer = match status {
                        200 if path == "/documents" => build_doc_create_ack(&body),
                        200 => build_move_ack(
                            &body,
                            self.states.get(path.split('/').nth(2).unwrap()).unwrap(),
                        ),
                        202 => json!({
                            "code": "principal_history_preparation_pending", "committed": false,
                        }),
                        409 => json!({
                            "code": CODE_CONTAINER_MUTATION_STATE_STALE, "error": "not current",
                        }),
                        _ => json!({ "error": "no" }),
                    };
                    (status, answer)
                }
                _ => {
                    let texts = body["outgoingUpdates"].as_array();
                    self.sent_texts += usize::from(texts.is_some_and(|texts| !texts.is_empty()));
                    (503, json!({ "error": "not now" }))
                }
            };
            step = deliver_http_json(&self.host, &mut self.state, id, status, &answer);
        }
        changes
    }

    /// The moves that are not settled, with their state and reason.
    fn moves(&mut self) -> Vec<(String, PendingWriteStatus, Option<String>)> {
        list_pending_writes_proto(&self.host, &mut self.state, None)
            .items
            .iter()
            .flat_map(|item| {
                let subject = item.remote_id.as_deref().unwrap_or(&item.local_id);
                item.operations
                    .iter()
                    .filter(|op| op.kind() == PendingWriteOperationKind::Move)
                    .map(move |op| (subject.to_owned(), op.status(), op.refusal_code.clone()))
            })
            .collect()
    }

    /// How the last try of the move of `folder_id` ended, if it is simply repeated.
    fn last_try_error(&mut self, folder_id: &str) -> Option<String> {
        list_pending_writes_proto(&self.host, &mut self.state, None)
            .items
            .iter()
            .find(|item| item.local_id == folder_id)
            .and_then(|item| item.operations.first()?.last_try_error.clone())
    }

    fn note_update_refusal(&mut self) -> Option<String> {
        list_pending_writes_proto(&self.host, &mut self.state, None)
            .items
            .iter()
            .find(|item| item.local_id == NOTE)
            .and_then(|item| {
                item.operations
                    .iter()
                    .find(|op| op.kind() == PendingWriteOperationKind::Update)
            })
            .expect("waiting note update")
            .refusal_code
            .clone()
    }
}

fn move_entry(subject: &str, reason: Option<&str>) -> (String, PendingWriteStatus, Option<String>) {
    let status = if reason.is_some() {
        PendingWriteStatus::Blocked
    } else {
        PendingWriteStatus::Pending
    };
    (subject.to_owned(), status, reason.map(str::to_owned))
}

fn is_change(path: &str) -> bool {
    let changes = ["/rekey", "/move", "/link", "/unlink"];
    [NEW_FOLDER, "/documents"].contains(&path)
        || changes.iter().any(|change| path.ends_with(change))
}

fn path(kind: &str, id: &str, change: &str) -> String {
    format!("/{kind}/{id}/{change}")
}

#[test]
fn others_go_out_past_a_move_that_needs_a_key_from_somebody_else() {
    let mut device = Device::new();
    let _ = device.answers.insert("/documents".to_owned(), 200);
    device.move_folder(STUCK, TEAM);
    device.move_folder(OTHER, ARCHIVE);
    device.move_note(ARCHIVE);
    device.save_note("new-note", None, CTR_ID);
    let stuck = path("containers", TEAM, "rekey");
    let others = [
        path("containers", OTHER, "move"),
        path("documents", DOC_ID, "link"),
        "/documents".to_owned(),
    ];
    let asked = device.sync();
    assert_eq!(asked.first(), Some(&stuck), "{asked:?}");
    assert_eq!(asked[1..], others);

    // It is tried again after 2 s, 4 s and so on, as the whole lane was before.
    for pause_ms in [2_000, 4_000, 8_000] {
        device.host.advance_ms(pause_ms - 1);
        assert!(!device.sync().contains(&stuck), "{pause_ms}");
        device.host.advance_ms(1);
        assert_eq!(device.sync(), [stuck.as_str()], "{pause_ms}");
    }

    // A change that comes up meanwhile does not wait for it, and goes first when both are due.
    device.move_folder(ARCHIVE, CTR_ID);
    assert_eq!(device.sync(), [path("containers", ARCHIVE, "move")]);
    device.host.advance_ms(60_000);
    device.move_folder(CTR_ID, EMPTY);
    let asked = device.sync();
    assert_eq!(asked.last(), Some(&stuck), "{asked:?}");
    assert_eq!(asked.len(), 2, "{asked:?}");
}

#[test]
fn such_a_folder_move_names_its_reason_until_it_is_cancelled() {
    let mut device = Device::new();
    device.move_folder(STUCK, TEAM);
    assert_eq!(device.moves(), [move_entry(STUCK, None)]);
    let _ = device.sync();
    let named = move_entry(STUCK, Some(REASON));
    assert_eq!(device.moves(), std::slice::from_ref(&named));
    device.host.advance_ms(60_000);
    assert_eq!(device.sync(), [path("containers", TEAM, "rekey")]);
    assert_eq!(device.moves(), [named]);

    let cancelled = cancel_container_move_proto(&device.host, &mut device.state, STUCK).unwrap();
    assert!(cancelled.cancelled);
    assert_eq!(device.moves(), [move_entry(STUCK, None)]);
    let mut storage = HostStoragePort::new(&device.host);
    let folder = get_container(&mut storage, STUCK).unwrap().unwrap();
    assert_eq!(folder.parent_id.as_deref(), Some(ROOT_ID));
    device.host.advance_ms(60_000);
    assert_eq!(device.sync(), [""; 0]);
    assert_eq!(device.moves(), Vec::new());
}

#[test]
fn such_a_note_move_names_its_reason_until_it_is_cancelled() {
    let mut device = Device::new();
    device.move_note(TEAM);
    device.move_folder(OTHER, ARCHIVE);
    let _ = device.sync();
    let reason = move_entry(DOC_ID, Some(REASON));
    assert!(device.moves().contains(&reason), "{:?}", device.moves());

    let cancelled = crate::test_host::relink_document_proto(
        &device.host,
        &mut device.state,
        &crate::test_host::relink_req(NOTE),
    )
    .unwrap();
    assert!(cancelled.changed, "{cancelled:?}");
    let mut storage = HostStoragePort::new(&device.host);
    let links = list_document_container_links(&mut storage, DOC_ID).unwrap();
    assert_eq!(links, [CTR_ID]);
    assert!(device.moves().contains(&move_entry(DOC_ID, None)));
    assert_eq!(device.sync(), [""; 0]);
    assert!(device.moves().iter().all(|(subject, ..)| subject != DOC_ID));
}

#[test]
fn a_new_move_of_the_same_folder_is_tried_at_once() {
    let mut device = Device::new();
    device.move_folder(STUCK, TEAM);
    let _ = device.sync();
    device.move_folder(STUCK, ARCHIVE);
    assert_eq!(device.sync(), [path("containers", STUCK, "move")]);
}

/// The state of a folder can stay outdated, for example if the server keeps an old one of a
/// group. The move must neither end for good nor hold up the others.
#[test]
fn a_move_that_the_server_calls_outdated_waits_and_goes_through_once_accepted() {
    for (kind, subject, change) in [("containers", STUCK, "move"), ("documents", DOC_ID, "link")] {
        let mut device = Device::new();
        let stale = path(kind, subject, change);
        let _ = device.answers.insert(stale.clone(), 409);
        if subject == STUCK {
            device.move_folder(STUCK, ARCHIVE);
        } else {
            device.move_note(ARCHIVE);
        }
        device.move_folder(OTHER, ARCHIVE);
        // It may read the folders again and ask once more at once.
        let mut asked = device.sync();
        asked.sort();
        asked.dedup();
        let mut expected = [path("containers", OTHER, "move"), stale.clone()];
        expected.sort();
        assert_eq!(asked, expected);
        let named = move_entry(subject, Some("server_rejected"));
        assert!(device.moves().contains(&named), "{:?}", device.moves());

        if subject == STUCK {
            let _ = device.answers.insert(stale.clone(), 200);
        }
        device.host.advance_ms(2_000);
        assert!(device.sync().contains(&stale), "{subject}");
        let mut left = device.moves().into_iter();
        assert_eq!(left.any(|(id, ..)| id == subject), subject == DOC_ID);
    }
}

#[test]
fn a_move_that_is_still_prepared_names_a_reason_only_if_that_lasts() {
    let mut device = Device::new();
    let prepared = path("containers", STUCK, "move");
    let _ = device.answers.insert(prepared.clone(), 202);
    device.move_folder(STUCK, ARCHIVE);
    device.move_folder(OTHER, ARCHIVE);
    let others = path("containers", OTHER, "move");
    let _ = device.answers.insert(others.clone(), 200);
    assert_eq!(device.sync(), [prepared.clone(), others]);
    // The move is asked for again as soon as the server wants it, and the queue says why it
    // waits.
    for pause_ms in [250, 500, 1_000] {
        assert_eq!(device.moves(), [move_entry(STUCK, None)]);
        let error = device.last_try_error(STUCK).unwrap();
        assert!(error.contains("preparation did not settle"), "{error}");
        assert!(device.invalidated.contains(&"sync-queues".to_owned()));
        device.host.advance_ms(pause_ms - 1);
        assert_eq!(device.sync(), [""; 0]);
        device.host.advance_ms(1);
        assert_eq!(device.sync(), [prepared.as_str()]);
    }
    // By now it waits as long as after any other failure.
    let lasting = move_entry(STUCK, Some("server_rejected"));
    assert_eq!(device.moves(), [lasting]);

    let _ = device.answers.insert(prepared.clone(), 200);
    device.host.advance_ms(2_000);
    assert_eq!(device.sync(), [prepared.as_str()]);
    assert_eq!(device.moves(), []);
}

#[test]
fn a_server_that_is_unavailable_is_no_reason() {
    let mut device = Device::new();
    device.move_folder(STUCK, ARCHIVE);
    let step = device.sync_step();
    let (id, ..) = find_http_effect(&step).unwrap();
    let no = json!({ "error": "not now" });
    let _ = deliver_http_json(&device.host, &mut device.state, id, 503, &no);
    assert_eq!(device.moves(), [move_entry(STUCK, None)]);
}

/// The note went along with its folder, and the old folder's members must not read on.
#[test]
fn text_below_such_a_move_waits_until_the_move_is_cancelled() {
    let mut device = Device::new();
    device.move_folder(CTR_ID, TEAM);
    let _ = device.sync();
    device.save_note(NOTE, Some(DOC_ID), CTR_ID);
    device.host.advance_ms(60_000);
    assert_eq!(device.sync(), [path("containers", TEAM, "rekey")]);
    assert_eq!(device.sent_texts, 0);
    assert_eq!(
        device.note_update_refusal().as_deref(),
        Some("folder_move_refused")
    );

    let cancelled = cancel_container_move_proto(&device.host, &mut device.state, CTR_ID).unwrap();
    assert!(cancelled.cancelled);
    device.host.advance_ms(60_000);
    assert_eq!(device.sync(), [""; 0]);
    assert_eq!(device.sent_texts, 1);
}

/// On the server the folder is still in its old place, whose members could read all of it.
#[test]
fn nothing_is_put_into_such_a_folder_until_its_move_is_cancelled() {
    let mut device = Device::new();
    device.move_folder(STUCK, TEAM);
    let stuck = path("containers", TEAM, "rekey");
    assert_eq!(device.sync(), [stuck.as_str()]);

    device.save_note("new-note", None, STUCK);
    let _ = crate::test_host::create_child_id_proto(
        &device.host,
        &mut device.state,
        STUCK,
        Some(ORG_ID),
        "New",
        RUNTIME_SEED,
    );
    device.move_folder(OTHER, STUCK);
    let linked = crate::test_host::relink_links_req(NOTE, &[STUCK], &[]);
    assert!(
        crate::test_host::relink_document_proto(&device.host, &mut device.state, &linked)
            .unwrap()
            .intent_enqueued
    );
    assert_eq!(device.sync(), [""; 0]);
    device.host.advance_ms(60_000);
    assert_eq!(device.sync(), [stuck]);

    let cancelled = cancel_container_move_proto(&device.host, &mut device.state, STUCK).unwrap();
    assert!(cancelled.cancelled);
    let expected = [
        NEW_FOLDER.to_owned(),
        path("containers", OTHER, "move"),
        path("documents", DOC_ID, "link"),
        "/documents".to_owned(),
    ];
    assert_eq!(device.sync(), expected);
}

#[test]
fn a_forged_folder_is_still_an_incident_and_also_the_reason_of_the_move() {
    let mut device = Device::new();
    let forged = device.folders.get_mut(ARCHIVE).unwrap();
    let bundles = forged["bundles"].as_object_mut().unwrap().values_mut();
    let mut forged_bundles = 0;
    for bundle in bundles.filter(|bundle| bundle["manifest"]["objectId"] == ARCHIVE) {
        let sig = bundle["event"]["event"]["signature"].as_str().unwrap();
        let flipped = if sig.starts_with('A') { 'B' } else { 'A' };
        bundle["event"]["event"]["signature"] = json!(format!("{flipped}{}", &sig[1..]));
        forged_bundles += 1;
    }
    assert_eq!(forged_bundles, 1);
    device.move_folder(STUCK, ARCHIVE);
    device.move_folder(OTHER, CTR_ID);
    assert_eq!(device.sync(), [path("containers", OTHER, "move")]);
    assert!(
        device.invalidated.iter().any(|s| s == "explorer"),
        "{:?}",
        device.invalidated
    );
    let named = move_entry(STUCK, Some("server_rejected"));
    assert!(device.moves().contains(&named), "{:?}", device.moves());
    for times in [1_u64, 2] {
        let found = list_security_incidents_proto(&device.host, &mut device.state);
        assert_eq!(found.len(), 1, "{found:?}");
        assert_eq!(
            found[0].occurrence_count,
            i64::try_from(times).unwrap(),
            "{found:?}"
        );
        device.host.advance_ms(2_000 * times);
        assert_eq!(device.sync(), [""; 0]);
        assert!(
            device.invalidated.iter().any(|s| s == "explorer"),
            "{times}: {:?}",
            device.invalidated
        );
    }
}

#[path = "tests_refused_then_failed.rs"]
mod then_failed;
