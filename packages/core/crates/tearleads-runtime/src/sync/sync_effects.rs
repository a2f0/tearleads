//! Step-driven Sans-I/O port adapters (`StepHttpPort`, `EffectWebSocketPort`)
//! and in-flight sync operation state for `tearleads-engine-wasm`.

use serde_json::Value;
use tearleads_client::execution::HostEffect;
use tearleads_client::ports::{
    HttpResponse, PortError, WebSocketFrame, WebSocketPort, WebSocketState,
};
use tearleads_core::canonical::StringMap;
use tearleads_engine::sync::containers::DocumentLaneBatchEntry;
use tearleads_engine::sync::coordinator::SyncLaneKind;
use tearleads_engine::sync::projections_wire::HeldProjectionCitations;
use tearleads_engine::sync::signed_reads::SignedReadStep;
use tearleads_engine::sync::step_attach::AttachmentSyncStepMachine;
use tearleads_engine::sync::step_doc::DocumentSyncStepMachine;
use zeroize::Zeroizing;

use crate::remote::remote_tape::{RecordedHttpStep, RemoteWorkflowOpState};
use crate::sync::intents::sync_intent_roots::ReplayWorkItem;
use crate::sync::recovery::sync_root_membership::ParentLanePageState;
pub(crate) use crate::sync::step_http_port::{StepHttpPort, TapePhase};
use crate::transparency::sync_transparency::TransparencyFollowupOpState;

/// One admitted container document lane inside a batched document-lane page request.
#[derive(Debug)]
pub(crate) struct DocumentLaneAdmittedEntry {
    pub(crate) admitted_key: String,
    pub(crate) admitted_token: u64,
    pub(crate) entry: DocumentLaneBatchEntry,
}

/// In-flight state for a step-driven batched multi-page container document-lane crawl.
#[derive(Debug)]
pub(crate) struct DocumentLanePageState {
    pub(crate) request_id: u64,
    pub(crate) lanes: Vec<DocumentLaneAdmittedEntry>,
}

/// In-flight state for a step-driven live `DocumentSync` lane pass.
#[derive(Debug)]
pub(crate) struct DocumentSyncOpState {
    pub(crate) request_id: u64,
    pub(crate) admitted_key: String,
    pub(crate) admitted_token: u64,
    pub(crate) local_id: String,
    pub(crate) document_id: String,
    pub(crate) was_queued_for_download: bool,
    /// Whether its edits were refused before, because the user could only read.
    pub(crate) was_refused: bool,
    pub(crate) machine: DocumentSyncStepMachine,
    pub(crate) cancelled: bool,
}

/// In-flight state for a step-driven live `AttachmentSync` lane pass.
#[derive(Debug)]
pub(crate) struct AttachmentSyncOpState {
    pub(crate) request_id: u64,
    pub(crate) admitted_key: String,
    pub(crate) admitted_token: u64,
    pub(crate) local_id: String,
    pub(crate) document_id: String,
    pub(crate) machine: AttachmentSyncStepMachine,
    pub(crate) cancelled: bool,
}

/// In-flight state for a step-driven read of the signed state behind a listing.
#[derive(Debug)]
pub(crate) struct SignedReadOpState {
    pub(crate) request_id: u64,
    pub(crate) admitted_key: String,
    pub(crate) admitted_token: u64,
    pub(crate) machine: SignedReadStep,
    pub(crate) cancelled: bool,
}

/// In-flight state for a tape-driven local-intent replay pass.
#[derive(Debug)]
pub(crate) struct IntentReplayOpState {
    pub(crate) request_id: u64,
    pub(crate) admitted_key: String,
    pub(crate) admitted_token: u64,
    pub(crate) work: ReplayWorkItem,
    pub(crate) now_ms: u64,
    pub(crate) now_iso: String,
    pub(crate) completed: Vec<RecordedHttpStep>,
    pub(crate) rng_tape: Zeroizing<Vec<u8>>,
    pub(crate) recite_snapshots: Vec<tearleads_client::ports::ReciteCandidateSnapshot>,
    pub(crate) transparency_snapshots: Vec<tearleads_client::ports::TransparencyTapeSnapshot>,
    pub(crate) pending_request_digest: [u8; 32],
    pub(crate) pending_request_mutating: bool,
    pub(crate) initial_held_citations: Box<HeldProjectionCitations>,
    pub(crate) initial_doc_projection_cache: Option<(String, Option<Value>)>,
    pub(crate) initial_cache_eviction_epoch: u64,
    pub(crate) initial_create_adopt_hydrated: bool,
    /// Key-epoch hints snapshotted when the intent replay started so mid-flight
    /// WS frames or disconnects cannot make replay diverge.
    pub(crate) initial_hinted_user_key_epochs: StringMap<u32>,
}

/// Closed state of one in-flight async HTTP operation driven by JS `fetch`.
#[derive(Debug)]
pub(crate) enum PendingHttpOp {
    MintWsTicket {
        request_id: u64,
    },
    ParentLanePage(Box<ParentLanePageState>),
    DocumentLanePage(Box<DocumentLanePageState>),
    IntentReplay(Box<IntentReplayOpState>),
    DocumentSync(Box<DocumentSyncOpState>),
    AttachmentSync(Box<AttachmentSyncOpState>),
    SignedRead(Box<SignedReadOpState>),
    RemoteWorkflow(Box<RemoteWorkflowOpState>),
    RefreshOrganizationMemberships {
        request_id: u64,
        session_user_id: Option<String>,
    },
    Logout {
        request_id: u64,
    },
    TransparencyFollowup(Box<TransparencyFollowupOpState>),
}

impl PendingHttpOp {
    pub(crate) fn inner(&self) -> &Self {
        match self {
            Self::TransparencyFollowup(f) => f.original_op.inner(),
            other => other,
        }
    }

    pub(crate) fn inner_mut(&mut self) -> &mut Self {
        match self {
            Self::TransparencyFollowup(f) => f.original_op.inner_mut(),
            other => other,
        }
    }

    pub(crate) fn into_inner(self) -> Self {
        match self {
            Self::TransparencyFollowup(f) => f.original_op.into_inner(),
            other => other,
        }
    }

    pub(crate) const fn request_id(&self) -> u64 {
        match self {
            Self::MintWsTicket { request_id }
            | Self::RefreshOrganizationMemberships { request_id, .. }
            | Self::Logout { request_id } => *request_id,
            Self::ParentLanePage(p) => p.request_id,
            Self::DocumentLanePage(d) => d.request_id,
            Self::IntentReplay(i) => i.request_id,
            Self::DocumentSync(d) => d.request_id,
            Self::AttachmentSync(a) => a.request_id,
            Self::SignedRead(r) => r.request_id,
            Self::RemoteWorkflow(r) => r.request_id(),
            Self::TransparencyFollowup(f) => f.request_id,
        }
    }
}

/// Hard upper bound on JSON sync HTTP response bodies across the WASM boundary (`16 MiB`).
pub(crate) const MAX_SYNC_HTTP_BODY_BYTES: usize = 16 * 1024 * 1024;
/// Hard upper bound on raw binary attachment-sync HTTP response bodies (`64 MiB`).
pub(crate) const MAX_SYNC_HTTP_BLOB_BODY_BYTES: usize = 64 * 1024 * 1024;

/// Non-blocking [`WebSocketPort`] recording [`HostEffect`] actions for the JS
/// Dedicated Worker to execute on its real `WebSocket` instance.
#[derive(Debug)]
pub(crate) struct EffectWebSocketPort {
    state: WebSocketState,
    effects: Vec<HostEffect>,
}

impl EffectWebSocketPort {
    pub(crate) const fn new(state: WebSocketState) -> Self {
        Self {
            state,
            effects: Vec::new(),
        }
    }

    pub(crate) fn into_parts(self) -> (WebSocketState, Vec<HostEffect>) {
        (self.state, self.effects)
    }
}

impl WebSocketPort for EffectWebSocketPort {
    fn state(&self) -> WebSocketState {
        self.state
    }

    fn connect(&mut self, url: &str) -> Result<(), PortError> {
        self.state = WebSocketState::Connecting;
        self.effects.push(HostEffect::ConnectWebSocket {
            url: url.to_owned(),
        });
        Ok(())
    }

    fn send(&mut self, frame: WebSocketFrame) -> Result<(), PortError> {
        self.effects.push(HostEffect::SendWebSocket { frame });
        Ok(())
    }

    fn close(&mut self, code: Option<u16>, reason: Option<&str>) {
        self.state = WebSocketState::Closed;
        self.effects.push(HostEffect::CloseWebSocket {
            code,
            reason: reason.map(str::to_owned),
        });
    }
}

/// Lane-typed target returned when credential replacement cancels an in-flight
/// document, container-metadata, attachment, or signed-read pass.
pub(crate) enum CancelledLiveSync {
    Document {
        local_id: String,
        document_id: String,
    },
    MetadataDocument {
        container_id: String,
        document_id: String,
    },
    Attachment {
        local_id: String,
        document_id: String,
    },
    SignedRead(SyncLaneKind),
}

impl PendingHttpOp {
    pub(crate) fn cancel_live_sync(&mut self) -> Option<CancelledLiveSync> {
        match self.inner_mut() {
            Self::DocumentSync(doc_op) if !doc_op.cancelled => {
                doc_op.cancelled = true;
                let is_meta = doc_op.machine.app_kind()
                    == tearleads_engine::editing::CONTAINER_METADATA_APP_KIND;
                Some(if is_meta {
                    CancelledLiveSync::MetadataDocument {
                        container_id: doc_op.local_id.clone(),
                        document_id: doc_op.document_id.clone(),
                    }
                } else {
                    CancelledLiveSync::Document {
                        local_id: doc_op.local_id.clone(),
                        document_id: doc_op.document_id.clone(),
                    }
                })
            }
            Self::AttachmentSync(att_op) if !att_op.cancelled => {
                att_op.cancelled = true;
                Some(CancelledLiveSync::Attachment {
                    local_id: att_op.local_id.clone(),
                    document_id: att_op.document_id.clone(),
                })
            }
            Self::SignedRead(op) if !op.cancelled => {
                op.cancelled = true;
                Some(CancelledLiveSync::SignedRead(op.machine.lane()))
            }
            _ => None,
        }
    }
}

/// Closed state of one in-flight HTTP operation.
#[derive(Debug)]
pub(super) struct InFlightHttp {
    pub(super) op: PendingHttpOp,
    /// Held while an intent replay is open so committed rows cannot alter replay.
    pub(super) held_response: Option<Result<HttpResponse, PortError>>,
    /// `true` once `emit_send_http` classified this request as transparency-enforced.
    pub(super) transparency_classified: bool,
}

impl InFlightHttp {
    pub(super) fn into_taken(self) -> TakenHttpOp {
        TakenHttpOp {
            op: self.op,
            transparency_classified: self.transparency_classified,
        }
    }
}

/// An in-flight HTTP op removed for delivery with its transparency classification.
pub(crate) struct TakenHttpOp {
    pub(crate) op: PendingHttpOp,
    pub(crate) transparency_classified: bool,
}
