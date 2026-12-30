//! What a pulled page writes when it carries nothing new, and that a page
//! which is nearly that is not taken for one.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::{BTreeMap, BTreeSet};

use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::{
    documents::{DocumentRecord, get_document, get_document_projection, upsert_document},
    history::{
        DocumentHistoryUpdate, HistoryUpdateState, append_history_updates,
        has_queued_history_updates,
    },
    search::search_documents_hybrid,
    verdicts::{DocumentSyncProgress, get_document_sync_progress, list_final_void_update_ids},
};
use tearleads_core::canonical::StringMap;
use tearleads_core::pqc::ml_dsa87_keygen;
use tearleads_sqlite::NativeSqliteConnection;

use super::sync_document_voids_tests::{
    build_encrypted_wire_update, make_apply_input, make_doc_auths, make_single_dek,
    make_writer_keys,
};
use crate::blobs::PureRustBulkCrypto;
use crate::crdt::{
    create_document_with_peer_id,
    document_shape::{initialize_document_kind, set_document_text, write_structured_fields},
    encode_base64, encode_version_vector, export_updates_since,
};
use crate::materializer::DocumentMaterializationInput;
use crate::sync::{
    document_pull::{
        AppliedPullPageOutcome, ApplyPulledPageInput, DOCUMENT_VERDICT_JUDGE,
        judge_and_apply_pulled_document_page,
    },
    document_sync_wire::{
        DocumentSyncPullPageWire, DocumentSyncResponseWire, DocumentSyncUpdateWire,
        DocumentWriteAuthorizationEvidence, WriterKeyMap,
    },
    projections_logs::RecoveredDocumentDeks,
    tail_settlement::reconstruct_document_from_storage,
};
use crate::test_support::{TempTestDir, TestRng, open_chacha_db};

const APP: &str = "notes";
const DOC: &str = "doc-idle";
const LOCAL: &str = "loc-idle";
const DEK: [u8; 32] = [0x8c; 32];
/// The peer the reader writes as, which `make_apply_input` applies pages with.
const OWN_PEER: u64 = 999;
const FIRST_UPDATE: &str = "11111111-1111-4111-8111-111111111111";
const SECOND_UPDATE: &str = "22222222-2222-4222-8222-222222222222";
/// Where the document is linked when the first page arrives.
const HOME: (&str, &str) = ("ctr-home", "org-1");

/// A device that has pulled one update of a document another device writes.
struct Reader {
    _dir: TempTestDir,
    db: NativeSqliteConnection,
    rng: TestRng,
    writer_public: Vec<u8>,
    writer_secret: Vec<u8>,
    deks: RecoveredDocumentDeks,
    writer_keys: WriterKeyMap,
    auths: StringMap<DocumentWriteAuthorizationEvidence>,
    author: loro::LoroDoc,
    clock: u32,
}

impl Reader {
    /// Pulls the first page of a document of `kind` holding `text`.
    fn new(kind: &str, text: &str) -> Self {
        let dir = TempTestDir::new("idle-pull");
        let db = open_chacha_db(&dir, "idle.db", 0x59);
        let (writer_public, writer_secret) = ml_dsa87_keygen(&[0x67; 32]).unwrap();
        let author = create_document_with_peer_id(303).unwrap();
        initialize_document_kind(&author, kind).unwrap();
        if kind == "contact" {
            let mut patch = StringMap::new();
            patch.insert("firstName".to_owned(), Some(text.to_owned()));
            write_structured_fields(&author, &patch).unwrap();
        } else {
            set_document_text(&author, text).unwrap();
        }
        let mut reader = Self {
            _dir: dir,
            db,
            rng: TestRng(31),
            writer_keys: make_writer_keys("writer-1", "dev-1", writer_public.clone()),
            writer_public,
            writer_secret,
            deks: make_single_dek(DEK),
            auths: make_doc_auths(DOC, "org-1", "writer-1", "write"),
            author,
            clock: 0,
        };
        let first = export_updates_since(&reader.author, None).unwrap();
        let first = reader.seal(FIRST_UPDATE, &first, false);
        let applied = reader.apply(&page(vec![first], (FIRST_UPDATE, 1), "0/10"), HOME);
        assert_eq!(applied.accepted_update_ids, vec![FIRST_UPDATE]);
        reader
    }

    fn seal(&mut self, id: &str, update: &[u8], tampered: bool) -> DocumentSyncUpdateWire {
        build_encrypted_wire_update(
            &mut self.rng,
            DOC,
            "org-1",
            id,
            1,
            &DEK,
            update,
            &self.writer_public,
            &self.writer_secret,
            tampered,
        )
    }

    /// The author's next update, which makes the document's text `text`.
    fn next_update(&mut self, text: &str, tampered: bool) -> DocumentSyncUpdateWire {
        let held = encode_version_vector(&self.author);
        set_document_text(&self.author, text).unwrap();
        let update = export_updates_since(&self.author, Some(&held)).unwrap();
        self.seal(SECOND_UPDATE, &update, tampered)
    }

    /// Applies `response` a second after the page before it, as the sync step
    /// does: with the cursor the device holds, and the placement it verified.
    fn apply(
        &mut self,
        response: &DocumentSyncResponseWire,
        (container_id, organization_id): (&str, &str),
    ) -> AppliedPullPageOutcome {
        self.clock += 1;
        let now_iso = format!("2026-04-01T00:00:{:02}.000Z", self.clock);
        let sent = self.progress().and_then(|row| row.through_update_id);
        let placement = DocumentMaterializationInput {
            local_id: LOCAL,
            document_id: Some(DOC),
            container_id: Some(container_id),
            organization_id: Some(organization_id),
            icon: None,
            updated_at: &now_iso,
        };
        judge_and_apply_pulled_document_page(
            &mut self.db,
            &PureRustBulkCrypto,
            response,
            &ApplyPulledPageInput {
                sent_processed_cursor: sent.as_deref(),
                projection_metadata: Some(&placement),
                ..make_apply_input(
                    LOCAL,
                    &self.deks,
                    &self.writer_keys,
                    &self.auths,
                    None,
                    &now_iso,
                )
            },
        )
        .unwrap()
    }

    fn progress(&mut self) -> Option<DocumentSyncProgress> {
        get_document_sync_progress(&mut self.db, APP, LOCAL).unwrap()
    }

    fn record(&mut self) -> DocumentRecord {
        get_document(&mut self.db, APP, LOCAL).unwrap().unwrap()
    }

    fn finds(&mut self, term: &str) -> bool {
        !search_documents_hybrid(&mut self.db, term, 10)
            .unwrap()
            .is_empty()
    }

    fn rows(&mut self, sql: String) -> Vec<BTreeMap<String, SqlValue>> {
        let query = SqlQuery {
            sql,
            bindings: Vec::new(),
        };
        self.db
            .exec(&query)
            .unwrap()
            .rows
            .iter()
            .map(|row| {
                row.columns
                    .iter()
                    .map(|(name, value)| (name.clone(), value.clone()))
                    .collect()
            })
            .collect()
    }

    /// Every stored row of every table, the FTS5 shadow tables included.
    fn stored(&mut self) -> BTreeMap<String, Vec<BTreeMap<String, SqlValue>>> {
        let tables = self.rows(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND sql NOT LIKE 'CREATE VIRTUAL%'"
                .to_owned(),
        );
        tables
            .iter()
            .map(|table| {
                let SqlValue::Text(name) = &table["name"] else {
                    panic!("a table has no name");
                };
                (
                    name.clone(),
                    self.rows(format!(r#"SELECT * FROM "{name}""#)),
                )
            })
            .collect()
    }

    /// The `table.column`s in which applying `response` changed a stored row,
    /// with a bare `table` for one that gained or lost rows.
    fn changes(
        &mut self,
        response: &DocumentSyncResponseWire,
        placement: (&str, &str),
    ) -> BTreeSet<String> {
        let before = self.stored();
        let _ = self.apply(response, placement);
        let mut changed = BTreeSet::new();
        for (table, rows) in self.stored() {
            let old = &before[&table];
            if old.len() != rows.len() {
                let _ = changed.insert(table);
                continue;
            }
            for (old, new) in old.iter().zip(&rows) {
                for (column, value) in new {
                    if old[column] != *value {
                        let _ = changed.insert(format!("{table}.{column}"));
                    }
                }
            }
        }
        changed
    }
}

fn page(
    updates: Vec<DocumentSyncUpdateWire>,
    (through_update_id, through_update_count): (&str, i64),
    commit_lsn: &str,
) -> DocumentSyncResponseWire {
    DocumentSyncResponseWire {
        document_id: DOC.to_owned(),
        accepted_outgoing_update_ids: Vec::new(),
        accepted_outgoing_update_created_at: None,
        commit_lsn: Some(commit_lsn.to_owned()),
        commit_lsn_tracked: true,
        content_key_bundles: Vec::new(),
        pull_page: DocumentSyncPullPageWire {
            through_update_count,
            through_update_id: Some(through_update_id.to_owned()),
            ..DocumentSyncPullPageWire::default()
        },
        updates,
    }
}

/// The page a server answers with when the reader already has everything.
fn idle_page() -> DocumentSyncResponseWire {
    page(Vec::new(), (FIRST_UPDATE, 1), "0/10")
}

fn names(expected: &[&str]) -> BTreeSet<String> {
    expected.iter().map(|name| (*name).to_owned()).collect()
}

#[test]
fn an_idle_page_moves_the_times_that_order_lists_and_nothing_else() {
    let mut note = Reader::new("note", "Harbour inspection");
    assert_eq!(
        note.changes(&idle_page(), HOME),
        names(&["document_projection.updated_at", "documents.updated_at"])
    );
    assert_eq!(note.record().updated_at, "2026-04-01T00:00:02.000Z");
    assert!(note.finds("harbour"));

    let mut contact = Reader::new("contact", "Ingrid");
    assert_eq!(
        contact.changes(&idle_page(), HOME),
        names(&[
            "contact_projection.updated_at",
            "document_projection.updated_at",
            "documents.updated_at",
        ])
    );
    assert!(contact.finds("ingrid"));
}

#[test]
fn a_page_with_one_update_is_applied_everywhere() {
    let mut reader = Reader::new("note", "Harbour inspection");
    let _ = reader.apply(&idle_page(), HOME);
    let committed = reader.record().committed_version;
    // The title stays, so nothing in the summary row but its time moves.
    let update = reader.next_update("Harbour inspection\npostponed", false);
    let applied = reader.apply(&page(vec![update], (SECOND_UPDATE, 2), "0/20"), HOME);

    assert_eq!(applied.accepted_update_ids, vec![SECOND_UPDATE]);
    assert!(reader.finds("postponed"));
    assert!(reader.finds("harbour"));
    assert_eq!(
        reader.rows(r#"SELECT text FROM "document_projection_text""#.to_owned())[0]["text"],
        SqlValue::Text("Harbour inspection\npostponed".to_owned())
    );
    let record = reader.record();
    let frontier = encode_version_vector(&reader.author);
    assert_ne!(record.committed_version, committed);
    assert_eq!(record.committed_version, Some(frontier.clone()));
    assert_eq!(record.snapshot_end_version, frontier);
    let progress = reader.progress().unwrap();
    assert_eq!(progress.through_update_id.as_deref(), Some(SECOND_UPDATE));
    assert_eq!(progress.through_version, Some(frontier));
}

#[test]
fn a_page_that_only_moves_a_cursor_still_moves_it() {
    let mut reader = Reader::new("note", "Harbour inspection");
    let mut moved = names(&["document_projection.updated_at", "documents.updated_at"]);

    // The server's commit position.
    let mut response = page(Vec::new(), (FIRST_UPDATE, 1), "0/20");
    let _ = moved.insert("documents.last_commit_lsn".to_owned());
    assert_eq!(reader.changes(&response, HOME), moved);
    assert_eq!(reader.record().last_commit_lsn.as_deref(), Some("0/20"));

    // The update the reader has processed everything through.
    response = page(Vec::new(), (SECOND_UPDATE, 2), "0/30");
    let _ = reader.apply(&response, HOME);
    let progress = reader.progress().unwrap();
    assert_eq!(progress.through_update_id.as_deref(), Some(SECOND_UPDATE));
    assert_eq!(progress.through_update_count, Some(2));

    // The place to continue a pull that has more pages, and its end.
    response.pull_page.has_more = true;
    response.pull_page.next_cursor = Some("page-2".to_owned());
    assert!(reader.apply(&response, HOME).has_more);
    assert_eq!(reader.record().pull_continuation.as_deref(), Some("page-2"));
    assert_eq!(
        reader.progress().unwrap().pull_judge.as_deref(),
        Some(DOCUMENT_VERDICT_JUDGE)
    );
    let _ = reader.apply(&page(Vec::new(), (SECOND_UPDATE, 2), "0/30"), HOME);
    assert_eq!(reader.record().pull_continuation, None);
    assert_eq!(reader.progress().unwrap().pull_judge, None);
}

#[test]
fn a_page_after_an_access_change_keeps_it_and_moves_the_document() {
    let mut reader = Reader::new("note", "Harbour inspection");
    // The sync step stores a rekeyed document's access state by itself.
    let rekeyed = DocumentRecord {
        access_epoch: 2,
        access_state_hash: Some("7".repeat(64)),
        effective_access_level: "admin".to_owned(),
        ..reader.record()
    };
    assert!(upsert_document(&mut reader.db, &rekeyed).unwrap());

    for (container_id, organization_id) in [("ctr-moved", "org-1"), ("ctr-moved", "org-2")] {
        let _ = reader.apply(&idle_page(), (container_id, organization_id));
        let stored = get_document_projection(&mut reader.db, LOCAL)
            .unwrap()
            .unwrap();
        assert_eq!(stored.container_id.as_deref(), Some(container_id));
        assert_eq!(stored.organization_id.as_deref(), Some(organization_id));
    }
    let updated_at = reader.record().updated_at;
    assert_eq!(updated_at, "2026-04-01T00:00:03.000Z");
    assert_eq!(
        reader.record(),
        DocumentRecord {
            updated_at,
            ..rekeyed
        }
    );
}

#[test]
fn a_page_whose_only_update_is_rejected_records_the_rejection() {
    let mut reader = Reader::new("note", "Harbour inspection");
    let committed = reader.record().committed_version;
    let update = reader.next_update("Harbour inspection\npostponed", true);
    let applied = reader.apply(&page(vec![update], (SECOND_UPDATE, 2), "0/20"), HOME);

    assert_eq!(applied.accepted_update_ids, Vec::<String>::new());
    assert_eq!(applied.voided_update_ids, vec![SECOND_UPDATE]);
    assert_eq!(
        list_final_void_update_ids(&mut reader.db, DOC, DOCUMENT_VERDICT_JUDGE).unwrap(),
        vec![SECOND_UPDATE]
    );
    let progress = reader.progress().unwrap();
    assert_eq!(progress.through_update_id.as_deref(), Some(SECOND_UPDATE));
    assert_eq!(reader.record().committed_version, committed);
    assert!(!reader.finds("postponed"));
    assert!(reader.finds("harbour"));
}

#[test]
fn an_idle_page_projects_a_pending_local_edit_and_leaves_it_queued() {
    let mut reader = Reader::new("note", "Harbour inspection");
    let before = reader.record();
    // An edit that reached the history, but not the projections.
    let local = reconstruct_document_from_storage(&mut reader.db, APP, LOCAL, OWN_PEER)
        .unwrap()
        .doc;
    let held = encode_version_vector(&local);
    set_document_text(&local, "Harbour inspection\nrescheduled").unwrap();
    append_history_updates(
        &mut reader.db,
        &[DocumentHistoryUpdate {
            id: "local:edit-1".to_owned(),
            app_kind: APP.to_owned(),
            local_id: LOCAL.to_owned(),
            update_data: encode_base64(&export_updates_since(&local, Some(&held)).unwrap()),
            created_at: "2026-04-01T00:00:01.500Z".to_owned(),
            state: HistoryUpdateState::QueuedLocal {
                update_id: "33333333-3333-4333-8333-333333333333".to_owned(),
                partial: None,
                rekey_count: 0,
            },
        }],
    )
    .unwrap();
    assert!(!reader.finds("rescheduled"));

    let _ = reader.apply(&idle_page(), HOME);
    assert!(reader.finds("rescheduled"));
    assert!(has_queued_history_updates(&mut reader.db, APP, LOCAL).unwrap());
    let after = reader.record();
    assert_ne!(after.snapshot_end_version, before.snapshot_end_version);
    assert_eq!(after.committed_version, before.committed_version);
}
