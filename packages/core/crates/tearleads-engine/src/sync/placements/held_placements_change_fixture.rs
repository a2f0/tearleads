//! A device that puts a note into a folder or takes it out, and a server that accepts it.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::HttpRequest;
use tearleads_client::schema::ensure_full_database_schema;
use tearleads_sqlite::NativeSqliteConnection;

use super::fixtures::{Device, Note, after};
use crate::blobs::PureRustBulkCrypto;
use crate::sync::document_link_set::{DocumentLinkSetOp, mutate_document_link_set};
use crate::sync::executor::DefaultSyncLaneExecutor;
use crate::sync::projections_wire::HeldProjectionCitations;
use crate::sync::steps::repair::step_repair_stale_tests::lane_of;
use crate::sync::tests::sync_container_query_helpers::encode_document_query_response;
use crate::sync::tests::sync_container_test_helpers::{
    DynamicMockHttp, SplitMixRng, authed_mock_client, status_resp,
};
use crate::test_support::FixedClock;

impl Device {
    /// Alice's other device puts the note into `folder`, or takes it out.
    pub(super) fn relinked(&self, note: &mut Note, op: DocumentLinkSetOp, folder: &str) {
        let mut db = NativeSqliteConnection::open_memory().unwrap();
        ensure_full_database_schema(&mut db, 1_000).unwrap();
        let mut peer = lane_of(&self.world.alice);
        send_change(&mut peer, &mut db, &self.folders(), note, op, folder);
    }

    /// This device does the same.
    pub(super) fn relinks(&mut self, note: &mut Note, op: DocumentLinkSetOp, folder: &str) {
        let folders = self.folders();
        let (lane, db) = (&mut self.lane, &mut self.world.db);
        send_change(lane, db, &folders, note, op, folder);
    }

    /// Both folders, as every device of Alice's has read them.
    pub(super) fn folders(&self) -> [Value; 2] {
        [&self.world.root, &self.world.other].map(|plan| plan.writer_projection.clone())
    }
}

/// Signs and sends the change at the time `after(0)`. The note then has its new head.
pub(super) fn send_change(
    lane: &mut DefaultSyncLaneExecutor,
    db: &mut NativeSqliteConnection,
    folders: &[Value],
    note: &mut Note,
    op: DocumentLinkSetOp,
    folder: &str,
) {
    let head = note.head().clone();
    lane.prime_verified_doc_projection(note.id.clone(), head.clone());
    for folder in folders {
        let id = folder["containerId"].as_str().unwrap().to_owned();
        lane.prime_verified_container_projection(id, folder.clone());
    }
    let mut http = DynamicMockHttp::new(|request: &HttpRequest| {
        if request.url.ends_with("/documents/writer-projections/query") {
            return encode_document_query_response(&head);
        }
        status_resp(200, &json!({ "attachments": [] }))
    });
    let clock = FixedClock(2_000);
    let mut client = authed_mock_client(&mut http, &clock);
    let mut rng = SplitMixRng(0x9EE5 + note.heads.len() as u64);
    let mut citations = HeldProjectionCitations::default();
    let mut ports = crate::sync::MutationPorts::new(
        lane,
        db,
        &mut client,
        &PureRustBulkCrypto,
        &mut rng,
        &mut citations,
    );
    let sent = mutate_document_link_set(&mut ports, &note.id, folder, op, &after(0));
    assert!(sent.unwrap().mutated);
    let next = lane.cached_verified_doc_projection(&note.id).unwrap();
    note.heads.push(next.clone());
}
