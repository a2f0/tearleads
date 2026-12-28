//! Production Protobuf `EngineSyncService/SyncStep` and
//! `DocumentSyncStepMachine` hot-path benchmarks.
//!
//! Unlike [`crate::suites_engine_sync`], which drives `SimDevice`'s cached-key
//! `SimLaneExecutor`, these cases run the full shipped `tearleads-runtime`
//! Protobuf RPC dispatcher (`SyncStep` + `SyncDeliverHttpResponse`) over
//! `AppWorld` and `AppDevice` (including the simulator's in-process HTTP server
//! inside `sync_step`):
//! - `proto-step-push`: Protobuf framing, `WasmSyncRuntime`,
//!   `DocumentSyncStepMachine` (reusing the cached verified projection),
//!   ML-DSA-87 signing, and encrypted `ChaCha20` SQLite I/O.
//! - `proto-step-pull-apply`: fetches and verifies the live document projection,
//!   recovers keys, verifies ML-DSA-87 update signatures, decrypts, applies to
//!   Loro, projects, and updates FTS5.
//! - `proto-step-pull-idle`: fetches and verifies the live document projection
//!   and runs an empty `POST /documents/:documentId/sync` convergence check.

use std::collections::HashMap;
use std::fmt::Write as _;

use tearleads_proto::engine::v1 as pb;
use tearleads_sim::{AppWorld, RequestBudget, RequestMark};

use crate::bench_case::{BenchCase, BenchCaseMeta, PhasedOp, meta};
use crate::engine_fixture::{ENGINE_SUITE, method};
use crate::suites_engine_sync::sim;

const WORLD_SEED: u64 = 0x7EA2_0401;
const WRITER: &str = "writer";
const READER: &str = "reader";

const PROTO_PUSH_BATCH: u32 = 20;
const PROTO_PULL_BATCH: u32 = 20;
const PROTO_IDLE_BATCH: u32 = 25;

const DOCUMENT_SYNC_ROUTE: &str = "POST /documents/:documentId/sync";
const DOCUMENT_PROJECTION_ROUTE: &str = "POST /documents/writer-projections/query";

pub(crate) const PROTO_SYNC_CASES: &[BenchCaseMeta] = &[
    meta("engine.sync.proto-step-push", PROTO_PUSH_BATCH),
    meta("engine.sync.proto-step-pull-apply", PROTO_PULL_BATCH),
    meta("engine.sync.proto-step-pull-idle", PROTO_IDLE_BATCH),
];

#[derive(Clone, Copy)]
enum ProtoSyncMode {
    Push,
    PullApply,
    PullIdle,
}

impl ProtoSyncMode {
    const fn timed_device(self) -> &'static str {
        match self {
            Self::Push | Self::PullIdle => WRITER,
            Self::PullApply => READER,
        }
    }

    const fn devices(self) -> &'static [&'static str] {
        match self {
            Self::Push | Self::PullIdle => &[WRITER],
            Self::PullApply => &[WRITER, READER],
        }
    }

    fn request_budget(self) -> RequestBudget {
        match self {
            Self::Push => RequestBudget::none().exactly(DOCUMENT_SYNC_ROUTE, 1),
            Self::PullApply | Self::PullIdle => RequestBudget::none()
                .exactly(DOCUMENT_PROJECTION_ROUTE, 1)
                .exactly(DOCUMENT_SYNC_ROUTE, 1),
        }
    }
}

fn server_updates(world: &AppWorld, doc_id: &str) -> Result<usize, String> {
    let server = sim("lock server", world.server())?;
    server
        .documents
        .get(doc_id)
        .map(|doc| doc.updates.len())
        .ok_or_else(|| format!("simulated server lost document {doc_id}"))
}

fn drive_document_sync_cycle(
    world: &mut AppWorld,
    device_name: &str,
) -> Result<pb::SyncStatus, String> {
    let device = sim("device lookup", world.device(device_name))?;
    let initial = sim("proto SyncStep", device.sync_step())?;
    let (delivered, final_status) = sim("deliver HTTP", device.deliver_pending_http())?;
    let status = final_status.unwrap_or(initial);
    if delivered == 0 {
        return Err(format!(
            "{device_name}: proto SyncStep emitted no HTTP exchange (lane errors: {:?})",
            status.last_lane_errors
        ));
    }
    Ok(status)
}

/// Settled `AppWorld` rebuilt from the same seed every `period` iterations so
/// CRDT history depth stays bounded across sample batches.
struct RebuiltAppWorld {
    device_names: &'static [&'static str],
    period: u64,
    iteration: u64,
    world: Option<AppWorld>,
    doc_id: String,
    text: String,
}

impl RebuiltAppWorld {
    fn new(device_names: &'static [&'static str], period: u32) -> Self {
        Self {
            device_names,
            period: u64::from(period.max(1)),
            iteration: 0,
            world: None,
            doc_id: String::new(),
            text: String::new(),
        }
    }

    fn begin(&mut self) -> Result<(String, u64), String> {
        let step = self.iteration % self.period;
        if step == 0 {
            self.world = None;
            let mut world = sim(
                "AppWorld setup",
                AppWorld::new(WORLD_SEED, self.device_names),
            )?;
            let folder_id = sim("add folder", world.add_folder("Bench"))?;
            let initial_text = "Proto SyncStep benchmark note\nInitial paragraph.".to_owned();
            let doc_id = sim("add note", world.add_note(&folder_id, &initial_text))?;
            sim("start and settle world", world.start_all())?;
            self.doc_id = doc_id;
            self.text = initial_text;
            self.world = Some(world);
        }
        Ok((self.doc_id.clone(), step))
    }

    fn current(&mut self) -> Result<&mut AppWorld, String> {
        self.world
            .as_mut()
            .ok_or_else(|| "no AppWorld fixture was built".to_owned())
    }

    fn next_text(&mut self, step: u64) -> String {
        let _ = write!(self.text, "\nstep-{step}");
        self.text.clone()
    }

    fn finish(&mut self) {
        self.iteration = self.iteration.saturating_add(1);
    }
}

struct ProtoSyncOp {
    mode: ProtoSyncMode,
    fixture: RebuiltAppWorld,
    doc_id: String,
    expected_updates: usize,
    expected_text: String,
    request_mark: Option<RequestMark>,
    last_lane_errors: HashMap<String, String>,
}

impl ProtoSyncOp {
    fn new(mode: ProtoSyncMode, batch: u32) -> Self {
        Self {
            mode,
            fixture: RebuiltAppWorld::new(mode.devices(), batch),
            doc_id: String::new(),
            expected_updates: 0,
            expected_text: String::new(),
            request_mark: None,
            last_lane_errors: HashMap::new(),
        }
    }
}

impl PhasedOp for ProtoSyncOp {
    fn prepare(&mut self) -> Result<(), String> {
        let (doc_id, step) = self.fixture.begin()?;
        self.doc_id.clone_from(&doc_id);
        match self.mode {
            ProtoSyncMode::Push => {
                let next_text = self.fixture.next_text(step);
                let world = self.fixture.current()?;
                self.expected_updates = server_updates(world, &doc_id)? + 1;
                let writer = sim("writer lookup", world.device(WRITER))?;
                writer.discard_pending_ws_frames();
                sim(
                    "local edit without step",
                    writer.write_text_without_step(&doc_id, &next_text),
                )?;
            }
            ProtoSyncMode::PullApply => {
                let next_text = self.fixture.next_text(step);
                let world = self.fixture.current()?;
                {
                    let writer = sim("writer lookup", world.device(WRITER))?;
                    sim(
                        "writer edit",
                        writer.write_text_without_step(&doc_id, &next_text),
                    )?;
                }
                let _ = drive_document_sync_cycle(world, WRITER)?;
                let reader = sim("reader lookup", world.device(READER))?;
                reader.discard_pending_ws_frames();
                let _ = sim(
                    "queue reader document sync",
                    reader.request_document_sync(&doc_id, &doc_id),
                )?;
                self.expected_text = next_text;
            }
            ProtoSyncMode::PullIdle => {
                if step == 0 {
                    let first_text = self.fixture.next_text(0);
                    let world = self.fixture.current()?;
                    {
                        let writer = sim("writer lookup", world.device(WRITER))?;
                        sim(
                            "seed synced edit",
                            writer.write_text_without_step(&doc_id, &first_text),
                        )?;
                    }
                    let _ = drive_document_sync_cycle(world, WRITER)?;
                }
                let world = self.fixture.current()?;
                self.expected_updates = server_updates(world, &doc_id)?;
                let writer = sim("writer lookup", world.device(WRITER))?;
                writer.discard_pending_ws_frames();
                let _ = sim(
                    "queue idle document sync",
                    writer.request_document_sync(&doc_id, &doc_id),
                )?;
            }
        }
        let world = self.fixture.current()?;
        self.request_mark = Some(sim("mark requests", world.mark_requests())?);
        Ok(())
    }

    fn run(&mut self) -> Result<(), String> {
        let world = self.fixture.current()?;
        let status = drive_document_sync_cycle(world, self.mode.timed_device())?;
        self.last_lane_errors = status.last_lane_errors;
        Ok(())
    }

    fn verify(&mut self) -> Result<(), String> {
        let mark = self
            .request_mark
            .take()
            .ok_or_else(|| "missing request mark from prepare".to_owned())?;
        let lane_errors = std::mem::take(&mut self.last_lane_errors);
        let device_name = self.mode.timed_device();
        let world = self.fixture.current()?;
        if !lane_errors.is_empty() {
            return Err(format!(
                "{device_name}: proto SyncStep recorded lane errors: {lane_errors:?}"
            ));
        }
        sim(
            "check exact sync request budget",
            world.check_requests(
                device_name,
                mark,
                "proto SyncStep",
                &self.mode.request_budget(),
            ),
        )?;
        match self.mode {
            ProtoSyncMode::Push | ProtoSyncMode::PullIdle => {
                let committed = server_updates(world, &self.doc_id)?;
                self.fixture.finish();
                if committed != self.expected_updates {
                    return Err(format!(
                        "server holds {committed} updates, expected {}",
                        self.expected_updates
                    ));
                }
            }
            ProtoSyncMode::PullApply => {
                let reader = sim("reader lookup", world.device(READER))?;
                let read: pb::ReadDocumentResponse = sim(
                    "reader ReadDocument",
                    reader.call(
                        method::READ_DOCUMENT,
                        &pb::ReadDocumentRequest {
                            local_id: self.doc_id.clone(),
                        },
                    ),
                )?;
                self.fixture.finish();
                if read.text != self.expected_text {
                    return Err(format!(
                        "reader text mismatch after pull-apply (len {} vs expected {})",
                        read.text.len(),
                        self.expected_text.len()
                    ));
                }
            }
        }
        Ok(())
    }
}

/// Builds the Protobuf `EngineSyncService/SyncStep` benchmark cases.
pub(crate) fn push_proto_sync_cases(cases: &mut Vec<BenchCase>) {
    for (id, mode, batch) in [
        (
            "engine.sync.proto-step-push",
            ProtoSyncMode::Push,
            PROTO_PUSH_BATCH,
        ),
        (
            "engine.sync.proto-step-pull-apply",
            ProtoSyncMode::PullApply,
            PROTO_PULL_BATCH,
        ),
        (
            "engine.sync.proto-step-pull-idle",
            ProtoSyncMode::PullIdle,
            PROTO_IDLE_BATCH,
        ),
    ] {
        cases.push(BenchCase::phased(
            id,
            ENGINE_SUITE,
            batch,
            ProtoSyncOp::new(mode, batch),
        ));
    }
}
