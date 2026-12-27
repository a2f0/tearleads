//! Wire types for document sync (`POST /documents/pulls/query`, `POST /documents/{id}/sync`, `POST /documents`, and `409` conflicts).
use super::SyncError;
use serde_json::{Map, Value};

/// Maximum items in one `POST /documents/pulls/query` batch.
pub const MAX_DOCUMENT_PULL_BATCH_ITEMS: usize = 32;
/// Maximum outgoing updates per `POST /documents/{id}/sync` request.
pub const MAX_DOCUMENT_SYNC_OUTGOING_UPDATES: usize = 64;
/// Maximum incoming updates per response page.
pub const MAX_DOCUMENT_SYNC_RESPONSE_PAGE_UPDATES: usize = 64;
/// Maximum serialized byte size of one document sync request (`16 MiB`).
pub const MAX_DOCUMENT_SYNC_REQUEST_BYTES: usize = 16 * 1024 * 1024;
/// Maximum peer frontiers named in a `409` peer refusal body.
pub const MAX_DOCUMENT_PEER_FRONTIERS: usize = 64;

/// Pull frontier parameters shared by batched pulls and single-document sync.
#[derive(Debug, Clone)]
pub struct DocumentPullFrontier {
    /// Server document ID.
    pub document_id: String,
    /// Planned positive content-key epoch.
    pub content_key_epoch: u32,
    /// Expected link-set manifest hash.
    pub expected_link_set_manifest_hash: String,
    /// Expected document KEK target hash.
    pub expected_target_hash: String,
    /// Local Loro version vector (`None` when pulling from empty).
    pub local_version_vector: Option<String>,
    /// Optional page update limit (`1..=64`).
    pub max_page_updates: Option<u32>,
    /// Optional WAL LSN floor.
    pub min_lsn: Option<String>,
    /// Optional sendable processed cursor (requires `local_version_vector.is_some()`).
    pub processed_through_update_id: Option<String>,
    /// Optional pull continuation cursor (read-only only).
    pub pull_cursor: Option<String>,
}

impl DocumentPullFrontier {
    /// Serializes pull frontier fields into `obj`, enforcing protocol preconditions.
    ///
    /// # Errors
    /// Returns [`SyncError::Protocol`] if `processed_through_update_id` is set
    /// without `local_version_vector` or `max_page_updates` is out of range.
    pub fn write_fields_into(&self, obj: &mut Map<String, Value>) -> Result<(), SyncError> {
        if self.content_key_epoch == 0 {
            return Err(SyncError::protocol("contentKeyEpoch must be >= 1"));
        }
        if self.processed_through_update_id.is_some() && self.local_version_vector.is_none() {
            return Err(SyncError::protocol(
                "processedThroughUpdateId requires a non-null localVersionVector",
            ));
        }
        if let Some(max_u) = self.max_page_updates
            && (max_u == 0 || max_u as usize > MAX_DOCUMENT_SYNC_RESPONSE_PAGE_UPDATES)
        {
            return Err(SyncError::Protocol(format!(
                "maxPageUpdates must be 1..={MAX_DOCUMENT_SYNC_RESPONSE_PAGE_UPDATES}"
            )));
        }
        obj.insert(
            "contentKeyEpoch".to_owned(),
            serde_json::Value::from(self.content_key_epoch),
        );
        obj.insert(
            "expectedLinkSetManifestHash".to_owned(),
            Value::String(self.expected_link_set_manifest_hash.clone()),
        );
        obj.insert(
            "expectedTargetHash".to_owned(),
            Value::String(self.expected_target_hash.clone()),
        );
        obj.insert(
            "localVersionVector".to_owned(),
            self.local_version_vector
                .as_ref()
                .map_or(Value::Null, |v| Value::String(v.clone())),
        );
        if let Some(max_u) = self.max_page_updates {
            obj.insert("maxPageUpdates".to_owned(), serde_json::Value::from(max_u));
        }
        if let Some(ref lsn) = self.min_lsn {
            obj.insert("minLsn".to_owned(), Value::String(lsn.clone()));
        }
        if let Some(ref cursor) = self.processed_through_update_id {
            obj.insert(
                "processedThroughUpdateId".to_owned(),
                Value::String(cursor.clone()),
            );
        }
        if let Some(ref pull_cursor) = self.pull_cursor {
            obj.insert("pullCursor".to_owned(), Value::String(pull_cursor.clone()));
        }
        obj.insert("supportsPullPagination".to_owned(), Value::Bool(true));
        Ok(())
    }
}

/// Wire outgoing update sent in `POST /documents/{id}/sync`.
#[derive(Debug, Clone)]
pub struct DocumentOutgoingUpdateWire {
    /// Update `UUIDv4` (`contentRecordId`).
    pub id: String,
    /// Base64 Loro `dependencyVersionVector`.
    pub dependency_version_vector: String,
    /// Base64 Loro `partialStartVersionVector`.
    pub partial_start_version_vector: String,
    /// Base64 Loro `partialEndVersionVector`.
    pub partial_end_version_vector: String,
    /// Keyed HMAC-SHA256 `plaintextHash`.
    pub plaintext_hash: String,
    /// Canonical JSON `encryptedData` wire envelope.
    pub encrypted_data: String,
    /// Signed `WriteHeader` JSON object.
    pub write_header: Value,
}

impl DocumentOutgoingUpdateWire {
    /// Serializes into wire JSON.
    #[must_use]
    pub fn to_json(&self) -> Value {
        crate::json_obj! {
            "id": &self.id,
            "dependencyVersionVector": &self.dependency_version_vector,
            "partialStartVersionVector": &self.partial_start_version_vector,
            "partialEndVersionVector": &self.partial_end_version_vector,
            "plaintextHash": &self.plaintext_hash,
            "encryptedData": &self.encrypted_data,
            "writeHeader": &self.write_header,
        }
    }
}

/// One incoming served update in `DocumentSyncResponse`.
#[derive(Debug, Clone)]
pub struct DocumentSyncUpdateWire {
    /// Update `UUIDv4`.
    pub id: String,
    /// Server document ID.
    pub document_id: String,
    /// Document link-set manifest epoch authorizing the write (`accessEpoch`).
    /// May lag behind `write_header.contentKeyEpoch` when a container rekey
    /// rotates the document DEK without changing the document link-set manifest.
    pub access_epoch: u32,
    /// Writer signing key fingerprint.
    pub author_fingerprint: String,
    /// Server commit timestamp.
    pub created_at: String,
    /// Base64 Loro `dependencyVersionVector`.
    pub dependency_version_vector: String,
    /// Base64 Loro `partialStartVersionVector`.
    pub partial_start_version_vector: String,
    /// Base64 Loro `partialEndVersionVector`.
    pub partial_end_version_vector: String,
    /// Keyed HMAC-SHA256 `plaintextHash`.
    pub plaintext_hash: String,
    /// Wire `encryptedData` JSON envelope.
    pub encrypted_data: String,
    /// Signed `WriteHeader` JSON object.
    pub write_header: Value,
    /// Optional server-provided `authorizationTargets` array (present when the
    /// update's signed `targetHash` differs from the planned bundle's targets).
    pub authorization_targets: Option<Vec<Value>>,
}

impl DocumentSyncUpdateWire {
    /// Content-key (DEK) epoch declared by the signed `writeHeader`, falling
    /// back to `access_epoch` only when `writeHeader.contentKeyEpoch` is absent.
    /// Full cryptographic verification (`assert_write_header_binds_update_record`
    /// and `decrypt_document_loro_update_typed`) binds this epoch to the signed
    /// header, encrypted envelope, nonce domain, commitment, and AES-GCM AAD.
    #[must_use]
    pub fn content_key_epoch(&self) -> u32 {
        self.write_header
            .get("contentKeyEpoch")
            .and_then(Value::as_u64)
            .filter(|&e| e >= 1)
            .and_then(|e| u32::try_from(e).ok())
            .unwrap_or(self.access_epoch)
    }
}

/// Pagination upper bound of a `DocumentSyncResponse`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct DocumentSyncPullPageWire {
    /// True when more pages remain.
    pub has_more: bool,
    /// Continuation cursor (present iff `has_more`).
    pub next_cursor: Option<String>,
    /// True on page 1 when `processedThroughUpdateId` was missing on the server.
    pub processed_cursor_missing: bool,
    /// Update count through `through_update_id` (`0` iff `through_update_id.is_none()`).
    pub through_update_count: i64,
    /// Upper-bound update `UUIDv4`.
    pub through_update_id: Option<String>,
}

/// Validated `DocumentSyncResponse`.
#[derive(Debug, Clone)]
pub struct DocumentSyncResponseWire {
    /// Server document ID.
    pub document_id: String,
    /// Accepted outgoing update IDs (subset of sent IDs, distinct).
    pub accepted_outgoing_update_ids: Vec<String>,
    /// Server WAL commit LSN (`"0/0"` iff `commit_lsn_tracked == false`).
    pub commit_lsn: Option<String>,
    /// True when `commitLsnMode == "tracked"`.
    pub commit_lsn_tracked: bool,
    /// Historical content-key bundles (distinct epochs strictly `< planned_epoch`).
    pub content_key_bundles: Vec<Value>,
    /// Pull pagination metadata.
    pub pull_page: DocumentSyncPullPageWire,
    /// Served incoming updates in commit order (distinct IDs).
    pub updates: Vec<DocumentSyncUpdateWire>,
}

/// Refused peer and server's committed frontier on it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocumentPeerFrontier {
    /// Decimal Loro peer ID (`u64`).
    pub peer_id: String,
    /// Committed counter frontier (`>= 0`).
    pub committed_end_counter: i32,
}

/// Structured `409` conflict kind returned by document sync.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DocumentSyncConflictKind {
    /// Generic sync conflict (`document_sync_conflict`).
    Conflict,
    /// Access/projection state stale (`document_sync_state_stale`).
    StateStale {
        /// Optional stale principal heads returned for policy repair.
        principal_heads: Vec<Value>,
    },
    /// Outgoing update ID collided with a committed update (`document_sync_update_id_conflict`).
    UpdateIdConflict,
    /// Inline container rekey requires standalone descendant repair.
    DescendantRekeysRequired,
    /// Outgoing update extended a peer owned by another user (`document_sync_peer_owned`).
    PeerOwned {
        /// Refused peer frontiers.
        peer_frontiers: Vec<DocumentPeerFrontier>,
    },
    /// Outgoing update depended on an uncommitted op (`document_sync_dependency_uncommitted`).
    DependencyUncommitted {
        /// Refused peer frontiers.
        peer_frontiers: Vec<DocumentPeerFrontier>,
    },
}

/// Per-item failure inside `POST /documents/pulls/query`.
#[derive(Debug, Clone)]
pub enum DocumentPullItemFailure {
    /// `400` bad request (including `document_sync_content_key_epoch_ahead`).
    BadRequest {
        /// Optional server error code.
        code: Option<String>,
        /// Error message.
        error: String,
    },
    /// `402` organization payment required.
    #[cfg(feature = "billing")]
    PaymentRequired {
        /// Optional organization ID.
        organization_id: Option<String>,
        /// Error message.
        error: String,
    },
    /// `403` access or org 2FA refusal (and `402` in builds without the `billing` feature).
    Forbidden {
        /// Optional error code.
        code: Option<String>,
        /// Error message.
        error: String,
    },
    /// `404` (only `code == Some("document_not_found")` authorizes teardown).
    NotFound {
        /// Optional error code.
        code: Option<String>,
        /// Error message.
        error: String,
    },
    /// `409` structured sync conflict.
    Conflict(DocumentSyncConflictKind),
}

/// One outcome from `POST /documents/pulls/query`.
#[derive(Debug, Clone)]
pub enum DocumentPullBatchResult {
    /// Pulled sync page ready for verification & application.
    Sync {
        /// Server document ID.
        document_id: String,
        /// Validated sync response.
        response: DocumentSyncResponseWire,
    },
    /// Server deferred this document to keep batch latency bounded.
    Deferred {
        /// Server document ID.
        document_id: String,
    },
    /// Per-document failure (`400`, `402`, `403`, `404`, `409`).
    Failure {
        /// Server document ID.
        document_id: String,
        /// Typed failure.
        failure: DocumentPullItemFailure,
    },
}

/// Summary returned by [`super::document_pull::judge_and_apply_pulled_document_page`].
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct AppliedPullPageOutcome {
    /// Update IDs accepted and appended to durable tail history.
    pub accepted_update_ids: Vec<String>,
    /// Update IDs judged void on this page.
    pub voided_update_ids: Vec<String>,
    /// Update IDs deferred due to scratch rebuild budget exhaustion.
    pub deferred_update_ids: Vec<String>,
    /// Update IDs that reused this device's own peer ID.
    pub preempted_update_ids: Vec<String>,
    /// Resulting durable frontier version vector.
    pub frontier_version_vector: String,
    /// True when more pages or deferred updates remain to pull.
    pub has_more: bool,
}

/// Identity tuple binding a writer's ML-DSA-87 public key to the exact
/// `(writerUserId, writerDeviceId, writerKeyFingerprint)` named in a `WriteHeader`.
///
/// Keying the public-key table by this full tuple prevents a lower-privileged
/// member from signing with their own key while naming an admin in `writerUserId`.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct WriterKeyIdentity {
    /// Writer user ID (`writeHeader.writerUserId`).
    pub writer_user_id: String,
    /// Writer device ID (`writeHeader.writerDeviceId`).
    pub writer_device_id: String,
    /// Lowercase 64-hex SHA-256 fingerprint of the writer's ML-DSA-87 public key.
    pub writer_key_fingerprint: String,
}

impl WriterKeyIdentity {
    /// Creates a [`WriterKeyIdentity`] from string slices.
    #[must_use]
    pub fn new(user_id: &str, device_id: &str, key_fingerprint: &str) -> Self {
        Self {
            writer_user_id: user_id.to_owned(),
            writer_device_id: device_id.to_owned(),
            writer_key_fingerprint: key_fingerprint.to_owned(),
        }
    }
}

/// Verified document write-authorization evidence supplied to `tearleads-core`
/// `verify_write_header` (`assert_document_authorization`), proving the writer
/// held write/admin access on the committed document link set and authorizing
/// container paths at `(accessManifestHash, targetHash)`.
#[derive(Debug, Clone)]
pub struct DocumentWriteAuthorizationEvidence {
    /// Verified document link-set manifest:
    /// `{ manifestHash, state: { documentId, organizationId, epoch, linkedContainerIds } }`.
    pub document_manifest: Value,
    /// Verified document KEK targets:
    /// `{ documentId, linkSetManifestHash, documentKeyTargetHash, targets: [{ containerId, containerManifestHash }] }`.
    pub document_kek_targets: Value,
    /// Verified container manifests along the authorizing chains:
    /// `[{ manifestHash, state, principals }]`.
    pub containers: Vec<Value>,
    /// Index chains into `containers` (`AuthorizingPaths::read`).
    pub chains: Vec<Vec<usize>>,
    /// Flat `(chain_index, length)` pairs naming each authorizing container path.
    pub authorizing_container_paths: Vec<usize>,
    /// Optional inline verified principal-policy directory (`principalPolicies`).
    pub principal_policies: Option<Value>,
    /// Whether paths are evaluated as of their cited historical manifests.
    pub historical: bool,
    /// Container manifest hashes cited by `document_manifest` and its verified
    /// predecessors (`collectDocumentManifestFloorHashes`). Scoped write/bind
    /// authorizations must cite container heads descending from these floors.
    pub floor_manifest_hashes: Vec<String>,
    /// Map from verified container `manifestHash` to that container event's
    /// signed `dependencyManifestHashes`, used by ancestor non-regression checks.
    pub container_event_dependencies: tearleads_core::canonical::StringMap<Vec<String>>,
}

impl DocumentWriteAuthorizationEvidence {
    /// Serializes the `documentAuthorization` crossing JSON expected by
    /// `tearleads_core::keying::document::header::verify_write_header`.
    #[must_use]
    pub fn to_authorization_json(&self) -> Value {
        serialize_authorization_json(
            &self.document_manifest,
            &self.document_kek_targets,
            &self.containers,
            &self.chains,
            &self.authorizing_container_paths,
            self.principal_policies.as_ref(),
        )
    }

    /// Test-only convenience constructor for a single-container direct-grant
    /// document authorization fixture (`containers = [container]`,
    /// `chains = [[0]]`, `authorizing_container_paths = [0, 1]`).
    #[cfg(test)]
    #[must_use]
    #[allow(clippy::too_many_arguments)]
    pub fn single_direct_container(
        document_id: &str,
        organization_id: &str,
        document_manifest_hash: &str,
        document_target_hash: &str,
        container_id: &str,
        container_manifest_hash: &str,
        direct_grants: &[Value],
        historical: bool,
    ) -> Self {
        Self {
            document_manifest: serde_json::json!({
                "manifestHash": document_manifest_hash,
                "state": {
                    "documentId": document_id,
                    "organizationId": organization_id,
                    "epoch": 1,
                    "linkedContainerIds": [container_id],
                },
            }),
            document_kek_targets: serde_json::json!({
                "documentId": document_id,
                "linkSetManifestHash": document_manifest_hash,
                "documentKeyTargetHash": document_target_hash,
                "targets": [{
                    "containerId": container_id,
                    "containerManifestHash": container_manifest_hash,
                }],
            }),
            containers: vec![serde_json::json!({
                "manifestHash": container_manifest_hash,
                "state": {
                    "containerId": container_id,
                    "organizationId": organization_id,
                    "parentContainerId": Value::Null,
                    "parentManifestHash": Value::Null,
                    "systemSlot": Value::Null,
                    "directGrants": direct_grants,
                },
                "principals": [],
            })],
            chains: vec![vec![0]],
            authorizing_container_paths: vec![0, 1],
            principal_policies: None,
            historical,
            floor_manifest_hashes: Vec::new(),
            container_event_dependencies: tearleads_core::canonical::StringMap::new(),
        }
    }
}

pub(super) fn serialize_authorization_json(
    document_manifest: &Value,
    document_kek_targets: &Value,
    containers: &[Value],
    chains: &[Vec<usize>],
    authorizing_container_paths: &[usize],
    principal_policies: Option<&Value>,
) -> Value {
    let mut obj = Map::new();
    obj.insert("documentManifest".to_owned(), document_manifest.clone());
    obj.insert(
        "documentKekTargets".to_owned(),
        document_kek_targets.clone(),
    );
    obj.insert("containers".to_owned(), Value::Array(containers.to_vec()));
    obj.insert(
        "chains".to_owned(),
        Value::Array(
            chains
                .iter()
                .map(|chain| {
                    Value::Array(chain.iter().map(|&idx| Value::Number(idx.into())).collect())
                })
                .collect(),
        ),
    );
    obj.insert(
        "authorizingContainerPaths".to_owned(),
        Value::Array(
            authorizing_container_paths
                .iter()
                .map(|&n| Value::Number(n.into()))
                .collect(),
        ),
    );
    if let Some(policies) = principal_policies {
        obj.insert("principalPolicies".to_owned(), policies.clone());
    }
    Value::Object(obj)
}
