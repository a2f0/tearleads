//! A folder's name that is read in several pages gets its row with the first one, and
//! the person can rename the folder before the second one is there. The number of that
//! change must be one that no earlier copy of the name has used.

#![allow(clippy::unwrap_used)]

use serde_json::Value;
use tearleads_client::ports::{SqlQuery, StoragePort};
use tearleads_client::repos::history::list_queued_history_updates;
use tearleads_client::schema::ensure_full_database_schema;
use tearleads_sqlite::NativeSqliteConnection;

use crate::blobs::PureRustBulkCrypto;
use crate::crdt::{create_document_with_peer_id, decode_base64, import_update_slice};
use crate::editing::{CONTAINER_METADATA_APP_KIND, rename_container};
use crate::sync::documents::document_sync_types::{
    DocumentSyncPullPageWire, DocumentSyncResponseWire,
};
use crate::sync::proj::projections_logs::RecoveredDocumentDeks;
use crate::sync::proj::projections_wire::HeldProjectionCitations;
use crate::sync::steps::doc::step_doc_pull_dek::{
    PullPageContext, PulledDocScope, PulledPageStepOutcome, apply_pulled_page_and_next_frontier,
};
use crate::sync::steps::doc::step_doc_verify::build_raw_pull_frontier;
use crate::sync::steps::repair::step_repair_stale_tests::lane_of;
use crate::sync::steps::step_http::{ConcreteStepPorts, StepHttpEnv, StepRuntimeDeps};
use crate::sync::tests::sync_container_test_helpers::{UserActor, make_root_plan};
use crate::sync::trust::served_organization_tests::fixtures::NOW;
use crate::sync::trust::served_organization_tests::{DOCUMENT, FOLDER, HOME, document_in};
use crate::sync::{RecordWriter, derive_record_peer_id, resolve_record_writer};
use crate::test_support::{TestRng, seed_container};

const SEED: &str = "the seed that the browser kept";
const PARENT: &str = "ctr-parent";

/// The name of a folder, as the server serves it to its owner.
struct Name {
    owner: UserActor,
    projection: Value,
}

impl Name {
    fn new() -> Self {
        let mut rng = TestRng(41);
        let owner = UserActor::new(&mut rng, HOME, "alice", "dev-a");
        let folder = make_root_plan(&mut rng, HOME, FOLDER, &owner);
        let projection = document_in(&owner, &folder.writer_projection);
        Self { owner, projection }
    }

    /// Stores one page. `next` is where the page after it starts.
    fn read_page(&self, db: &mut NativeSqliteConnection, random: u8, next: Option<&str>) {
        let page = PullPageContext {
            base_frontier: build_raw_pull_frontier(
                DOCUMENT,
                crate::sync::held_placements::VerifiedDocumentHeadRef::from_verified(
                    &self.projection,
                ),
            )
            .unwrap(),
            sent_cursor: None,
            response: DocumentSyncResponseWire {
                document_id: DOCUMENT.to_owned(),
                accepted_outgoing_update_ids: Vec::new(),
                accepted_outgoing_update_created_at: None,
                commit_lsn: Some("0/1".to_owned()),
                commit_lsn_tracked: true,
                content_key_bundles: Vec::new(),
                pull_page: DocumentSyncPullPageWire {
                    has_more: next.is_some(),
                    next_cursor: next.map(str::to_owned),
                    processed_cursor_missing: false,
                    committed_version_vector: None,
                    through_update_count: 0,
                    through_update_id: None,
                },
                updates: Vec::new(),
            },
            is_first_page: next.is_some(),
            page_count: 0,
            held: crate::sync::trust::held_people::HeldPeople::default(),
            warmed_claim_authors: false,
        };
        let mut deps = StepRuntimeDeps::<
            ConcreteStepPorts<NativeSqliteConnection, PureRustBulkCrypto, TestRng>,
        > {
            exec: &mut lane_of(&self.owner).with_runtime_peer_seed(SEED),
            storage: db,
            blob_store: None,
            crypto: &PureRustBulkCrypto,
            rng: &mut TestRng(random),
            held_citations: &mut HeldProjectionCitations::default(),
            editing_sessions: None,
            env: StepHttpEnv {
                api_origin: "https://api.tearleads.test",
                bearer_token: None,
                now_ms: 1_000,
                now_iso: NOW,
            },
        };
        let doc = PulledDocScope {
            app_kind: CONTAINER_METADATA_APP_KIND,
            local_id: FOLDER,
            document_id: DOCUMENT,
            doc_head: crate::sync::held_placements::VerifiedDocumentHeadRef::from_verified(
                &self.projection,
            ),
        };
        let empty_warmed = tearleads_core::canonical::StringSet::new();
        let following = apply_pulled_page_and_next_frontier(
            &mut deps,
            &doc,
            page,
            &RecoveredDocumentDeks::default(),
            &empty_warmed,
        )
        .unwrap();
        assert_eq!(
            matches!(following, PulledPageStepOutcome::NextPage(..)),
            next.is_some()
        );
    }

    /// A device with a new database that has read the first of two pages.
    fn half_read(&self, random: u8) -> NativeSqliteConnection {
        let mut db = NativeSqliteConnection::open_memory().unwrap();
        ensure_full_database_schema(&mut db, 1_000).unwrap();
        // A folder without a parent cannot be renamed.
        seed_container(&mut db, PARENT, HOME, None, true);
        seed_container(&mut db, FOLDER, HOME, Some(PARENT), false);
        self.read_page(&mut db, random, Some("page-2"));
        db
    }
}

/// The number under which the next change of the name is written.
fn writer(db: &mut NativeSqliteConnection) -> RecordWriter {
    let kind = CONTAINER_METADATA_APP_KIND;
    resolve_record_writer(db, &mut TestRng(90), kind, FOLDER, SEED, Some("alice")).unwrap()
}

/// The number that every database with this seed derives for the name.
fn number_without_salt() -> u64 {
    derive_record_peer_id(SEED, Some("alice"), FOLDER, None).unwrap()
}

#[test]
fn a_name_that_is_changed_between_two_pages_gets_another_number_in_a_new_database() {
    let name = Name::new();
    let numbers = [1, 2].map(|random| {
        let mut db = name.half_read(random);
        let writer = writer(&mut db);
        assert_eq!(writer.new_row_salt, None, "the first page made the row");
        let _ = rename_container(
            &mut db,
            &mut TestRng(3),
            FOLDER,
            "Plans",
            &writer,
            None,
            NOW,
        )
        .unwrap();

        let waiting = list_queued_history_updates(&mut db, CONTAINER_METADATA_APP_KIND, FOLDER);
        let written = create_document_with_peer_id(9).unwrap();
        for update in waiting.unwrap() {
            import_update_slice(&written, &decode_base64(&update.update_data).unwrap()).unwrap();
        }
        assert!(written.oplog_vv().get(&writer.peer_id).is_some());
        writer.peer_id
    });

    assert_ne!(numbers[0], numbers[1]);
    assert!(!numbers.contains(&number_without_salt()));
}

#[test]
fn the_pages_after_the_first_keep_the_number() {
    let name = Name::new();
    let mut db = name.half_read(1);
    let before = writer(&mut db);

    name.read_page(&mut db, 2, None);

    assert_eq!(writer(&mut db), before);
}

#[test]
fn a_record_without_a_salt_goes_on_without_one() {
    let name = Name::new();
    let mut db = name.half_read(1);
    let query = SqlQuery {
        sql: r#"UPDATE "documents" SET peer_salt = NULL"#.to_owned(),
        bindings: Vec::new(),
    };
    let _ = db.exec(&query).unwrap();

    name.read_page(&mut db, 2, None);

    assert_eq!(writer(&mut db).peer_id, number_without_salt());
}
