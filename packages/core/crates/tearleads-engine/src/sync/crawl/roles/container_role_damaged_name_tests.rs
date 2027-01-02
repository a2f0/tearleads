//! A folder's name whose stored copy cannot be opened any more. The server still
//! has every update of it, so the device can read the name again.

#![allow(clippy::unwrap_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{
    HttpRequest, HttpResponse, PortError, SqlQuery, SqlQueryResult, StoragePort,
};
use tearleads_client::repos::containers::{get_container, upsert_container};
use tearleads_sqlite::NativeSqliteConnection;

use super::super::container_roles_tests::{DEVICE_ID, ORG_ID, USER_ID, as_name_answer, open_db};
use crate::blobs::PureRustBulkCrypto;
use crate::editing::{CONTAINER_METADATA_APP_KIND, rename_container, set_container_icon};
use crate::sync::documents::document_sync_types::WriterKeyIdentity;
use crate::sync::executor::DefaultSyncLaneExecutor;
use crate::sync::proj::projections_citations::HeldProjectionCitations;
use crate::sync::step_doc::DocumentSyncStepMachine;
use crate::sync::step_http::{ConcreteStepPorts, StepRuntimeDeps, SyncStepProgress};
use crate::sync::steps::step_machine_attach_security_tests::SEC_ENV;
use crate::sync::steps::step_machine_repair_fixture::{
    TestActor, build_stale_ancestor_repair_sequence,
};
use crate::sync::{RecordWriter, SyncError, resolve_record_writer};
use crate::test_support::json_resp;
use crate::test_support::{TestRng, seed_container};

pub(super) const KIND: &str = CONTAINER_METADATA_APP_KIND;
const FOLDER: &str = "ctr-leaf-direct";
const NAME: &str = "meta-ctr-leaf-direct";
const NOW: &str = "2026-04-07T00:00:05.000Z";

/// Keeps every update of the name, and serves those after the reader's cursor.
pub(super) struct Server {
    answer: Value,
    signer: String,
    pub(super) updates: Vec<Value>,
    /// How many updates fit on one page.
    pub(super) page_size: usize,
    /// Which request for the updates it refuses, and with what status.
    pub(super) refuses: Option<(usize, u16)>,
    /// Whether it says after every page that there is another one.
    pub(super) endless: bool,
    /// How often the updates of the name were asked for.
    pub(super) reads: usize,
}

impl Server {
    fn new(seed: u8, actor: &TestActor) -> Self {
        let mut rng = TestRng(seed);
        Self {
            answer: build_stale_ancestor_repair_sequence(&mut rng, actor, ORG_ID, NAME, false)
                .current_doc_batch,
            signer: actor.signer_fp.clone(),
            updates: Vec::new(),
            page_size: 100,
            refuses: None,
            endless: false,
            reads: 0,
        }
    }

    fn sync(&mut self, body: &Value) -> Value {
        let cursor = body
            .get("pullCursor")
            .unwrap_or(&body["processedThroughUpdateId"]);
        let read = self
            .updates
            .iter()
            .position(|update| update["id"] == *cursor)
            .map_or(0, |at| at + 1);
        let through = self.updates.len().min(read + self.page_size);
        let page = self.updates[read..through].to_vec();
        let last = through
            .checked_sub(1)
            .and_then(|idx| self.updates.get(idx))
            .map(|update| update["id"].clone());
        let count = if last.is_some() { through } else { 0 };
        let next = if self.endless {
            self.updates.first().map(|update| update["id"].clone())
        } else {
            last.clone().filter(|_| through < self.updates.len())
        };
        let sent = body["outgoingUpdates"]
            .as_array()
            .cloned()
            .unwrap_or_default();
        let accepted: Vec<Value> = sent.iter().map(|update| update["id"].clone()).collect();
        for mut update in sent {
            update["documentId"] = json!(NAME);
            update["accessEpoch"] = json!(1);
            update["authorFingerprint"] = json!(self.signer);
            update["createdAt"] = json!(NOW);
            self.updates.push(update);
        }
        json!({
            "documentId": NAME, "commitLsn": "0/0", "commitLsnMode": "untracked",
            "acceptedOutgoingUpdateIds": accepted, "contentKeyBundles": [], "updates": page,
            "pullPage": { "hasMore": next.is_some(), "nextCursor": next,
                "throughUpdateCount": count, "throughUpdateId": last },
        })
    }

    fn answer(&mut self, request: &HttpRequest) -> HttpResponse {
        let body: Value = serde_json::from_slice(&request.body).unwrap();
        let url = &request.url;
        self.reads += usize::from(url.ends_with("/sync"));
        if url.ends_with("/sync")
            && let Some((_, status)) = self.refuses.take_if(|(read, _)| *read == self.reads)
        {
            let code = (status == 409).then_some("document_sync_state_stale");
            return json_resp(status, &json!({ "error": "refused", "code": code }));
        }
        let answer = if url.ends_with(&format!("/documents/{NAME}/sync")) {
            self.sync(&body)
        } else if url.ends_with("/documents/writer-projections/query") {
            self.answer.clone()
        } else {
            assert!(
                url.ends_with("/containers/writer-projections/query"),
                "unexpected request: {url}"
            );
            as_name_answer(self.answer.clone())
        };
        json_resp(200, &answer)
    }
}

type Incoming = Option<Result<HttpResponse, PortError>>;
type Ports<'a> = ConcreteStepPorts<Storage<'a>, PureRustBulkCrypto, TestRng>;

/// The database of a device while it syncs.
pub(super) struct Storage<'a> {
    db: &'a mut NativeSqliteConnection,
    busy_after: &'a mut Option<usize>,
}

impl StoragePort for Storage<'_> {
    fn exec(&mut self, query: &SqlQuery) -> Result<SqlQueryResult, PortError> {
        if query.sql.contains("FROM \"document_history_checkpoints\"")
            && let Some(left) = self.busy_after.take()
        {
            *self.busy_after = left.checked_sub(1);
            if left == 0 {
                return Err(PortError::Busy("database is locked".to_owned()));
            }
        }
        self.db.exec(query)
    }
}

/// A device of the folder's owner with a database of its own.
pub(super) struct Device {
    /// How often a sync can read the checkpoint before the database is busy, once.
    pub(super) busy_after: Option<usize>,
    db: NativeSqliteConnection,
    exec: DefaultSyncLaneExecutor,
    held: HeldProjectionCitations,
    rng: TestRng,
    seed: &'static str,
}

impl Device {
    fn new(actor: &TestActor, random: u8, seed: &'static str) -> Self {
        let mut db = open_db();
        seed_container(&mut db, FOLDER, ORG_ID, Some("ctr-mid"), false);
        let mut folder = get_container(&mut db, FOLDER).unwrap().unwrap();
        folder.metadata_document_id = Some(NAME.to_owned());
        upsert_container(&mut db, &folder).unwrap();
        let keys = actor.caller_keys.clone();
        let mut exec = DefaultSyncLaneExecutor::new(actor.author.clone(), keys, "documents", 77)
            .with_runtime_peer_seed(seed);
        exec.register_trusted_signer_key(
            WriterKeyIdentity::new(USER_ID, DEVICE_ID, &actor.signer_fp),
            actor.author.signer_public_key.clone(),
        )
        .unwrap();
        Self {
            busy_after: None,
            db,
            exec,
            held: HeldProjectionCitations::default(),
            rng: TestRng(random),
            seed,
        }
    }

    pub(super) fn shown_name(&mut self) -> Option<String> {
        let folder = get_container(&mut self.db, FOLDER).unwrap().unwrap();
        folder.display_name
    }

    pub(super) fn shown_icon(&mut self) -> Option<String> {
        get_container(&mut self.db, FOLDER).unwrap().unwrap().icon
    }

    pub(super) fn writer(&mut self) -> RecordWriter {
        let user = Some(USER_ID);
        resolve_record_writer(&mut self.db, &mut self.rng, KIND, FOLDER, self.seed, user).unwrap()
    }

    pub(super) fn rename(&mut self, name: &str) -> Result<(), String> {
        let writer = self.writer();
        rename_container(
            &mut self.db,
            &mut self.rng,
            FOLDER,
            name,
            &writer,
            None,
            NOW,
        )
        .map(|_| ())
        .map_err(|err| err.to_string())
    }

    pub(super) fn set_icon(&mut self, icon: Option<&str>) {
        let writer = self.writer();
        let (db, rng) = (&mut self.db, &mut self.rng);
        let _ = set_container_icon(db, rng, FOLDER, icon, &writer, None, NOW).unwrap();
    }

    pub(super) fn sync_name(&mut self, server: &mut Server) -> Result<(), String> {
        self.sync_while(server, name_sync(), |_| ())
    }

    /// Runs `sync`, and `meanwhile` before each answer arrives.
    pub(super) fn sync_while(
        &mut self,
        server: &mut Server,
        mut sync: DocumentSyncStepMachine,
        meanwhile: impl FnMut(&mut Self),
    ) -> Result<(), String> {
        self.run(
            server,
            |deps, incoming| sync.step(deps, incoming),
            meanwhile,
        )
    }

    /// Calls `step` until it is done, and `meanwhile` before each answer arrives.
    fn run<T>(
        &mut self,
        server: &mut Server,
        step: impl FnMut(
            &mut StepRuntimeDeps<'_, Ports<'_>>,
            Incoming,
        ) -> Result<SyncStepProgress<T>, SyncError>,
        meanwhile: impl FnMut(&mut Self),
    ) -> Result<T, String> {
        self.run_with_budget(server, 80, step, meanwhile)
    }

    pub(super) fn run_with_budget<T>(
        &mut self,
        server: &mut Server,
        max_steps: usize,
        mut step: impl FnMut(
            &mut StepRuntimeDeps<'_, Ports<'_>>,
            Incoming,
        ) -> Result<SyncStepProgress<T>, SyncError>,
        mut meanwhile: impl FnMut(&mut Self),
    ) -> Result<T, String> {
        let mut incoming = None;
        for _ in 0..max_steps {
            let mut deps = StepRuntimeDeps::<Ports<'_>> {
                exec: &mut self.exec,
                storage: &mut Storage {
                    db: &mut self.db,
                    busy_after: &mut self.busy_after,
                },
                blob_store: None,
                crypto: &PureRustBulkCrypto,
                rng: &mut self.rng,
                held_citations: &mut self.held,
                editing_sessions: None,
                env: SEC_ENV,
            };
            match step(&mut deps, incoming.take()) {
                Ok(SyncStepProgress::NeedHttp(request)) => {
                    incoming = Some(Ok(server.answer(&request)));
                    meanwhile(self);
                }
                Ok(SyncStepProgress::Done(done)) => return Ok(done),
                Err(err) => return Err(err.to_string()),
            }
        }
        panic!("the sync does not end");
    }

    pub(super) fn sql(&mut self, sql: &str) -> SqlQueryResult {
        let query = SqlQuery {
            sql: sql.to_owned(),
            bindings: Vec::new(),
        };
        self.db.exec(&query).unwrap()
    }

    /// Makes the part of the name that the server confirmed unreadable.
    pub(super) fn damage_name(&mut self) {
        let damaged = self.sql("UPDATE document_history_checkpoints SET snapshot = 'AAAA'");
        assert_eq!(damaged.rows_affected, 1);
    }

    /// Makes the changes that wait to be sent unreadable.
    pub(super) fn damage_waiting_changes(&mut self) {
        let damaged = self.sql("UPDATE document_history_updates SET update_data = 'AAAA'");
        assert!(damaged.rows_affected > 0);
    }

    /// Everything that is stored of the name.
    pub(super) fn stored(&mut self) -> [SqlQueryResult; 3] {
        [
            "SELECT * FROM document_history_checkpoints",
            "SELECT * FROM document_history_updates",
            "SELECT app_kind, peer_salt, committed_version, snapshot_end_version FROM documents",
        ]
        .map(|sql| self.sql(sql))
    }
}

pub(super) fn name_sync() -> DocumentSyncStepMachine {
    DocumentSyncStepMachine::new(KIND, FOLDER, NAME)
}

/// A folder that the first device named, and that the second one, with a database of its own,
/// has read and renamed since.
pub(super) fn renamed_elsewhere(seed: u8) -> (Server, Device, Device) {
    let actor = TestActor::new(seed, ORG_ID, USER_ID, DEVICE_ID);
    let mut server = Server::new(seed, &actor);
    let mut first = Device::new(&actor, seed.wrapping_add(1), "the first browser");
    first.rename("Plans").unwrap();
    first.sync_name(&mut server).unwrap();

    let mut second = Device::new(&actor, seed.wrapping_add(2), "the second browser");
    second.sync_name(&mut server).unwrap();
    assert_eq!(second.shown_name().as_deref(), Some("Plans"));
    second.rename("Budget").unwrap();
    second.sync_name(&mut server).unwrap();
    assert_eq!(server.updates.len(), 2);
    assert_eq!(first.shown_name().as_deref(), Some("Plans"));
    server.reads = 0;
    (server, first, second)
}

#[test]
fn a_name_that_was_changed_elsewhere_arrives() {
    let (mut server, mut device, _) = renamed_elsewhere(101);

    assert_eq!(device.sync_name(&mut server), Ok(()));

    assert_eq!(device.shown_name().as_deref(), Some("Budget"));
    assert_eq!(server.reads, 1);
}

#[test]
fn a_damaged_name_is_read_again() {
    let (mut server, mut device, _) = renamed_elsewhere(102);
    device.damage_name();

    assert_eq!(device.sync_name(&mut server), Ok(()));

    assert_eq!(device.shown_name().as_deref(), Some("Budget"));
    assert_eq!(server.reads, 1);
    let ledger = tearleads_client::repos::document_attribution::list_document_verified_attribution(
        &mut device.db,
        KIND,
        FOLDER,
    )
    .unwrap();
    assert_eq!(ledger.len(), server.updates.len());
    assert!(
        ledger.iter().all(|span| {
            span.authority_kind
                == tearleads_client::repos::document_attribution::AttributionAuthorityKind::Direct
                && span.writer_user_id == USER_ID
                && span.server_created_at == NOW
        }),
        "damaged-name recovery must atomically replace document_verified_attribution: {ledger:?}"
    );
}

#[test]
fn a_name_with_a_damaged_update_is_read_again() {
    let (mut server, mut device, _) = renamed_elsewhere(103);
    let _ = device.sql(
        "INSERT INTO document_history_updates (id, app_kind, local_id, update_data, origin, created_at)
         SELECT 'remote:1', app_kind, local_id, 'AAAA', 'remote', updated_at
         FROM document_history_checkpoints",
    );

    assert_eq!(device.sync_name(&mut server), Ok(()));

    assert_eq!(device.shown_name().as_deref(), Some("Budget"));
    let [_, updates, _] = device.stored();
    assert_eq!(updates.rows, []);
}

#[test]
fn a_folder_with_a_damaged_name_can_be_renamed() {
    let (mut server, mut device, mut other) = renamed_elsewhere(104);
    device.damage_name();
    let old_number = device.writer().peer_id;
    device.sync_name(&mut server).unwrap();

    assert_eq!(device.rename("Costs"), Ok(()));
    assert_eq!(device.sync_name(&mut server), Ok(()));
    assert_ne!(device.writer().peer_id, old_number);

    other.sync_name(&mut server).unwrap();
    assert_eq!(other.shown_name().as_deref(), Some("Costs"));
}

#[test]
fn a_change_after_the_name_was_read_again_arrives() {
    let (mut server, mut device, mut other) = renamed_elsewhere(105);
    device.damage_name();
    device.sync_name(&mut server).unwrap();
    other.rename("Costs").unwrap();
    other.sync_name(&mut server).unwrap();

    assert_eq!(device.sync_name(&mut server), Ok(()));

    assert_eq!(device.shown_name().as_deref(), Some("Costs"));
}

#[path = "container_role_damaged_name_edge_tests.rs"]
mod container_role_damaged_name_edge_tests;
