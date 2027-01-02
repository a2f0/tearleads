//! What an answer to a name query does when the listing was wrong about the folder.

#![allow(clippy::unwrap_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::HttpRequest;
use tearleads_client::repos::checkpoints::{
    AccessManifestCheckpoint, advance_access_manifest_checkpoint,
};
use tearleads_client::repos::containers::{get_container, upsert_container};
use tearleads_core::canonical::StringSet;
use tearleads_sqlite::NativeSqliteConnection;

use super::container_roles_tests::{DEVICE_ID, ORG_ID, USER_ID, open_db, wrong_document_answer};
use crate::editing::CONTAINER_METADATA_APP_KIND;
use crate::sync::documents::document_sync_types::WriterKeyIdentity;
use crate::sync::executor::DefaultSyncLaneExecutor;
use crate::sync::proj::projections_citations::HeldProjectionCitations;
use crate::sync::step_doc::DocumentSyncStepMachine;
use crate::sync::step_http::SyncStepProgress;
use crate::sync::steps::policy::step_projection::FetchVerifiedProjectionStep;
use crate::sync::steps::step_machine_attach_security_tests::sec_deps;
use crate::sync::steps::step_machine_repair_fixture::TestActor;
use crate::test_support::json_resp;
use crate::test_support::{TestRng, seed_container};

const FOLDER: &str = "ctr-leaf-direct";
const SIGNED: &str = "meta-ctr-leaf-direct";

/// A folder that the listing gives "meta-wrong" as its name document, and an
/// answer whose signed head names another one.
struct WrongName {
    actor: TestActor,
    answer: Value,
    db: NativeSqliteConnection,
    rng: TestRng,
}

impl WrongName {
    fn new(seed: u8) -> Self {
        let actor = TestActor::new(seed, ORG_ID, USER_ID, DEVICE_ID);
        let mut rng = TestRng(seed);
        let answer = wrong_document_answer(&mut rng, &actor);
        let mut db = open_db();
        seed_container(&mut db, FOLDER, ORG_ID, Some("ctr-mid"), false);
        let mut listed = get_container(&mut db, FOLDER).unwrap().unwrap();
        listed.metadata_document_id = Some("meta-wrong".to_owned());
        upsert_container(&mut db, &listed).unwrap();
        Self {
            actor,
            answer,
            db,
            rng,
        }
    }

    fn executor(&self) -> DefaultSyncLaneExecutor {
        let keys = self.actor.caller_keys.clone();
        let mut exec = DefaultSyncLaneExecutor::new(self.actor.author.clone(), keys, "note", 7);
        exec.register_trusted_signer_key(
            WriterKeyIdentity::new(USER_ID, DEVICE_ID, &self.actor.signer_fp),
            self.actor.author.signer_public_key.clone(),
        )
        .unwrap();
        exec
    }

    fn name_document(&mut self) -> Option<String> {
        let folder = get_container(&mut self.db, FOLDER).unwrap().unwrap();
        folder.metadata_document_id
    }
}

fn asks_for_the_name(request: &HttpRequest) -> bool {
    let body: Value = serde_json::from_slice(&request.body).unwrap();
    body["containerIds"] == json!([FOLDER]) && body["includeMetadataDocument"] == json!(true)
}

/// The name document is corrected, so the read of the wrong one is over. An error
/// would show a failure, and repeat a request that nobody needs.
#[test]
fn an_answer_that_corrects_the_folder_ends_the_read() {
    let mut wrong = WrongName::new(94);
    let (mut exec, mut held) = (wrong.executor(), HeldProjectionCitations::default());
    let mut read = DocumentSyncStepMachine::new(CONTAINER_METADATA_APP_KIND, FOLDER, "meta-wrong")
        .with_pull_only(true);
    let mut deps = sec_deps(&mut exec, &mut wrong.db, None, &mut wrong.rng, &mut held);
    let asked = read.step(&mut deps, None).unwrap();
    assert!(matches!(asked, SyncStepProgress::NeedHttp(_)));

    let answer = json_resp(200, &wrong.answer);
    let ended = read.step(&mut deps, Some(Ok(answer))).unwrap();

    assert!(matches!(ended, SyncStepProgress::Done(())));
    assert_eq!(wrong.name_document().as_deref(), Some(SIGNED));
}

/// Another operation overtook the first answer, so it proves nothing about the
/// folder and the query goes out again. It must not have turned into one for the
/// folder alone: an honest answer would then come without the name.
#[test]
fn a_name_query_that_is_sent_again_still_asks_for_the_name() {
    let mut wrong = WrongName::new(95);
    let (mut exec, mut held) = (wrong.executor(), HeldProjectionCitations::default());
    let mut warmed = StringSet::new();
    let mut query =
        FetchVerifiedProjectionStep::container_metadata_batch(FOLDER, "meta-wrong", Vec::new());
    let mut deps = sec_deps(&mut exec, &mut wrong.db, None, &mut wrong.rng, &mut held);
    let SyncStepProgress::NeedHttp(first) = query.step(&mut deps, None, &mut warmed).unwrap()
    else {
        panic!("expected a request");
    };
    assert!(asks_for_the_name(&first));
    advance_access_manifest_checkpoint(
        deps.storage,
        &AccessManifestCheckpoint {
            object_kind: "container".to_owned(),
            organization_id: ORG_ID.to_owned(),
            object_id: FOLDER.to_owned(),
            epoch: 1_000,
            manifest_hash: "e".repeat(64),
            updated_at: "2026-04-07T00:00:04.000Z".to_owned(),
        },
    )
    .unwrap();
    deps.exec.note_trust_commit();

    let answer = json_resp(200, &wrong.answer);
    let again = query
        .step(&mut deps, Some(Ok(answer)), &mut warmed)
        .unwrap();

    let SyncStepProgress::NeedHttp(again) = again else {
        panic!("expected the query again");
    };
    assert!(asks_for_the_name(&again));
    assert_eq!(wrong.name_document().as_deref(), Some("meta-wrong"));
}

/// Only a document has a manifest. A server could add the field to the folder to
/// have it taken for a document, and the folder would never be corrected.
#[test]
fn a_folder_that_claims_a_document_manifest_is_still_the_folder() {
    let mut wrong = WrongName::new(93);
    for junk in [Value::Null, json!({})] {
        let mut answer = wrong.answer.clone();
        answer["results"][0]["projection"]["documentManifest"] = junk;
        let (mut exec, mut held) = (wrong.executor(), HeldProjectionCitations::default());
        let mut warmed = StringSet::new();
        let mut query =
            FetchVerifiedProjectionStep::container_metadata_batch(FOLDER, "meta-wrong", Vec::new());
        let mut deps = sec_deps(&mut exec, &mut wrong.db, None, &mut wrong.rng, &mut held);
        let _ = query.step(&mut deps, None, &mut warmed).unwrap();
        let answer = json_resp(200, &answer);
        let done = query
            .step(&mut deps, Some(Ok(answer)), &mut warmed)
            .unwrap();
        assert!(matches!(done, SyncStepProgress::Done(_)));
        assert_eq!(wrong.name_document().as_deref(), Some(SIGNED));
        let mut listed = get_container(&mut wrong.db, FOLDER).unwrap().unwrap();
        listed.metadata_document_id = Some("meta-wrong".to_owned());
        upsert_container(&mut wrong.db, &listed).unwrap();
    }
}

#[path = "container_role_damaged_name_tests.rs"]
mod container_role_damaged_name_tests;
