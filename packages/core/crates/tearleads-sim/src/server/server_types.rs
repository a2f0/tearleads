//! In-memory simulated Tearleads API server state, adversarial attack toggles,
//! and security audit counters.

use std::collections::{BTreeMap, BTreeSet, VecDeque};

use serde_json::Value;

use crate::request_log::SimRequestLog;
use crate::server_account::SimAccounts;
use crate::server_org_read_model::SimOrgReadModel;
use crate::server_projections::SimProjections;

/// Deterministic fault / adversarial-API attack flags evaluated on the simulated server.
#[derive(Debug, Clone, Default)]
pub struct FaultSchedule {
    /// Devices currently network-partitioned from both HTTP and WebSocket.
    pub partitioned_devices: BTreeSet<String>,
    /// Devices whose realtime hints are lost, though their socket stays open.
    pub lost_hint_devices: BTreeSet<String>,
    /// Devices whose declarations are not acknowledged until
    /// [`SimServer::release_acknowledgements`].
    pub withheld_ack_devices: BTreeSet<String>,
    /// Number of transient HTTP 500 responses to inject per device before allowing traffic.
    pub transient_500_remaining: BTreeMap<String, u32>,
    /// Number of `409 document_sync_update_id_conflict` responses to inject per device.
    pub inject_update_id_conflict: BTreeMap<String, u32>,
    /// Per-device count of `POST /documents/:id/sync` pushes that commit on the
    /// server and then drop the HTTP response (`503`) so the client loses the ack.
    pub drop_doc_sync_response_after_commit: BTreeMap<String, u32>,
    /// Number of `409 document_sync_peer_owned` responses to inject per device.
    pub inject_peer_owned_conflict: BTreeMap<String, u32>,
    /// Number of `409 attachment_access_state_stale` responses to inject per device.
    pub inject_attachment_stale: BTreeMap<String, u32>,
    /// Number of `409 attachment_document_changed` responses to inject per device.
    pub inject_attachment_doc_changed: BTreeMap<String, u32>,
    /// Count of pulled doc updates whose ML-DSA-87 `WriteHeader` signature is corrupted.
    pub forge_pulled_write_headers: u32,
    /// Count of blob downloads whose encrypted payload is tampered on the wire.
    pub tamper_blob_downloads: u32,
    /// When set, the server returns a mismatched `userId` on the next `/auth/verify`.
    pub spoof_next_auth_user_id: Option<String>,
    /// When set, the server re-lists purged documents on document-lane crawls (dishonest server).
    pub dishonest_relist_purged_docs: bool,
    /// When set, the server lists revoked containers as if access had returned.
    pub dishonest_replay_revoked_containers: bool,
    /// Count of `GET /blobs/stages/multipart/{id}` requests returning 404 to test forged `AlreadyBound`.
    pub forge_already_bound_adoptions: u32,
    /// Optional forged attachment binding served by `GET /documents/{id}/attachments`.
    pub forged_already_bound_by_doc: BTreeMap<String, SimAttachmentBinding>,
    /// Optional WAL LSN ceiling simulated on a lagging read replica (`minLsn > ceiling` returns `503`).
    pub replica_lsn_ceiling: Option<u64>,
    /// Per-device count of `minLsn`-carrying requests that transiently hit a lagging replica.
    pub replica_lag_responses_remaining: BTreeMap<String, u32>,
    /// Per-device count of next authenticated requests whose bearer token is expired on arrival
    /// (returning `401 session_refresh_required`).
    pub expire_next_session_requests: BTreeMap<String, u32>,
    /// Optional server-side cap on updates returned per `POST /documents/:id/sync` pull page.
    pub force_pull_page_limit: Option<usize>,
    /// Per-user count of transient HTTP `503` responses injected on `GET /auth/user-identity/:id`.
    pub transient_503_user_identity: BTreeMap<String, u32>,
}

/// Simulated container metadata stored on the server.
#[derive(Debug, Clone)]
pub struct SimServerContainer {
    /// Container UUID.
    pub id: String,
    /// Owning organization ID.
    pub organization_id: String,
    /// Parent container ID (`None` for root).
    pub parent_id: Option<String>,
    /// Optional reserved system slot (e.g. derived organization metadata root).
    pub system_slot: Option<String>,
    /// Container manifest hash (64-hex).
    pub manifest_hash: String,
    /// Active container key epoch ID.
    pub key_epoch_id: String,
    /// Whether container is currently revoked/tombstoned for clients.
    pub revoked: bool,
    /// Current `restorationId` minted upon restoration (`None` before any restore).
    pub restoration_id: Option<String>,
    /// Document that holds the container's name and icon.
    pub metadata_document_id: String,
    /// Monotonic update ISO-8601 timestamp.
    pub updated_at: String,
    /// Position in the discovery lanes; see [`SimServer::touch_container`].
    pub discovery_order: u64,
}

/// One committed encrypted document update stored on the server.
#[derive(Debug, Clone)]
pub struct SimCommittedDocUpdate {
    /// Monotonic server sequence / LSN counter.
    pub lsn: u64,
    /// Canonical update UUID.
    pub update_id: String,
    /// Raw wire update JSON (preserving `writeHeader`, `payload`, `iv`, `contentKeyEpoch`, etc.).
    pub wire_json: Value,
    /// Writer user ID.
    pub writer_user_id: String,
    /// Writer device ID.
    pub writer_device_id: String,
}

/// Simulated document state stored on the server.
#[derive(Debug, Clone)]
pub struct SimServerDocument {
    /// Document UUID.
    pub id: String,
    /// Owning organization ID.
    pub organization_id: String,
    /// Linked container IDs.
    pub linked_container_ids: Vec<String>,
    /// Current document link-set manifest hash (64-hex).
    pub manifest_hash: String,
    /// Current target hash (64-hex).
    pub target_hash: String,
    /// Current content key epoch (`>= 1`).
    pub content_key_epoch: u32,
    /// Historical content key bundles strictly older than `content_key_epoch`.
    pub historical_content_key_bundles: Vec<Value>,
    /// Current access epoch (`>= 1`).
    pub access_epoch: i64,
    /// Ordered committed encrypted updates.
    pub updates: Vec<SimCommittedDocUpdate>,
    /// Known accepted update IDs (for duplicate/conflict detection).
    pub update_ids: BTreeSet<String>,
    /// Latest committed Loro version vector string observed from writers.
    pub latest_version_vector: String,
    /// Optional verified terminal purge proof JSON.
    pub purge_proof: Option<Value>,
    /// Monotonic ISO-8601 timestamp.
    pub updated_at: String,
    /// Position in the discovery lanes.
    pub discovery_order: u64,
}

/// Server-side multipart blob stage.
#[derive(Debug, Clone)]
pub struct SimMultipartStage {
    /// Stage ID.
    pub stage_id: String,
    /// Upload ID.
    pub upload_id: String,
    /// Owning organization ID.
    pub organization_id: String,
    /// Expected total encrypted byte length.
    pub byte_length: u64,
    /// Expected encrypted SHA-256 hex digest.
    pub sha256: String,
    /// Uploaded parts (`part_number -> (bytes, etag)`).
    pub parts: BTreeMap<u32, (Vec<u8>, String)>,
    /// Whether promoted/completed.
    pub promoted: bool,
}

/// Active server attachment binding stored for a document slot.
#[derive(Debug, Clone)]
pub struct SimAttachmentBinding {
    /// Binding UUID.
    pub binding_id: String,
    /// Server blob UUID.
    pub blob_id: String,
    /// Target document UUID.
    pub document_id: String,
    /// Target slot ID.
    pub slot_id: String,
    /// Previous binding ID replaced, if any.
    pub previous_binding_id: Option<String>,
    /// Document manifest hash cited by binding.
    pub document_manifest_hash: String,
    /// Signed binding event JSON (`{ event, body, eventHash }`).
    pub binding_event: Value,
    /// Signed blob `WriteHeader` JSON.
    pub write_header: Value,
    /// `blobKekTargets` projection JSON.
    pub blob_kek_targets: Value,
    /// `writeAuthorization` projection JSON.
    pub write_authorization: Value,
    /// `contentKeyBundle` JSON.
    pub content_key_bundle: Value,
    /// Content key epoch.
    pub content_key_epoch: u32,
}

/// Per-device WebSocket broker mailbox on the simulated server.
#[derive(Debug, Clone, Default)]
pub struct SimWsSession {
    /// Whether this device currently holds an open WebSocket.
    pub connected: bool,
    /// User whose ticket opened the socket.
    pub user_id: String,
    /// Declared container IDs from client `known_containers*`.
    pub declared_containers: BTreeSet<String>,
    /// Declared organization ID from client `known_organizations`.
    pub declared_organization: Option<String>,
    /// Pending server-to-client text frames awaiting deterministic delivery.
    pub outbound_frames: VecDeque<String>,
    /// Acknowledgements that [`FaultSchedule::withheld_ack_devices`] holds back.
    pub withheld_acks: VecDeque<String>,
    /// All client-to-server text frames sent (for protocol order assertions).
    pub observed_client_frames: Vec<String>,
}

/// Security and protocol audit telemetry collected across the entire simulation.
#[derive(Debug, Clone, Default)]
pub struct SimAuditLog {
    /// Count of any Bearer `Authorization` header sent to `sim-r2.test` (MUST stay `0`!).
    pub r2_bearer_leaks: u64,
    /// Count of HTTP requests issued for an organization while that device had the org paused.
    pub paused_org_http_violations: u64,
    /// Count of total HTTP requests handled by the simulated server.
    pub total_http_requests: u64,
    /// Count of R2 presigned part PUT requests handled by the simulated object store.
    pub r2_put_count: u64,
    /// Count of forged-signature / tampered-blob attacks injected.
    pub adversarial_attacks_injected: u64,
    /// Per-device currently paused organizations (populated by cluster harness for audit checks).
    pub device_paused_orgs: BTreeMap<String, BTreeSet<String>>,
    /// Per-device `Unread`/`Failed` pause state (blocks ALL orgs when `true`).
    pub device_pauses_unreadable: BTreeMap<String, bool>,
    /// Paths of requests whose body lacked a field that the API requires.
    pub malformed_requests: Vec<String>,
    /// Count of `/auth/verify` requests rejected for bad/missing challenges or ML-DSA-87 signatures.
    pub auth_signature_rejections: u64,
    /// Count of `POST /documents/:id/sync` writes rejected for bad `WriteHeader`s or revoked writer keys.
    pub write_header_rejections: u64,
    /// Count of `POST /documents/:id/sync` writes rejected with `403` because the user lacked container write access.
    pub write_access_denials: u64,
    /// Count of requests rejected with `401 session_refresh_required`.
    pub session_refresh_rejections: u64,
    /// Count of requests or batch items rejected/deferred for an unsatisfied `minLsn`.
    pub min_lsn_rejections: u64,
    /// Count of container/document mutation `AccessEvent`s or mutation access checks rejected.
    pub access_event_rejections: u64,
}

/// Complete stateful simulated Tearleads server shared across all simulated devices.
#[derive(Debug, Default)]
pub struct SimServer {
    /// Monotonic sequence counter for server LSNs, tickets, and stages.
    pub next_seq: u64,
    /// Active sessions (`bearer_token -> user_id`).
    pub sessions: BTreeMap<String, String>,
    /// Optional signing-key fingerprint bound to each active bearer token.
    pub session_fingerprints: BTreeMap<String, String>,
    /// Expired session tokens that return `401 session_refresh_required` on use.
    pub expired_sessions: BTreeSet<String>,
    /// Active single-use WS tickets (`ticket -> user_id`).
    pub ws_tickets: BTreeMap<String, String>,
    /// Known ML-DSA-87 device/root public key fingerprints (`fingerprint -> user_id`).
    pub user_by_fingerprint: BTreeMap<String, String>,
    /// Registered ML-DSA-87 public keys (`fingerprint -> 2592-byte public key`).
    pub signing_public_keys: BTreeMap<String, Vec<u8>>,
    /// Outstanding one-time auth challenges (`fingerprint -> 64-hex challenge`).
    pub pending_auth_challenges: BTreeMap<String, String>,
    /// Explicit container write grants (`container_id -> user_ids`). When populated for a
    /// container, server-side write checks enforce membership in this set.
    pub container_write_grants: BTreeMap<String, BTreeSet<String>>,
    /// Per-container direct user access levels (`container_id -> (user_id -> "admin"|"write"|"read")`).
    pub container_access_levels: BTreeMap<String, BTreeMap<String, String>>,
    /// Per-container direct group access levels (`container_id -> (group_id -> "admin"|"write"|"read")`).
    pub container_group_grants: BTreeMap<String, BTreeMap<String, String>>,
    /// Per-user container revocation tombstones
    /// (`(user_id, container_id) -> (discovery_order, updated_at, lost_from_parent_id)`).
    pub revoked_user_containers: BTreeMap<(String, String), (u64, String, Option<String>)>,
    /// Per-container document unlink tombstones (`container_id -> (document_id -> (discovery_order, updated_at))`).
    pub document_unlink_tombstones: BTreeMap<String, BTreeMap<String, (u64, String)>>,
    /// When `true`, `POST /documents/:id/sync` verifies container write access and
    /// ML-DSA-87 `WriteHeader` signatures/hashes on every outgoing update.
    pub enforce_write_verification: bool,
    /// Containers keyed by container ID.
    pub containers: BTreeMap<String, SimServerContainer>,
    /// Documents keyed by document ID.
    pub documents: BTreeMap<String, SimServerDocument>,
    /// Active multipart upload stages keyed by stage ID.
    pub stages: BTreeMap<String, SimMultipartStage>,
    /// Promoted encrypted blob bytes in R2 object store (`blob_id -> encrypted bytes`).
    pub blobs: BTreeMap<String, Vec<u8>>,
    /// Active attachment bindings (`document_id -> (slot_id -> binding)`).
    pub bindings_by_doc: BTreeMap<String, BTreeMap<String, SimAttachmentBinding>>,
    /// Per-device WebSocket broker sessions.
    pub ws_sessions: BTreeMap<String, SimWsSession>,
    /// Fault and adversarial attack schedule.
    pub faults: FaultSchedule,
    /// Security & protocol audit log.
    pub audit: SimAuditLog,
    /// Every request the devices sent, for request budgets.
    pub requests: SimRequestLog,
    /// Registered users with their device chains and memberships.
    pub accounts: SimAccounts,
    /// Organization read models and founding policies keyed by organization ID.
    pub org_read_models: BTreeMap<String, SimOrgReadModel>,
    /// Signed writer projections served to devices that verify them.
    pub projections: SimProjections,
    /// Optional witnessed Gate 3 RFC 9162 transparency log and fault schedule.
    pub transparency: Option<crate::transparency::SimTransparencyState>,
}

impl SimServer {
    /// Allocates the next monotonic server sequence number.
    pub fn alloc_seq(&mut self) -> u64 {
        self.next_seq = self.next_seq.saturating_add(1);
        self.next_seq
    }

    /// Republishes a container in its parent's lane at the next discovery order.
    pub fn touch_container(&mut self, container_id: &str, now_iso: &str) {
        let order = self.alloc_seq();
        if let Some(container) = self.containers.get_mut(container_id) {
            container.discovery_order = order;
            now_iso.clone_into(&mut container.updated_at);
        }
    }

    /// Republishes a document, and like the real API every container it is in.
    pub fn touch_document(&mut self, document_id: &str, now_iso: &str) {
        let order = self.alloc_seq();
        let Some(document) = self.documents.get_mut(document_id) else {
            return;
        };
        document.discovery_order = order;
        now_iso.clone_into(&mut document.updated_at);
        for container_id in document.linked_container_ids.clone() {
            self.touch_container(&container_id, now_iso);
        }
    }

    pub(crate) fn is_metadata_document(&self, document_id: &str) -> bool {
        self.containers
            .values()
            .any(|container| container.metadata_document_id == document_id)
    }

    /// Formats the server's current monotonic sequence counter as a WAL LSN (`0/{HEX}`).
    #[must_use]
    pub fn current_lsn(&self) -> String {
        format!("0/{:X}", self.next_seq)
    }
}

#[cfg(test)]
impl SimServerContainer {
    pub(crate) fn test_stub(id: &str, org_id: &str, parent_id: Option<&str>, now: &str) -> Self {
        Self {
            id: id.to_owned(),
            organization_id: org_id.to_owned(),
            parent_id: parent_id.map(str::to_owned),
            system_slot: None,
            manifest_hash: String::new(),
            key_epoch_id: String::new(),
            revoked: false,
            restoration_id: None,
            metadata_document_id: format!("meta-{id}"),
            updated_at: now.to_owned(),
            discovery_order: 1,
        }
    }
}

#[cfg(test)]
impl SimServerDocument {
    pub(crate) fn test_stub(id: &str, org_id: &str, container_id: &str, now: &str) -> Self {
        Self {
            id: id.to_owned(),
            organization_id: org_id.to_owned(),
            linked_container_ids: vec![container_id.to_owned()],
            manifest_hash: String::new(),
            target_hash: String::new(),
            content_key_epoch: 1,
            historical_content_key_bundles: Vec::new(),
            access_epoch: 1,
            updates: Vec::new(),
            update_ids: BTreeSet::new(),
            latest_version_vector: String::new(),
            purge_proof: None,
            updated_at: now.to_owned(),
            discovery_order: 2,
        }
    }
}

/// Signs a deterministic `rootIdentityPop` JSON object for a simulated user.
pub(crate) fn sign_sim_root_identity_pop(
    user_id: &str,
    signing_public_key: &[u8],
    signing_secret_key: &[u8],
    recovery_public_key: &[u8],
) -> Result<serde_json::Value, crate::error::SimError> {
    let pop_err = |err: tearleads_core::keying::KeyingRefusal| {
        crate::error::SimError::Internal(format!("rootIdentityPop: {err}"))
    };
    let unsigned = tearleads_core::transparency::UnsignedRootIdentityPop::from_root_keys(
        user_id,
        crate::server_http::SIM_API_ORIGIN,
        signing_public_key,
        recovery_public_key,
        "2026-04-07T00:00:00.000Z",
    )
    .map_err(pop_err)?;
    let pop_json = tearleads_core::transparency::sign_root_identity_pop(
        unsigned,
        signing_secret_key,
        &[],
        true,
    )
    .map_err(pop_err)?
    .to_canonical_json()
    .map_err(pop_err)?;
    serde_json::from_str(&pop_json)
        .map_err(|err| crate::error::SimError::Internal(format!("rootIdentityPop parse: {err}")))
}
