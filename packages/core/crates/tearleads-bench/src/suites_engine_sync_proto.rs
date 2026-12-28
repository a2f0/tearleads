//! Production Protobuf `EngineSyncService/SyncStep` and
//! `DocumentSyncStepMachine` hot-path benchmarks.
//!
//! Unlike [`crate::suites_engine_sync`], which drives `SimDevice`'s cached-key
//! `SimLaneExecutor`, these cases run the full shipped `tearleads-runtime`
//! Protobuf RPC dispatcher (`SyncStep` + `SyncDeliverHttpResponse`) over
//! `AppWorld` and `AppDevice`: Protobuf framing, verified projection checks,
//! key recovery, `DocumentSyncStepMachine`, ML-DSA-87 signing/verification,
//! Loro reconstruction, FTS5 indexing, and encrypted `ChaCha20` SQLite I/O.

use std::fmt::Write as _;

use tearleads_proto::engine::v1 as pb;
use tearleads_sim::AppWorld;

use crate::bench_case::{BenchCase, BenchCaseMeta, PhasedOp, meta};
use crate::engine_fixture::{ENGINE_SUITE, method};
use crate::suites_engine_sync::sim;

const WORLD_SEED: u64 = 0x7EA2_0401;
const WRITER: &str = "writer";
const READER: &str = "reader";

pub(crate) const PROTO_SYNC_CASES: &[BenchCaseMeta] = &[
    meta("engine.sync.proto-step-push", 20),
    meta("engine.sync.proto-step-pull-apply", 20),
    meta("engine.sync.proto-step-pull-idle", 25),
];

fn server_updates(world: &AppWorld, doc_id: &str) -> Result<usize, String> {
    let server = sim("lock server", world.server())?;
    server
        .documents
        .get(doc_id)
        .map(|doc| doc.updates.len())
        .ok_or_else(|| format!("simulated server lost document {doc_id}"))
}

fn drive_document_sync_cycle(world: &mut AppWorld, device_name: &str) -> Result<usize, String> {
    let device = sim("device lookup", world.device(device_name))?;
    let _ = sim("proto SyncStep", device.sync_step())?;
    let mut delivered = sim("deliver HTTP", device.deliver_pending_http())?;
    if delivered == 0 {
        let _ = sim("proto follow-up SyncStep", device.sync_step())?;
        delivered += sim("deliver follow-up HTTP", device.deliver_pending_http())?;
    }
    Ok(delivered)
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

    fn begin(&mut self) -> Result<(&mut AppWorld, String, u64), String> {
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
        let doc_id = self.doc_id.clone();
        Ok((self.current()?, doc_id, step))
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

/// Times a full `EngineSyncService/SyncStep` + `SyncDeliverHttpResponse`
/// cycle on `writer` (pushing one queued edit or running an idle pull check).
struct ProtoWriterSync {
    fixture: RebuiltAppWorld,
    uploads: bool,
    doc_id: String,
    expected_updates: usize,
    delivered_http: usize,
}

impl PhasedOp for ProtoWriterSync {
    fn prepare(&mut self) -> Result<(), String> {
        let (world, doc_id, step) = self.fixture.begin()?;
        self.doc_id.clone_from(&doc_id);
        let device = sim("writer lookup", world.device(WRITER))?;
        device.discard_pending_ws_frames();
        if self.uploads {
            let next_text = self.fixture.next_text(step);
            let world = self.fixture.current()?;
            let expected = server_updates(world, &doc_id)? + 1;
            let writer = sim("writer lookup", world.device(WRITER))?;
            sim(
                "local edit without step",
                writer.write_text_without_step(&doc_id, &next_text),
            )?;
            self.expected_updates = expected;
            return Ok(());
        }
        if step == 0 {
            let first_text = self.fixture.next_text(0);
            let world = self.fixture.current()?;
            let writer = sim("writer lookup", world.device(WRITER))?;
            sim(
                "seed synced edit",
                writer.write_text_without_step(&doc_id, &first_text),
            )?;
            let _ = drive_document_sync_cycle(world, WRITER)?;
            let writer = sim("writer lookup", world.device(WRITER))?;
            writer.discard_pending_ws_frames();
        }
        let world = self.fixture.current()?;
        self.expected_updates = server_updates(world, &doc_id)?;
        let writer = sim("writer lookup", world.device(WRITER))?;
        let _ = sim(
            "queue idle document sync",
            writer.request_document_sync(&doc_id, &doc_id),
        )?;
        Ok(())
    }

    fn run(&mut self) -> Result<(), String> {
        let world = self.fixture.current()?;
        self.delivered_http = drive_document_sync_cycle(world, WRITER)?;
        Ok(())
    }

    fn verify(&mut self) -> Result<(), String> {
        let world = self.fixture.current()?;
        let committed = server_updates(world, &self.doc_id)?;
        let delivered = self.delivered_http;
        self.fixture.finish();
        if delivered == 0 {
            return Err("proto SyncStep completed without any HTTP exchange".to_owned());
        }
        if committed == self.expected_updates {
            Ok(())
        } else {
            Err(format!(
                "server holds {committed} updates, expected {}",
                self.expected_updates
            ))
        }
    }
}

/// Times `reader`'s `EngineSyncService/SyncStep` + `SyncDeliverHttpResponse`
/// cycle pulling, verifying, decrypting, applying, and projecting one edit
/// uploaded by `writer` in untimed setup.
struct ProtoPullApplySync {
    fixture: RebuiltAppWorld,
    doc_id: String,
    expected_text: String,
    delivered_http: usize,
}

impl PhasedOp for ProtoPullApplySync {
    fn prepare(&mut self) -> Result<(), String> {
        let (_, doc_id, step) = self.fixture.begin()?;
        let next_text = self.fixture.next_text(step);
        let world = self.fixture.current()?;
        {
            let writer = sim("writer lookup", world.device(WRITER))?;
            sim(
                "writer edit",
                writer.write_text_without_step(&doc_id, &next_text),
            )?;
        }
        let pushed = drive_document_sync_cycle(world, WRITER)?;
        if pushed == 0 {
            return Err("writer failed to upload edit in prepare".to_owned());
        }
        let reader = sim("reader lookup", world.device(READER))?;
        reader.discard_pending_ws_frames();
        let _ = sim(
            "queue reader document sync",
            reader.request_document_sync(&doc_id, &doc_id),
        )?;
        self.doc_id = doc_id;
        self.expected_text = next_text;
        Ok(())
    }

    fn run(&mut self) -> Result<(), String> {
        let world = self.fixture.current()?;
        self.delivered_http = drive_document_sync_cycle(world, READER)?;
        Ok(())
    }

    fn verify(&mut self) -> Result<(), String> {
        let delivered = self.delivered_http;
        let world = self.fixture.current()?;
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
        if delivered == 0 {
            return Err("reader proto SyncStep completed without any HTTP exchange".to_owned());
        }
        if read.text == self.expected_text {
            Ok(())
        } else {
            Err(format!(
                "reader text mismatch after pull-apply (len {} vs expected {})",
                read.text.len(),
                self.expected_text.len()
            ))
        }
    }
}

/// Builds the Protobuf `EngineSyncService/SyncStep` benchmark cases.
pub(crate) fn push_proto_sync_cases(cases: &mut Vec<BenchCase>) {
    cases.push(BenchCase::phased(
        "engine.sync.proto-step-push",
        ENGINE_SUITE,
        20,
        ProtoWriterSync {
            fixture: RebuiltAppWorld::new(&[WRITER], 20),
            uploads: true,
            doc_id: String::new(),
            expected_updates: 0,
            delivered_http: 0,
        },
    ));
    cases.push(BenchCase::phased(
        "engine.sync.proto-step-pull-apply",
        ENGINE_SUITE,
        20,
        ProtoPullApplySync {
            fixture: RebuiltAppWorld::new(&[WRITER, READER], 20),
            doc_id: String::new(),
            expected_text: String::new(),
            delivered_http: 0,
        },
    ));
    cases.push(BenchCase::phased(
        "engine.sync.proto-step-pull-idle",
        ENGINE_SUITE,
        25,
        ProtoWriterSync {
            fixture: RebuiltAppWorld::new(&[WRITER], 25),
            uploads: false,
            doc_id: String::new(),
            expected_updates: 0,
            delivered_http: 0,
        },
    ));
}
