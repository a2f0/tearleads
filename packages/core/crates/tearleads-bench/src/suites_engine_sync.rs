//! Document sync benchmarks: one `SyncEngine::step` that uploads a queued
//! edit (sealing and signing its envelope), one that downloads a peer's edit
//! (verifying, opening, applying, and projecting it), and one that finds
//! nothing to do.
//!
//! `tearleads-sim` supplies the devices and the in-process server they talk
//! to. A device there is the production `SyncEngine` over a `ChaCha20`
//! encrypted on-disk `NativeSqliteConnection`, with real ML-DSA-87 identities
//! and real Loro documents, so a step pays for real journal writes and syncs.
//! Two things in the measured step are the simulator's and not a shipped
//! host's. Its lane executor calls the production push, pull, and apply
//! functions with keys it already holds, where `DefaultSyncLaneExecutor`
//! first verifies projections and recovers those keys. Its server answers
//! each request inside the step.
//!
//! A cluster is rebuilt from the same seed for every sample batch. A sync
//! costs more the more history its document has stored (it reconstructs the
//! document from that history), so one cluster kept for a whole run would
//! make the median depend on how many samples were asked for.

use tearleads_sim::{SIM_DOC_ID, SimCluster, SimDevice};

use crate::bench_case::{BenchCase, BenchCaseMeta, PhasedOp, meta};
use crate::engine_fixture::ENGINE_SUITE;

/// Simulated milliseconds between two edits.
const EDIT_INTERVAL_MS: u64 = 10;
/// Ticks given to a fresh cluster to finish its first crawl.
const SETTLE_ROUNDS: usize = 8;
const CLUSTER_SEED: u64 = 0x7EA2_0001;

const PUSH_ITERATIONS: u32 = 20;
const PULL_ITERATIONS: u32 = 20;
const IDLE_ITERATIONS: u32 = 50;

pub(crate) const SYNC_CASES: &[BenchCaseMeta] = &[
    meta("engine.sync.document-push", PUSH_ITERATIONS),
    meta("engine.sync.document-pull-apply", PULL_ITERATIONS),
    meta("engine.sync.document-pull-idle", IDLE_ITERATIONS),
];

pub(crate) fn sim<T, E: std::fmt::Display>(what: &str, result: Result<T, E>) -> Result<T, String> {
    result.map_err(|err| format!("{what}: {err}"))
}

fn device(cluster: &mut SimCluster, index: usize) -> Result<&mut SimDevice, String> {
    cluster
        .devices
        .get_mut(index)
        .ok_or_else(|| format!("the cluster has no device {index}"))
}

fn committed_updates(cluster: &SimCluster) -> Result<usize, String> {
    let server = cluster
        .server
        .lock()
        .map_err(|_| "the simulated server lock is poisoned".to_owned())?;
    server
        .documents
        .get(SIM_DOC_ID)
        .map(|document| document.updates.len())
        .ok_or_else(|| "the simulated server lost the document".to_owned())
}

/// Runs one coordinator tick and fails unless it ran the document lane to
/// success, so a tick spent on another lane is never timed as a sync.
fn step_document_lane(device: &mut SimDevice) -> Result<(), String> {
    let report = sim("sync step", device.step())?;
    // A document lane's key is `doc:<id>`; `blob:<id>` is its attachment lane.
    let ran_document_lane = report
        .executed_lane_key
        .as_deref()
        .and_then(|key| key.strip_prefix("doc:"))
        == Some(SIM_DOC_ID);
    if ran_document_lane && report.lane_succeeded == Some(true) {
        return Ok(());
    }
    Err(format!(
        "the tick ran lane {:?} (succeeded: {:?}); last lane error: {:?}",
        report.executed_lane_key, report.lane_succeeded, device.executor.last_lane_error
    ))
}

/// Authors one edit on device 0 and returns the token it appended.
fn author_edit(cluster: &mut SimCluster, edit: u64) -> Result<String, String> {
    cluster.base_clock.advance(EDIT_INTERVAL_MS);
    let token = format!("edit-{edit}");
    let _ = sim(
        "local edit",
        device(cluster, 0)?.edit_document_text(SIM_DOC_ID, &token),
    )?;
    Ok(token)
}

/// A settled cluster that is replaced by an identical one every `period` iterations.
struct RebuiltCluster {
    devices: usize,
    period: u64,
    iteration: u64,
    cluster: Option<SimCluster>,
}

impl RebuiltCluster {
    fn new(devices: usize, period: u32) -> Self {
        Self {
            devices,
            period: u64::from(period.max(1)),
            iteration: 0,
            cluster: None,
        }
    }

    /// Returns the cluster for this iteration and the iteration's position in
    /// its batch, building a fresh cluster at position 0.
    fn begin(&mut self) -> Result<(&mut SimCluster, u64), String> {
        let step = self.iteration % self.period;
        if step == 0 {
            // Drop the spent cluster and its database files first.
            self.cluster = None;
            let mut cluster = sim("cluster setup", SimCluster::new(CLUSTER_SEED, self.devices))?;
            sim("cluster bootstrap", cluster.bootstrap_all())?;
            sim("cluster settle", cluster.quiesce_all(SETTLE_ROUNDS))?;
            self.cluster = Some(cluster);
        }
        Ok((self.current()?, step))
    }

    fn current(&mut self) -> Result<&mut SimCluster, String> {
        self.cluster
            .as_mut()
            .ok_or_else(|| "no cluster was built".to_owned())
    }

    fn finish(&mut self) {
        self.iteration = self.iteration.saturating_add(1);
    }
}

/// Device 0 syncs the document once per iteration. With `uploads` it first
/// authors the edit that the sync uploads; without, the sync finds nothing
/// to upload or download, which is the floor every realtime hint and every
/// reopened document pays.
struct WriterSync {
    fixture: RebuiltCluster,
    uploads: bool,
    /// Updates the server must hold once the timed sync has run.
    expected: usize,
}

impl PhasedOp for WriterSync {
    fn prepare(&mut self) -> Result<(), String> {
        let (cluster, step) = self.fixture.begin()?;
        if self.uploads {
            let _ = author_edit(cluster, step)?;
            self.expected = committed_updates(cluster)? + 1;
            return Ok(());
        }
        if step == 0 {
            // An idle sync still needs a document with history to compare.
            let _ = author_edit(cluster, 0)?;
            step_document_lane(device(cluster, 0)?)?;
        }
        cluster.base_clock.advance(EDIT_INTERVAL_MS);
        self.expected = committed_updates(cluster)?;
        device(cluster, 0)?
            .engine
            .request_document_sync(SIM_DOC_ID.to_owned(), SIM_DOC_ID.to_owned());
        Ok(())
    }

    fn run(&mut self) -> Result<(), String> {
        step_document_lane(device(self.fixture.current()?, 0)?)
    }

    fn verify(&mut self) -> Result<(), String> {
        let committed = committed_updates(self.fixture.current()?)?;
        self.fixture.finish();
        if committed == self.expected {
            Ok(())
        } else {
            Err(format!(
                "the server holds {committed} updates, expected {}",
                self.expected
            ))
        }
    }
}

/// Device 1 downloads one edit that device 0 uploaded in the untimed setup.
struct DocumentPullApply {
    fixture: RebuiltCluster,
    token: String,
    syncs_run: u64,
}

impl PhasedOp for DocumentPullApply {
    fn prepare(&mut self) -> Result<(), String> {
        let (cluster, step) = self.fixture.begin()?;
        self.token = author_edit(cluster, step)?;
        step_document_lane(device(cluster, 0)?)?;
        let reader = device(cluster, 1)?;
        self.syncs_run = reader.executor.document_syncs_run;
        reader
            .engine
            .request_document_sync(SIM_DOC_ID.to_owned(), SIM_DOC_ID.to_owned());
        Ok(())
    }

    fn run(&mut self) -> Result<(), String> {
        step_document_lane(device(self.fixture.current()?, 1)?)
    }

    fn verify(&mut self) -> Result<(), String> {
        let reader = device(self.fixture.current()?, 1)?;
        let syncs_run = reader.executor.document_syncs_run;
        let text = sim("read back", reader.read_reconstructed_text(SIM_DOC_ID))?;
        self.fixture.finish();
        if syncs_run != self.syncs_run + 1 {
            return Err("the reader did not complete exactly one document sync".to_owned());
        }
        if text.ends_with(&self.token) {
            Ok(())
        } else {
            Err(format!("the reader's text does not end in {}", self.token))
        }
    }
}

/// Builds the document sync cases.
pub(crate) fn push_sync_cases(cases: &mut Vec<BenchCase>) {
    cases.push(BenchCase::phased(
        "engine.sync.document-push",
        ENGINE_SUITE,
        PUSH_ITERATIONS,
        WriterSync {
            fixture: RebuiltCluster::new(1, PUSH_ITERATIONS),
            uploads: true,
            expected: 0,
        },
    ));
    cases.push(BenchCase::phased(
        "engine.sync.document-pull-apply",
        ENGINE_SUITE,
        PULL_ITERATIONS,
        DocumentPullApply {
            fixture: RebuiltCluster::new(2, PULL_ITERATIONS),
            token: String::new(),
            syncs_run: 0,
        },
    ));
    cases.push(BenchCase::phased(
        "engine.sync.document-pull-idle",
        ENGINE_SUITE,
        IDLE_ITERATIONS,
        WriterSync {
            fixture: RebuiltCluster::new(1, IDLE_ITERATIONS),
            uploads: false,
            expected: 0,
        },
    ));
}
