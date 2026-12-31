//! A server with a note in nested folders, and a device of Alice's that has read
//! some of their states before it hears that the note is gone.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::BTreeMap;

use serde_json::{Value, json};
use tearleads_client::ports::{HttpPort, HttpRequest, HttpResponse, PortError};
use tearleads_client::repos::checkpoints::{
    get_access_manifest_checkpoint, get_document_purge_checkpoint,
};
use tearleads_client::repos::documents::get_document;
use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, get_effective_user_identity_pin as pin_of,
    upsert_trusted_user_identity_pin,
};
use tearleads_client::schema::ensure_full_database_schema;
use tearleads_core::canonical::{StringMap, StringSet};
use tearleads_sqlite::NativeSqliteConnection;

use crate::admin::tests::admin_roster_vouching_fixtures::{
    DAVE, MEMBER_GRP as TEAM, MockRosterHttp, ORG_ID as ORG, ORIGIN, RosterUser,
};
use crate::blobs::PureRustBulkCrypto;
use crate::sync::tests::sync_container_query_helpers::{
    encode_container_query_response, share_container_to,
};
use crate::sync::tests::sync_container_stale_projection_helpers::folder_in;
use crate::sync::tests::sync_container_test_helpers::{
    DynamicMockHttp, SplitMixRng, authed_mock_client, make_root_plan,
};
use crate::sync::tests::sync_purge_tests::{pin_head, seed_local_note};
use crate::sync::tests::sync_transport_tests::json_resp;
use crate::test_support::{FixedClock, TestRng};

use crate::sync::SyncError;
pub(in crate::sync) use crate::sync::deletions::purge_world_people::{
    ALICE_, CAROL_, DAVE_, EVE_, Person,
};
use crate::sync::deletions::purge_world_people::{hash_of, people_and_team, served_proof};
use crate::sync::keys::content_key_signer_fixture::{
    DOC, LinkedDocument, link_document, unlink_document,
};
use crate::sync::mutations::{
    AccessEventSignInput, ContainerRotationPlanInput, ContainerShareRecipient,
    GroupPrincipalPolicyRef, MovePlanOutcome, build_container_move_plan,
    build_container_rekey_plan, build_container_revoke_plan, rebase_container_writer_projection,
    sign_access_event,
};
use crate::sync::proj::projections_wire::HeldProjectionCitations;
use crate::sync::runner::executor::DefaultSyncLaneExecutor;
use crate::sync::steps::doc::step_doc_purge::RecoverDocumentPurgeStep;
use crate::sync::steps::policy::step_projection::FetchVerifiedProjectionStep;
use crate::sync::steps::policy::step_projection_checkpoints::accept_container_projection;
use crate::sync::steps::repair::step_repair_stale_tests::lane_of;
use crate::sync::steps::step_http::{
    ConcreteStepPorts, StepRuntimeDeps, SyncStepProgress, run_step_machine_blocking,
};
use crate::sync::trust::recipient_checkpoints::RecipientCheckpoints;

pub(in crate::sync) type WorldPorts =
    ConcreteStepPorts<NativeSqliteConnection, PureRustBulkCrypto, SplitMixRng>;

/// Everything is in here. Alice made it and shared it with [`TEAM`].
pub(in crate::sync) const ROOT: &str = "ctr-root";
/// The folders in it. The note is in the first one at the start.
pub(in crate::sync) const OLD: &str = "ctr-old";
pub(in crate::sync) const TRASH: &str = "ctr-trash";
/// A folder in the Trash, and one in that.
pub(in crate::sync) const SUB: &str = "ctr-sub";
pub(in crate::sync) const DEEP: &str = "ctr-deep";
pub(in crate::sync) const NOTE: &str = "loc-note";
const NOW: &str = "2026-04-03T00:00:00.000Z";
const CLOCK: FixedClock = FixedClock(1_775_200_000_000);

pub(in crate::sync) struct World {
    pub(in crate::sync) db: NativeSqliteConnection,
    /// Lives as long as one run of the sync.
    lane: DefaultSyncLaneExecutor,
    pub(in crate::sync) people: MockRosterHttp,
    team: GroupPrincipalPolicyRef,
    rng: SplitMixRng,
    /// The path of each folder as it is now, down to the folder itself.
    folders: BTreeMap<&'static str, Value>,
    note: LinkedDocument,
    note_folder: &'static str,
    /// The server's proof, once somebody has deleted the note, with all of the
    /// note's earlier states. It serves only those that a device asks for.
    pub(in crate::sync) proof: Option<Value>,
    /// Whether the server says nothing of the note's earlier states to a device
    /// that names none.
    pub(in crate::sync) hides_history: bool,
    /// What the server says of a folder instead of how it is now. It has deleted
    /// the folder if this is `None`.
    pub(in crate::sync) says: BTreeMap<&'static str, Option<Value>>,
    /// What this device has asked for, in turn.
    pub(in crate::sync) asked: Vec<String>,
}

impl World {
    /// This device has read nothing yet.
    pub(in crate::sync) fn new() -> Self {
        let mut rng = SplitMixRng(0xD31E_7ED0);
        let (people, team) = people_and_team();
        let alice = &ALICE_.actor;
        let root = make_root_plan(&mut TestRng(52), ORG, ROOT, alice).writer_projection;
        let shared_with = ContainerShareRecipient::Group {
            policy: &team,
            access_level: "admin",
        };
        let (root, _) = share_container_to(&mut rng, &root, alice, &shared_with, NOW);
        let old = folder_in(&mut rng, &root, OLD, alice);
        let trash = folder_in(&mut rng, &root, TRASH, alice);
        let sub = folder_in(&mut rng, &trash, SUB, alice);
        let deep = folder_in(&mut rng, &sub, DEEP, alice);
        let note = link_document(&mut rng, &old, alice, &[7; 32], None);

        let mut db = NativeSqliteConnection::open_memory().unwrap();
        ensure_full_database_schema(&mut db, 0).unwrap();
        let mut world = Self {
            db,
            lane: lane_of(alice),
            people,
            team,
            rng,
            folders: BTreeMap::from([
                (ROOT, root),
                (OLD, old),
                (TRASH, trash),
                (SUB, sub),
                (DEEP, deep),
            ]),
            note,
            note_folder: OLD,
            proof: None,
            hides_history: false,
            says: BTreeMap::new(),
            asked: Vec::new(),
        };
        world.trust(&ALICE_);
        world
    }

    /// This device has seen `person` before.
    pub(in crate::sync) fn trust(&mut self, person: &Person) {
        let pin = person.user.pin(IdentityPinProvenance::Observed);
        let _ = upsert_trusted_user_identity_pin(&mut self.db, &pin).unwrap();
    }

    pub(in crate::sync) fn trusts(&mut self, person: &Person) -> bool {
        pin_of(&mut self.db, ORIGIN, Some(ORG), person.user.user_id)
            .unwrap()
            .is_some()
    }

    pub(in crate::sync) fn folder(&self, id: &str) -> Value {
        self.folders[id].clone()
    }

    /// `next` is the folder `id` from now on, above everything in it.
    pub(in crate::sync) fn change(&mut self, id: &'static str, next: &Value) {
        for below in self.folders.values_mut() {
            if let Some(moved) = rebase_container_writer_projection(below, next) {
                *below = moved;
            }
        }
        let _ = self.folders.insert(id, next.clone());
    }

    /// Alice gives the folder a new key.
    pub(in crate::sync) fn rekey(&mut self, id: &'static str) {
        let next = self.rotate(id, |rng, input, _| {
            let plan = build_container_rekey_plan(&PureRustBulkCrypto, rng, input);
            plan.unwrap().writer_projection
        });
        self.change(id, &next);
    }

    /// Alice moves a folder.
    pub(in crate::sync) fn move_folder(&mut self, id: &'static str, into: &str) {
        let next = self.rotate(id, |rng, input, folders| {
            let crypto = &PureRustBulkCrypto;
            let outcome = build_container_move_plan(
                crypto,
                rng,
                input,
                crate::sync::mutations::ContainerProjectionWire::from_wire(&folders[into]),
                false,
            );
            let MovePlanOutcome::Plan(plan) = outcome.unwrap() else {
                panic!("the folder is there already");
            };
            plan.writer_projection
        });
        self.change(id, &next);
    }

    pub(in crate::sync) fn share_trash_with_dave(&mut self) {
        let recipient = ContainerShareRecipient::User {
            target: &DAVE_.actor.target,
            access_level: "admin",
        };
        let (next, _) = share_container_to(
            &mut self.rng,
            &self.folders[TRASH],
            &ALICE_.actor,
            &recipient,
            NOW,
        );
        self.change(TRASH, &next);
    }

    pub(in crate::sync) fn take_trash_from_dave(&mut self) {
        let next = self.rotate(TRASH, |rng, input, _| {
            build_container_revoke_plan(&PureRustBulkCrypto, rng, input, "user", DAVE)
                .unwrap()
                .writer_projection
        });
        self.change(TRASH, &next);
    }

    fn rotate(
        &mut self,
        id: &str,
        plan: impl FnOnce(
            &mut SplitMixRng,
            &ContainerRotationPlanInput<'_>,
            &BTreeMap<&'static str, Value>,
        ) -> Value,
    ) -> Value {
        let people = [&ALICE_, &DAVE_].map(|person| &person.actor.target);
        let user_targets = StringMap::from_pairs(people.map(|it| (it.user_id.clone(), it.clone())));
        let input = ContainerRotationPlanInput {
            projection: &self.folders[id],
            keyring_entries_override: None,
            author: &ALICE_.actor.author,
            caller_keys: &ALICE_.actor.caller_keys(),
            user_targets: &user_targets,
            group_policies: &StringMap::from([(TEAM.to_owned(), self.team.clone())]),
            known_keks: &StringMap::new(),
            signed_at: NOW,
            checkpoints: &RecipientCheckpoints::none(),
        };
        plan(&mut self.rng, &input, &self.folders)
    }

    /// `person` moves the note to another folder.
    pub(in crate::sync) fn move_note(&mut self, person: &Person, into: &'static str) {
        let (from, to) = (&self.folders[self.note_folder], &self.folders[into]);
        let rng = &mut self.rng;
        let linked = link_document(rng, to, &person.actor, &[7; 32], Some(&self.note));
        self.note = unlink_document(rng, from, &person.actor, &linked);
        self.note_folder = into;
    }

    /// `person` links the note into another folder without removing its old link.
    pub(in crate::sync) fn link_note_into(&mut self, person: &Person, into: &'static str) {
        let to = &self.folders[into];
        self.note = link_document(&mut self.rng, to, &person.actor, &[7; 32], Some(&self.note));
        self.note_folder = into;
    }

    /// `person` deletes the note for good, in the folder that it is in.
    pub(in crate::sync) fn delete_note(&mut self, person: &Person) {
        let path = self.folders[self.note_folder]["path"]
            .as_array()
            .unwrap()
            .clone();
        self.delete_note_with_path(person, &path);
    }

    /// `person` signs a deletion proof citing `path` as the authorizing container path.
    pub(in crate::sync) fn delete_note_with_path(&mut self, person: &Person, path: &[Value]) {
        let head = self.note.manifest["manifestHash"].as_str().unwrap();
        let path_hashes: Vec<String> = path.iter().map(hash_of).collect();
        let body = json!({
            "eventType": "document.purge", "containerId": self.note_folder,
            "containerManifestHash": path_hashes.last(), "documentManifestHash": head,
            "authorizingContainerManifestHashes": path_hashes,
        });
        let signed = sign_access_event(
            &mut self.rng,
            &AccessEventSignInput {
                object_kind: "document",
                object_id: DOC,
                organization_id: ORG,
                event_type: "document.purge",
                previous_manifest_hash: Some(head),
                dependency_manifest_hashes: &path_hashes,
                body: &body,
                event_id: "00000000-0000-4000-8000-0000000000f7",
                signed_at: NOW,
            },
            &person.actor.author,
        )
        .unwrap();
        let cited: Vec<&Value> = self.note.folders.iter().map(|it| &it["path"]).collect();
        let newest_first: Vec<&Value> = self.note.history.iter().rev().collect();
        self.proof = Some(json!({
            "documentId": DOC, "purgedAt": NOW,
            "purgeEvent": { "event": signed.event, "body": body },
            "documentManifest": self.note.manifest,
            "documentManifestPredecessors": newest_first,
            "documentManifestContainerPaths": cited,
            "authorizingContainerPath": path,
            "documentContainerManifestHistory": self.states_behind(path, &cited),
        }));
    }

    /// Every folder state that led to those on `path` and in `cited`, or that one
    /// of these names. The API serves the same.
    pub(in crate::sync) fn states_behind(&self, path: &[Value], cited: &[&Value]) -> Vec<Value> {
        let levels = self.folders.values().flat_map(|folder| {
            let earlier = folder["containerKeks"].as_array().unwrap();
            let earlier = earlier
                .iter()
                .map(|level| &level["containerManifestHistory"]);
            earlier.chain([&folder["path"]])
        });
        let known: BTreeMap<String, &Value> = levels
            .chain(cited.iter().copied())
            .flat_map(|states| states.as_array().unwrap())
            .map(|state| (hash_of(state), state))
            .collect();
        let cited = cited.iter().flat_map(|path| path.as_array().unwrap());
        let mut open: Vec<String> = path.iter().chain(cited).map(hash_of).collect();
        let mut seen = StringSet::new();
        while let Some(hash) = open.pop() {
            if !seen.insert(hash.clone()) {
                continue;
            }
            let state = known[&hash];
            let named = state["event"]["event"]["dependencyManifestHashes"].as_array();
            let previous = [&state["state"]["previousManifestHash"]];
            let named = named.unwrap().iter().chain(previous);
            open.extend(named.filter_map(Value::as_str).map(str::to_owned));
        }
        let heads: Vec<String> = path.iter().map(hash_of).collect();
        seen.retain(|hash| !heads.iter().any(|h| h == hash));
        seen.iter().map(|hash| known[hash].clone()).collect()
    }

    /// This device reads a folder as it is now, and so verifies its whole path.
    pub(in crate::sync) fn read_folder(&mut self, id: &str) -> Result<(), SyncError> {
        let mut step = FetchVerifiedProjectionStep::container(id);
        let mut warmed = StringSet::new();
        self.run(|deps, incoming| step.step(deps, incoming, &mut warmed))
            .map(drop)
    }

    /// This device starts a change from a folder that it already had.
    pub(in crate::sync) fn accept_held(&mut self, projection: &Value) -> Result<(), SyncError> {
        let (author, keys) = (self.lane.author(), self.lane.signer_public_keys());
        let groups = StringMap::from_iter([(self.team.principal_id.clone(), self.team.clone())]);
        accept_container_projection(
            &mut self.db,
            crate::sync::ServedProjectionRef::from_wire(projection),
            author,
            keys,
            &groups,
            NOW,
        )
        .map(drop)
    }

    /// This device has synced the note as it is now, in a folder that it has read.
    pub(in crate::sync) fn sync_note(&mut self) {
        self.read_folder(self.note_folder).unwrap();
        let folder = self.note_folder;
        seed_local_note(&mut self.db, NOTE, DOC, (ORG, folder));
        pin_head(&mut self.db, "document", &self.note.manifest);
    }

    /// The hash of the state that the note has on the server.
    pub(in crate::sync) fn head_of_note(&self) -> String {
        hash_of(&self.note.manifest)
    }

    /// This device syncs the note once more, after a move that it has not seen.
    pub(in crate::sync) fn sync_note_again(&mut self) {
        self.read_folder(self.note_folder).unwrap();
        pin_head(&mut self.db, "document", &self.note.manifest);
    }

    /// The server's directory names another valid identity and device chain for `person`.
    pub(in crate::sync) fn replace_keys_with_those_of_eve(&mut self, person: &Person) {
        let fake = RosterUser::create(&mut TestRng(99), person.user.user_id);
        self.people.register_user(&fake);
    }

    /// This device knows the note from a listing only, in a folder that it has read.
    pub(in crate::sync) fn list_note(&mut self) {
        self.read_folder(self.note_folder).unwrap();
        seed_local_note(&mut self.db, NOTE, DOC, (ORG, self.note_folder));
    }

    /// This device starts again, with nothing but what it has stored.
    pub(in crate::sync) fn restart(&mut self) {
        self.lane = lane_of(&ALICE_.actor);
        self.asked.clear();
    }

    /// The server calls the note gone, and this device asks for the proof.
    pub(in crate::sync) fn ask_for_proof(&mut self) -> Result<(), SyncError> {
        let mut step =
            RecoverDocumentPurgeStep::new("notes".to_owned(), NOTE.to_owned(), DOC.to_owned());
        let mut warmed = StringSet::new();
        self.run(|deps, incoming| step.step(deps, incoming, &mut warmed))
            .map(drop)
    }

    /// Whether this device still has the note, and nothing that keeps it from
    /// syncing it again.
    pub(in crate::sync) fn has_note(&mut self) -> bool {
        let row = get_document(&mut self.db, "notes", NOTE).unwrap();
        let is_here = row.is_some();
        assert_eq!(is_here, !self.knows_deletion(), "half deleted");
        is_here
    }

    pub(in crate::sync) fn knows_deletion(&mut self) -> bool {
        let purged = get_document_purge_checkpoint(&mut self.db, DOC);
        purged.unwrap().is_some()
    }

    /// The epoch of the last state that this device has verified of a folder.
    pub(in crate::sync) fn verified_epoch(&mut self, id: &str) -> Option<i64> {
        let pin = get_access_manifest_checkpoint(&mut self.db, "container", ORG, id).unwrap();
        pin.map(|pin| pin.epoch)
    }

    /// How often this device has asked for something whose path has `part`.
    pub(in crate::sync) fn reads_of(&self, part: &str) -> usize {
        self.asked.iter().filter(|path| path.contains(part)).count()
    }

    pub(in crate::sync) fn run<T>(
        &mut self,
        advance: impl FnMut(
            &mut StepRuntimeDeps<'_, WorldPorts>,
            Option<Result<HttpResponse, PortError>>,
        ) -> Result<SyncStepProgress<T>, SyncError>,
    ) -> Result<T, SyncError> {
        let (people, folders, says) = (&mut self.people, &self.folders, &self.says);
        let (proof, hides_history) = (self.proof.as_ref(), self.hides_history);
        let mut http = DynamicMockHttp::new(|request: &HttpRequest| {
            let path = request.url.strip_prefix(ORIGIN).unwrap();
            if path == "/containers/writer-projections/query" {
                let asked: Value = serde_json::from_slice(&request.body).unwrap();
                let id = asked["containerIds"][0].as_str().unwrap();
                let current = says.get(id).cloned();
                return current
                    .unwrap_or_else(|| folders.get(id).cloned())
                    .map_or_else(
                        || {
                            json_resp(
                                404,
                                &json!({ "error": "gone", "code": "container_not_found" }),
                            )
                        },
                        |folder| encode_container_query_response(&[&folder]),
                    );
            }
            let asked = path.strip_prefix(&format!("/documents/{DOC}/purge"));
            match (asked, proof) {
                (Some(query), Some(proof)) => {
                    json_resp(200, &served_proof(proof, query, hides_history))
                }
                (Some(_), None) => json_resp(404, &json!({ "error": "no proof" })),
                (None, _) => people.send(request).unwrap(),
            }
        });
        let mut client = authed_mock_client(&mut http, &CLOCK);
        let mut held = HeldProjectionCitations::default();
        let mut ports = crate::sync::transport::lane_ports::SyncLanePorts::new(
            &mut self.db,
            &mut client,
            &PureRustBulkCrypto,
            &mut self.rng,
            &mut held,
        );
        let result = run_step_machine_blocking(&mut self.lane, &mut ports, NOW, advance);
        self.asked
            .extend(http.requests.into_iter().map(|request| request.url));
        result
    }
}

/// Replaces the first bytes of the signature of `event`.
pub(in crate::sync) fn forge_signature(event: &mut Value) {
    let signature = &mut event["signature"];
    let forged = format!("AAAAAAAA{}", &signature.as_str().unwrap()[8..]);
    *signature = json!(forged);
}
