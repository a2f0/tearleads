//! Fixtures shared by the `engine.*` suites: RPC method names, a migrated
//! in-memory workspace, deterministic document content, and the two timed
//! call shapes (a steady read and a per-iteration mutation).

use std::collections::HashMap;
use std::fmt::Write as _;
use std::hint::black_box;
use std::marker::PhantomData;
use std::rc::Rc;

use tearleads_proto::engine::v1 as pb;
use tearleads_proto::{Message, encode_rpc_request};

use crate::bench_case::{BenchCase, PhasedOp};
use crate::native_engine::NativeEngine;
use crate::rpc_envelope::{decode_payload, expect_payload};

/// Suite name shared by every engine group, so `--filter engine` selects them all.
pub(crate) const ENGINE_SUITE: &str = "engine";
/// Organization owning every benchmark container.
pub(crate) const ORG_ID: &str = "org-bench";
/// Loro peer seed of the benchmark device.
pub(crate) const PEER_SEED: &str = "tearleads-bench-peer-seed";

/// Fully qualified `tearleads.engine.v1` RPC method names.
pub(crate) mod method {
    /// Names the RPC `$rpc` of `Engine<$service>Service`.
    macro_rules! rpc {
        ($service:ident, $rpc:ident) => {
            concat!(
                "tearleads.engine.v1.Engine",
                stringify!($service),
                "Service/",
                stringify!($rpc)
            )
        };
    }

    pub(crate) const GET_VERSION: &str = rpc!(System, GetVersion);
    pub(crate) const MIGRATE_SCHEMA: &str = rpc!(System, MigrateSchema);
    pub(crate) const INSTALL_BLOB_KEY: &str = rpc!(System, InstallBlobKey);
    pub(crate) const UPSERT_CONTAINER: &str = rpc!(Container, UpsertContainer);
    pub(crate) const LIST_CONTAINERS: &str = rpc!(Container, ListContainers);
    pub(crate) const SAVE_DOCUMENT: &str = rpc!(Document, SaveDocument);
    pub(crate) const READ_DOCUMENT: &str = rpc!(Document, ReadDocument);
    pub(crate) const LIST_DOCUMENTS: &str = rpc!(Document, ListDocuments);
    pub(crate) const INSPECT_DOCUMENT_BLAME: &str = rpc!(Document, InspectDocumentBlame);
    pub(crate) const SEARCH_DOCUMENTS: &str = rpc!(Query, SearchDocuments);
    pub(crate) const OPEN_SESSION: &str = rpc!(DocumentSession, OpenDocumentSession);
    pub(crate) const APPLY_SESSION_EDIT: &str = rpc!(DocumentSession, ApplyDocumentSessionEdit);
    pub(crate) const CLOSE_SESSION: &str = rpc!(DocumentSession, CloseDocumentSession);
    pub(crate) const GET_SLICE_SNAPSHOT: &str = rpc!(Slice, GetSliceSnapshot);
}

/// Opens an in-memory engine with the full schema and a blob key installed.
///
/// # Errors
/// Returns a diagnostic if the engine cannot be opened or initialized.
pub(crate) fn open_workspace() -> Result<NativeEngine, String> {
    let engine = NativeEngine::open_memory()?;
    let _: pb::MigrateSchemaResponse =
        engine.call(method::MIGRATE_SCHEMA, &pb::MigrateSchemaRequest {})?;
    let _: pb::InstallBlobKeyResponse = engine.call(
        method::INSTALL_BLOB_KEY,
        &pb::InstallBlobKeyRequest {
            blob_key: vec![0x42_u8; 32],
            blob_namespace: "tearleads-bench".to_owned(),
            allow_local_seeding: false,
        },
    )?;
    Ok(engine)
}

/// Creates or updates one writable container of [`ORG_ID`].
///
/// # Errors
/// Returns a diagnostic if the engine rejects the container.
pub(crate) fn upsert_folder(
    engine: &NativeEngine,
    id: &str,
    parent_id: Option<&str>,
    display_name: &str,
) -> Result<(), String> {
    let response: pb::UpsertContainerResponse = engine.call(
        method::UPSERT_CONTAINER,
        &pb::UpsertContainerRequest {
            id: id.to_owned(),
            organization_id: ORG_ID.to_owned(),
            parent_id: parent_id.map(str::to_owned),
            display_name: Some(display_name.to_owned()),
            effective_access_level: Some("write".to_owned()),
            ..Default::default()
        },
    )?;
    if response.id == id {
        Ok(())
    } else {
        Err(format!(
            "upserted container {id} came back as {}",
            response.id
        ))
    }
}

/// A `SaveDocument` request for a document the server already knows, so its
/// writes queue for upload like those of a synced document.
pub(crate) fn document_request(
    local_id: &str,
    container_id: &str,
    kind: &str,
) -> pb::SaveDocumentRequest {
    let mut request = pb::SaveDocumentRequest::default();
    local_id.clone_into(&mut request.local_id);
    request.document_id = Some(format!("srv-{local_id}"));
    request.container_id = Some(container_id.to_owned());
    request.organization_id = Some(ORG_ID.to_owned());
    request.document_kind = Some(kind.to_owned());
    request.effective_access_level = Some("write".to_owned());
    PEER_SEED.clone_into(&mut request.runtime_peer_seed);
    request
}

/// Saves `request` and checks the engine indexed it under its own id.
///
/// # Errors
/// Returns a diagnostic if the engine rejects the document.
pub(crate) fn save_document(
    engine: &NativeEngine,
    request: &pb::SaveDocumentRequest,
) -> Result<pb::SaveDocumentResponse, String> {
    let response: pb::SaveDocumentResponse = engine.call(method::SAVE_DOCUMENT, request)?;
    if response.local_id != request.local_id {
        return Err(format!(
            "saved {} but the engine answered for {}",
            request.local_id, response.local_id
        ));
    }
    Ok(response)
}

/// Saves a note with `text` into `container_id`.
///
/// # Errors
/// Returns a diagnostic if the engine rejects the note.
pub(crate) fn save_note(
    engine: &NativeEngine,
    local_id: &str,
    container_id: &str,
    text: &str,
) -> Result<(), String> {
    let mut request = document_request(local_id, container_id, "note");
    request.text = Some(text.to_owned());
    save_document(engine, &request).map(|_| ())
}

/// A present structured-field value.
pub(crate) fn text_field(value: &str) -> pb::NullableStringValue {
    pb::NullableStringValue {
        value: Some(value.to_owned()),
    }
}

/// Row id of calendar event `event`.
pub(crate) fn event_id(event: u64) -> String {
    format!("evt-{event}")
}

/// Title of calendar event `event` after `revision` edits.
pub(crate) fn event_title(event: u64, revision: u64) -> String {
    format!("Review {event} revision {revision}")
}

/// Fields of an all-day event in July 2026.
pub(crate) fn event_fields(event: u64, revision: u64) -> HashMap<String, String> {
    let day = 1 + event % 28;
    [
        ("title", event_title(event, revision)),
        ("startDate", format!("2026-07-{day:02}")),
        ("endDate", format!("2026-07-{day:02}")),
        ("allDay", "true".to_owned()),
    ]
    .into_iter()
    .map(|(key, value)| (key.to_owned(), value))
    .collect()
}

/// Saves a calendar of `events` events, all within July 2026.
///
/// # Errors
/// Returns a diagnostic unless the engine indexes every event.
pub(crate) fn save_calendar(
    engine: &NativeEngine,
    local_id: &str,
    container_id: &str,
    events: u64,
) -> Result<(), String> {
    let mut calendar = document_request(local_id, container_id, "calendar");
    calendar
        .fields
        .insert("name".to_owned(), text_field("Team Calendar"));
    calendar.rows = (0..events)
        .map(|event| pb::DocumentRowInput {
            id: event_id(event),
            fields: event_fields(event, 0),
        })
        .collect();
    let indexed = save_document(engine, &calendar)?.calendar_item_count;
    if indexed == events {
        Ok(())
    } else {
        Err(format!(
            "{indexed} calendar items were indexed, expected {events}"
        ))
    }
}

const TOPICS: [&str; 8] = [
    "roadmap",
    "budget",
    "hiring",
    "release",
    "incident",
    "research",
    "retrospective",
    "onboarding",
];

/// Topic word of note `index`; one note in eight shares each topic.
pub(crate) fn note_topic(index: usize) -> &'static str {
    TOPICS
        .get(index % TOPICS.len())
        .copied()
        .unwrap_or("roadmap")
}

/// Deterministic ASCII note text: a title line, then `paragraphs` paragraphs
/// of about 150 bytes each.
pub(crate) fn note_text(index: usize, paragraphs: usize) -> String {
    let topic = note_topic(index);
    let mut text = format!("Quarterly {topic} note {index}\n");
    for paragraph in 0..paragraphs {
        // Writing to a `String` cannot fail.
        let _ = write!(
            text,
            "\nSection {paragraph} of the {topic} plan records owners, dates, and open \
             questions for workstream {index}, so the next review can start from the \
             decisions already made.\n"
        );
    }
    text
}

/// A read whose request is encoded once and whose response is the same size
/// on every call, because nothing in its fixture changes after setup.
pub(crate) struct SteadyCall {
    engine: Rc<NativeEngine>,
    envelope: Vec<u8>,
    response_len: usize,
}

impl SteadyCall {
    /// Encodes `request`, sends it once, and lets `check` inspect the decoded
    /// response; later calls must return a response of the same length.
    ///
    /// # Errors
    /// Returns a diagnostic if the call fails or `check` rejects the response.
    pub(crate) fn new<Req, Resp, C>(
        engine: &Rc<NativeEngine>,
        method: &str,
        request: &Req,
        check: C,
    ) -> Result<Self, String>
    where
        Req: Message,
        Resp: Message + Default,
        C: FnOnce(&Resp) -> Result<(), String>,
    {
        let envelope = encode_rpc_request(method, request);
        let response = engine.call_raw(&envelope)?;
        let decoded: Resp = decode_payload(&response).map_err(|err| format!("{method}: {err}"))?;
        check(&decoded).map_err(|err| format!("{method}: {err}"))?;
        Ok(Self {
            engine: Rc::clone(engine),
            envelope,
            response_len: response.len(),
        })
    }

    /// Wraps the call as a benchmark case running `iterations` per sample.
    pub(crate) fn into_case(self, id: &'static str, iterations: u32) -> BenchCase {
        BenchCase::new(id, ENGINE_SUITE, iterations, move || {
            let response = self.engine.call_raw(black_box(&self.envelope))?;
            expect_payload(black_box(&response))?;
            if response.len() == self.response_len {
                Ok(())
            } else {
                Err(format!(
                    "response is {} bytes, the checked one was {}",
                    response.len(),
                    self.response_len
                ))
            }
        })
    }
}

/// A mutation that differs per iteration, on a workspace rebuilt every
/// `period` iterations.
///
/// An engine's cost per write grows with the history it has accumulated, so a
/// case that kept one workspace for its whole run would report a median that
/// depends on how many samples were asked for. Rebuilding every `period`
/// iterations makes every sample batch the same work: `reset` builds the
/// workspace, `next` builds the request for step `0..period` (and may stage
/// untimed work first), the request is sent as the timed operation, and
/// `check` inspects the decoded response.
pub(crate) struct MutatingCall<Resp, R, N, C> {
    period: u64,
    iteration: u64,
    reset: R,
    next: N,
    check: C,
    engine: Option<NativeEngine>,
    envelope: Vec<u8>,
    response: Vec<u8>,
    decoded: PhantomData<Resp>,
}

impl<Resp, R, N, C> MutatingCall<Resp, R, N, C>
where
    Resp: Message + Default + 'static,
    R: FnMut() -> Result<NativeEngine, String> + 'static,
    N: FnMut(&NativeEngine, u64) -> Result<Vec<u8>, String> + 'static,
    C: FnMut(&NativeEngine, u64, Resp) -> Result<(), String> + 'static,
{
    /// Wraps the closures as a benchmark case whose workspace lives for one
    /// sample batch of `iterations` iterations.
    pub(crate) fn case(
        id: &'static str,
        iterations: u32,
        reset: R,
        next: N,
        check: C,
    ) -> BenchCase {
        BenchCase::phased(
            id,
            ENGINE_SUITE,
            iterations,
            Self {
                period: u64::from(iterations.max(1)),
                iteration: 0,
                reset,
                next,
                check,
                engine: None,
                envelope: Vec::new(),
                response: Vec::new(),
                decoded: PhantomData,
            },
        )
    }
}

impl<Resp, R, N, C> PhasedOp for MutatingCall<Resp, R, N, C>
where
    Resp: Message + Default,
    R: FnMut() -> Result<NativeEngine, String>,
    N: FnMut(&NativeEngine, u64) -> Result<Vec<u8>, String>,
    C: FnMut(&NativeEngine, u64, Resp) -> Result<(), String>,
{
    fn prepare(&mut self) -> Result<(), String> {
        let step = self.iteration % self.period;
        if step == 0 {
            // Close the spent workspace before opening its replacement.
            self.engine = None;
            self.engine = Some((self.reset)()?);
        }
        let engine = self.engine.as_ref().ok_or("no workspace was built")?;
        self.envelope = (self.next)(engine, step)?;
        Ok(())
    }

    fn run(&mut self) -> Result<(), String> {
        let engine = self.engine.as_ref().ok_or("no workspace was built")?;
        self.response = engine.call_raw(black_box(&self.envelope))?;
        expect_payload(&self.response)
    }

    fn verify(&mut self) -> Result<(), String> {
        let engine = self.engine.as_ref().ok_or("no workspace was built")?;
        let response = std::mem::take(&mut self.response);
        let decoded: Resp = decode_payload(&response)?;
        (self.check)(engine, self.iteration % self.period, decoded)?;
        self.iteration = self.iteration.saturating_add(1);
        Ok(())
    }
}
