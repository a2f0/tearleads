//! A note is taken out of a folder while the one above, where it stays, gets a new key.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::documents::replace_document_container_links;
use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_client::repos::intent_ops::get_local_intent;
use tearleads_client::repos::intents::LocalIntentLane;
use tearleads_core::canonical::StringMap;
use tearleads_engine::sync::crypto_dek_wrap::compute_document_content_key_target_hash;
use tearleads_engine::sync::mutations::rebase_container_writer_projection;

use crate::WasmEngineState;
use crate::containers::tests_remote_purge_fixtures::sign_document_into_second;
use crate::documents::tests_child_projection_fixtures::{
    build_container_fixture, build_container_fixture_impl,
};
use crate::host_bridge::{HostRng, HostStoragePort};
use crate::remote::tests_mutations::ROOT_ID as ABOVE;
use crate::remote::tests_remote_mutations_fixtures::{full_projection, served, with_new_key};
use crate::sync::intents::tests_intent_replay_extra::{first_http_body_utf8, upsert_synced_ctr};
use crate::sync::tests_live_sync::{
    CTR_ID as BELOW, DOC_ID as NOTE, ORG_ID, RUNTIME_SEED, setup_authed_engine,
};
use crate::sync::tests_live_sync_fixtures::{call_ok, deliver_http_json, find_http_effect};
use crate::test_host::NativeCallbackHost;

const NOTE_READ: &str = "/documents/writer-projections/query";
const FOLDER_READ: &str = "/containers/writer-projections/query";

struct World {
    host: NativeCallbackHost,
    state: WasmEngineState,
    /// The server's answers for the note, before the folder above got its new key and
    /// after.
    note: [Value; 2],
    /// Both folders with their new keys, the one above first.
    folders: [Value; 2],
}

/// The last level of the keys that `folder` describes.
fn key_of(folder: &Value) -> &Value {
    folder["containerKeks"].as_array().unwrap().last().unwrap()
}

/// `note` as the server answers for it once its folders are `folders`.
fn note_in(note: &Value, folders: &[Value; 2]) -> Value {
    let mut answer = note.clone();
    let answers = folders.each_ref().map(served);
    for (hash, bundle) in answers
        .iter()
        .flat_map(|it| it["bundles"].as_object().unwrap())
    {
        answer["bundles"][hash] = bundle.clone();
    }
    let targets = folders.each_ref().map(|folder| {
        let key = key_of(folder);
        json!({
            "containerId": folder["containerId"],
            "containerManifestHash": key["accessManifestHash"],
            "containerKeyEpochId": key["containerKeyEpochId"],
            "containerKeyEpoch": key["containerKeyEpoch"],
        })
    });
    let projection = &mut answer["results"][0]["projection"];
    projection["authorizingContainerPaths"] = answers
        .iter()
        .map(|it| it["results"][0]["projection"].clone())
        .collect();
    let of_targets = |field: &str| targets.iter().map(|it| it[field].clone()).collect();
    let current = &mut projection["documentKekTargets"];
    current["linkedContainerManifestHashes"] = of_targets("containerManifestHash");
    current["linkedContainerKeyEpochIds"] = of_targets("containerKeyEpochId");
    current["documentKeyTargetHash"] =
        json!(compute_document_content_key_target_hash(&json!(targets)).unwrap());
    current["targets"] = json!(targets);
    answer
}

impl World {
    /// A note that is in both folders, and that the user takes out of the one below.
    fn new() -> Self {
        let (host, mut state, actor) = setup_authed_engine(true);
        upsert_synced_ctr(&host, &mut state, ABOVE, None, "Above", None);
        upsert_synced_ctr(&host, &mut state, BELOW, Some(ABOVE), "Below", None);
        let sync = state.sync.take();
        let saved = json!({
            "localId": "note", "documentId": NOTE, "containerId": BELOW,
            "organizationId": ORG_ID, "runtimePeerSeed": RUNTIME_SEED, "text": "secret",
        });
        let _ = call_ok(&host, &mut state, "saveDocument", &saved);
        state.sync = sync;
        let at = "2026-04-07T00:00:00.000Z";
        let mut storage = HostStoragePort::new(&host);
        replace_document_container_links(&mut storage, NOTE, &[ABOVE, BELOW], at).unwrap();
        let left = crate::test_host::relink_links_req("note", &[], &[BELOW]);
        let queued = crate::test_host::relink_document_proto(&host, &mut state, &left).unwrap();
        assert!(queued.intent_enqueued);

        let mut rng = HostRng::new(&host);
        let above = build_container_fixture(&mut rng, ORG_ID, ABOVE, &actor);
        let parent = Some((ABOVE, &above));
        let below =
            build_container_fixture_impl(&mut rng, ORG_ID, BELOW, parent, None, &actor, None);
        let note = sign_document_into_second(
            &mut rng,
            (ORG_ID, NOTE),
            [(ABOVE, &above), (BELOW, &below)],
            (&actor, &actor),
            true,
        );
        let renew = |folder: &Value| {
            let owner = (&actor.author, &actor.target, &actor.kem_sk);
            with_new_key(&host, folder, owner, &StringMap::new())
        };
        let above_now = renew(&full_projection(&above, &[&above]));
        let behind = full_projection(&below, &[&above, &below]);
        let below_now = renew(&rebase_container_writer_projection(&behind, &above_now).unwrap());
        let folders = [above_now, below_now];
        Self {
            note: [note.clone(), note_in(&note, &folders)],
            folders,
            host,
            state,
        }
    }

    /// Syncs until the change is sent, or nothing more is asked for it. The server shows
    /// the note without the new key the first time, and as `later` from then on. Returns
    /// what it was asked, and the change.
    fn sync(&mut self, later: usize) -> (Vec<String>, Option<Value>) {
        let mut asked: Vec<String> = Vec::new();
        let mut step = call_ok(&self.host, &mut self.state, "syncStep", &json!({}));
        while let Some((request, _, url, _)) = find_http_effect(&step) {
            let path = url.trim_start_matches("https://api.example").to_owned();
            let is_first = !asked.contains(&path);
            asked.push(path.clone());
            let answer = match path.as_str() {
                NOTE_READ => self.note[if is_first { 0 } else { later }].clone(),
                FOLDER_READ => served(&self.folders[1]),
                _ if path.ends_with("/attachments") => json!({ "attachments": [] }),
                _ if path.ends_with("/unlink") => {
                    let change = serde_json::from_str(&first_http_body_utf8(&step)).unwrap();
                    let done = json!({ "ok": true });
                    let _ = deliver_http_json(&self.host, &mut self.state, request, 200, &done);
                    return (asked, Some(change));
                }
                // The rest of the sync begins.
                _ => break,
            };
            step = deliver_http_json(&self.host, &mut self.state, request, 200, &answer);
        }
        (asked, None)
    }

    fn incident_codes(&self) -> Vec<String> {
        let mut storage = HostStoragePort::new(&self.host);
        let incidents = list_security_incidents(&mut storage, 10).unwrap();
        incidents.into_iter().map(|it| it.code).collect()
    }

    fn is_queued(&self) -> bool {
        let mut storage = HostStoragePort::new(&self.host);
        let lane = LocalIntentLane::DocumentPlacement;
        get_local_intent(&mut storage, lane, NOTE)
            .unwrap()
            .is_some()
    }
}

#[test]
fn a_note_is_read_again_before_it_gets_its_key_for_the_folder_it_stays_in() {
    let mut world = World::new();
    let (asked, change) = world.sync(1);
    let change = change.unwrap_or_else(|| panic!("nothing was sent: {asked:?}"));
    let targets = change["contentKeyBundle"]["targets"].as_array().unwrap();
    let above = key_of(&world.folders[0]);
    let made_for: Vec<_> = targets
        .iter()
        .map(|it| &it["containerKeyEpochId"])
        .collect();
    assert_eq!(made_for, [&above["containerKeyEpochId"]]);
    let reads = asked.iter().filter(|path| *path == NOTE_READ);
    assert_eq!(reads.count(), 2, "{asked:?}");
    assert!(!world.is_queued());
    assert_eq!(world.incident_codes(), Vec::<String>::new());
}

#[test]
fn a_note_stays_where_it_is_while_the_server_holds_back_its_present_state() {
    let mut world = World::new();
    let (asked, change) = world.sync(0);
    assert!(change.is_none(), "{asked:?}");
    let reads = asked.iter().filter(|path| *path == NOTE_READ);
    assert_eq!(reads.count(), 2, "{asked:?}");
    assert!(world.is_queued());
    assert_eq!(world.incident_codes(), ["rollback"]);
}
