//! Explicit wire-JSON boundary for document purge proofs, manifest
//! identities, and the wire commit entrypoint.
//!
//! Untrusted wire `serde_json::Value` proof parsing lives here (and in
//! `purge_parse.rs`) so internal verification, standing, and settlement
//! modules operate strictly on typed domain structs and borrowed ID newtypes.

use serde_json::{Map, Value};
use tearleads_client::ports::StoragePort;
use tearleads_core::canonical::StringMap;
use tearleads_core::keying::KeyingVerificationCode;

use crate::sync::deletions::purge::{
    CommittedDocumentPurge, DocumentPurgeLocalMode, verify_and_commit_parsed_purge_proof,
};
use crate::sync::deletions::purge_path::PathStanding;
use crate::sync::deletions::purge_standing::{PurgeGrounds, PurgeStanding, contradiction};
use crate::sync::deletions::purge_types::{DocumentPurgeCommitContext, VerifiedContainerPath};
use crate::sync::documents::document_stale_heal_support::req_field;
use crate::sync::ids::{ContainerId, DocumentId, ManifestHash, OrganizationId};
use crate::sync::mutations::author::derive_container_manifest_from_state;
use crate::sync::runner::executor_peer_collect::collect_missing_projection_signer_users;
use crate::sync::runner::executor_principal_signers::{
    ReferencedGroupTarget, collect_projection_group_refs,
};
use crate::sync::steps::policy::step_projection_checkpoints::collect_manifest_links;
use crate::sync::{SyncError, WriterKeyMap, is_sha256_hex};

/// Borrowed manifest identity (`objectId`, `organizationId`, `manifestHash`, `epoch`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(in crate::sync) struct ManifestIdentity<'a> {
    pub(in crate::sync) object_id: &'a str,
    pub(in crate::sync) organization_id: OrganizationId<'a>,
    pub(in crate::sync) manifest_hash: ManifestHash<'a>,
    pub(in crate::sync) epoch: i64,
}

/// Owned manifest identity parsed from wire JSON.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(in crate::sync) struct OwnedManifestIdentity {
    pub(in crate::sync) object_id: String,
    pub(in crate::sync) organization_id: String,
    pub(in crate::sync) manifest_hash: String,
    pub(in crate::sync) epoch: i64,
}

impl OwnedManifestIdentity {
    #[must_use]
    fn from_borrowed(ident: ManifestIdentity<'_>) -> Self {
        Self {
            object_id: ident.object_id.to_owned(),
            organization_id: ident.organization_id.as_str().to_owned(),
            manifest_hash: ident.manifest_hash.as_str().to_owned(),
            epoch: ident.epoch,
        }
    }

    #[must_use]
    pub(in crate::sync) fn as_ref(&self) -> ManifestIdentity<'_> {
        ManifestIdentity {
            object_id: &self.object_id,
            organization_id: OrganizationId::new(&self.organization_id),
            manifest_hash: ManifestHash::new(&self.manifest_hash),
            epoch: self.epoch,
        }
    }
}

/// Extracts the id, organization, manifest hash, and epoch from a manifest bundle.
///
/// # Errors
/// Returns [`SyncError::Protocol`] when required fields are missing or malformed.
pub(in crate::sync) fn parse_manifest_identity<'a>(
    bundle: &'a Value,
    id_field: &str,
) -> Result<ManifestIdentity<'a>, SyncError> {
    let state = bundle
        .get("state")
        .ok_or_else(|| SyncError::protocol("purge proof manifest missing state"))?;
    let epoch = state
        .get("epoch")
        .and_then(Value::as_i64)
        .ok_or_else(|| SyncError::protocol("purge proof manifest missing integer epoch"))?;
    let org = req_field(state, "organizationId", "purge proof state")?;
    let hash = req_field(bundle, "manifestHash", "purge proof manifest")?;
    Ok(ManifestIdentity {
        object_id: req_field(state, id_field, "purge proof state")?,
        organization_id: OrganizationId::new(org),
        manifest_hash: ManifestHash::new(hash),
        epoch,
    })
}

/// Canonical `{ manifestHash, state }` container path entry with parsed identity.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(in crate::sync) struct CanonicalContainerHead {
    pub(in crate::sync) container_id: String,
    pub(in crate::sync) organization_id: String,
    pub(in crate::sync) manifest_hash: String,
    pub(in crate::sync) epoch: i64,
    pub(in crate::sync) entry: Value,
}

impl CanonicalContainerHead {
    /// Derives `manifestHash` from `bundle.state`, enforces consistency against any
    /// claimed `manifestHash`, and extracts typed identity fields.
    ///
    /// # Errors
    /// Returns [`SyncError::Protocol`] on malformed JSON or [`SyncError::Keying`]
    /// on `HashMismatch`.
    pub(in crate::sync) fn from_wire_bundle(bundle: &Value) -> Result<Self, SyncError> {
        let state = bundle
            .get("state")
            .ok_or_else(|| SyncError::protocol("purge path entry missing state"))?;
        let head = derive_container_manifest_from_state(state)?;
        if let Some(claimed) = bundle.get("manifestHash").filter(|v| !v.is_null()) {
            let claimed = claimed.as_str().ok_or_else(|| {
                SyncError::protocol("purge path entry manifestHash must be string")
            })?;
            if claimed != head.manifest_hash {
                return Err(contradiction(
                    KeyingVerificationCode::HashMismatch,
                    "a folder on the path has a manifestHash that disagrees with its state",
                ));
            }
        }
        let entry = crate::json_obj! { "manifestHash": head.manifest_hash, "state": head.state };
        Self::from_verified_entry(&entry)
    }

    /// Parses identity metadata from an already-verified `{ manifestHash, state }` entry
    /// without re-deriving `manifestHash`. Callers must only pass entries produced from
    /// an already-verified projection or `from_wire_bundle`.
    ///
    /// # Errors
    /// Returns [`SyncError::Protocol`] on malformed manifest entry JSON.
    pub(super) fn from_verified_entry(entry: &Value) -> Result<Self, SyncError> {
        let ident = parse_manifest_identity(entry, "containerId")?;
        Ok(Self {
            container_id: ident.object_id.to_owned(),
            organization_id: ident.organization_id.as_str().to_owned(),
            manifest_hash: ident.manifest_hash.as_str().to_owned(),
            epoch: ident.epoch,
            entry: entry.clone(),
        })
    }

    #[must_use]
    pub(in crate::sync) fn container_id(&self) -> ContainerId<'_> {
        ContainerId::new(&self.container_id)
    }

    #[must_use]
    pub(in crate::sync) fn organization_id(&self) -> OrganizationId<'_> {
        OrganizationId::new(&self.organization_id)
    }
}

/// Parses a slice of wire container path entries into [`CanonicalContainerHead`]s.
///
/// # Errors
/// Returns [`SyncError`] if any bundle is malformed or has a mismatched `manifestHash`.
pub(in crate::sync) fn parse_wire_container_path(
    entries: &[Value],
) -> Result<Vec<CanonicalContainerHead>, SyncError> {
    entries
        .iter()
        .map(CanonicalContainerHead::from_wire_bundle)
        .collect()
}

/// Document standing inputs extracted from a wire purge proof.
#[derive(Debug, Clone)]
pub(in crate::sync) struct PurgeStandingInput {
    pub(in crate::sync) document_head: OwnedManifestIdentity,
    pub(in crate::sync) predecessors: Vec<OwnedManifestIdentity>,
    pub(in crate::sync) served_org_check: Value,
}

fn parse_predecessor_identities(proof: &Value) -> Result<Vec<OwnedManifestIdentity>, SyncError> {
    proof
        .get("documentManifestPredecessors")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .map(|bundle| {
            parse_manifest_identity(bundle, "documentId").map(OwnedManifestIdentity::from_borrowed)
        })
        .collect()
}

impl PurgeStandingInput {
    fn from_parts(
        head: &Value,
        predecessors: Vec<OwnedManifestIdentity>,
        authorizing_path: &[Value],
    ) -> Result<Self, SyncError> {
        let head_id = parse_manifest_identity(head, "documentId")?;
        let served_org_check = crate::json_obj! {
            "documentManifest": head,
            "authorizingContainerPaths": crate::json_arr![crate::json_obj! { "path": authorizing_path }],
        };
        Ok(Self {
            document_head: OwnedManifestIdentity::from_borrowed(head_id),
            predecessors,
            served_org_check,
        })
    }

    /// Extracts document manifest identity, predecessor identities, and the
    /// `{ documentManifest, authorizingContainerPaths }` payload checked against
    /// known organizations.
    ///
    /// # Errors
    /// Returns [`SyncError::Protocol`] if `documentManifest` or any predecessor is malformed.
    pub(in crate::sync) fn from_wire(
        proof: &Value,
        authorizing_path: &[Value],
    ) -> Result<Self, SyncError> {
        let head = proof
            .get("documentManifest")
            .ok_or_else(|| SyncError::protocol("purge proof missing documentManifest"))?;
        Self::from_parts(head, parse_predecessor_identities(proof)?, authorizing_path)
    }
}

/// Signer metadata parsed from `proof.purgeEvent.event`.
#[derive(Debug, Clone)]
pub(in crate::sync) struct PurgeClaimSignerFields {
    pub(in crate::sync) organization_id: String,
    pub(in crate::sync) signer_user_id: String,
    pub(in crate::sync) signer_device_id: String,
    pub(in crate::sync) signer_fp: String,
}

/// Parses `purgeEvent.event` signer identity fields from wire purge proof JSON.
///
/// # Errors
/// Returns [`SyncError::Protocol`] if `purgeEvent.event` or a required string field is missing.
pub(in crate::sync) fn parse_purge_claim_signer(
    proof: &Value,
) -> Result<PurgeClaimSignerFields, SyncError> {
    let event = proof
        .pointer("/purgeEvent/event")
        .ok_or_else(|| SyncError::protocol("purge proof missing purgeEvent.event"))?;
    let field = |name| req_field(event, name, "purge event").map(str::to_owned);
    Ok(PurgeClaimSignerFields {
        organization_id: field("organizationId")?,
        signer_user_id: field("signerUserId")?,
        signer_device_id: field("signerDeviceId")?,
        signer_fp: field("signerKeyFingerprint")?,
    })
}

/// Parses `authorizingContainerPath` from a wire purge proof into canonical heads.
///
/// # Errors
/// Returns [`SyncError`] if any path entry is malformed or has a mismatched `manifestHash`.
pub(in crate::sync) fn parse_proof_authorizing_path(
    proof: &Value,
) -> Result<Vec<CanonicalContainerHead>, SyncError> {
    parse_wire_container_path(raw_proof_authorizing_path(proof))
}

/// Raw `authorizingContainerPath` slice on a wire purge proof.
#[must_use]
pub(in crate::sync) fn raw_proof_authorizing_path(proof: &Value) -> &[Value] {
    proof
        .get("authorizingContainerPath")
        .and_then(Value::as_array)
        .map_or(&[][..], Vec::as_slice)
}

/// Structurally validated wire `DocumentPurgeProof` payload ready for
/// cryptographic verification and atomic checkpoint settlement.
#[derive(Debug, Clone)]
pub(in crate::sync) struct ParsedPurgeProof {
    pub(in crate::sync) raw_event: Value,
    pub(in crate::sync) raw_body: Value,
    pub(in crate::sync) doc_manifest_hash: String,
    pub(in crate::sync) doc_state: Map<String, Value>,
    pub(in crate::sync) doc_epoch: i64,
    pub(in crate::sync) reclaimed_blob_storage_keys: Vec<String>,
    doc_manifest: Value,
    predecessors: Vec<OwnedManifestIdentity>,
}

impl ParsedPurgeProof {
    /// Parses and validates wire JSON for `expected_document_id` and
    /// `expected_organization_id` at the wire boundary.
    ///
    /// # Errors
    /// Returns [`SyncError::Protocol`] on malformed proof or mismatched target/org.
    pub(in crate::sync) fn parse_for_commit(
        proof: &Value,
        expected_document_id: DocumentId<'_>,
        expected_organization_id: OrganizationId<'_>,
    ) -> Result<Self, SyncError> {
        let proof_obj = proof
            .as_object()
            .ok_or_else(|| SyncError::protocol("document purge proof must be a JSON object"))?;
        if proof_obj.get("documentId").and_then(Value::as_str)
            != Some(expected_document_id.as_str())
        {
            return Err(SyncError::protocol(
                "document purge proof targets the wrong document",
            ));
        }
        let purge_event_bundle = proof_obj
            .get("purgeEvent")
            .and_then(Value::as_object)
            .ok_or_else(|| SyncError::protocol("document purge proof missing purgeEvent"))?;
        let raw_event = purge_event_bundle
            .get("event")
            .ok_or_else(|| SyncError::protocol("document purge proof missing purgeEvent.event"))?
            .clone();
        let raw_body = purge_event_bundle
            .get("body")
            .ok_or_else(|| SyncError::protocol("document purge proof missing purgeEvent.body"))?
            .clone();
        let doc_manifest_value = proof_obj
            .get("documentManifest")
            .ok_or_else(|| SyncError::protocol("document purge proof missing documentManifest"))?;
        let doc_manifest = doc_manifest_value
            .as_object()
            .ok_or_else(|| SyncError::protocol("document purge proof missing documentManifest"))?;
        let doc_manifest_hash = doc_manifest
            .get("manifestHash")
            .and_then(Value::as_str)
            .filter(|h| is_sha256_hex(h))
            .ok_or_else(|| {
                SyncError::protocol(
                    "document purge proof documentManifest missing valid manifestHash",
                )
            })?
            .to_owned();
        let doc_state = doc_manifest
            .get("state")
            .and_then(Value::as_object)
            .ok_or_else(|| {
                SyncError::protocol("document purge proof documentManifest missing state")
            })?
            .clone();
        if doc_state.get("organizationId").and_then(Value::as_str)
            != Some(expected_organization_id.as_str())
        {
            return Err(SyncError::protocol(
                "document purge proof belongs to another organization",
            ));
        }
        let doc_epoch = doc_state
            .get("epoch")
            .and_then(Value::as_i64)
            .filter(|&e| e >= 1)
            .ok_or_else(|| {
                SyncError::protocol("document purge proof missing positive state.epoch")
            })?;
        let reclaimed_blob_storage_keys = proof_obj
            .get("reclaimedBlobStorageKeys")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect();
        let predecessors = parse_predecessor_identities(proof)?;
        Ok(Self {
            raw_event,
            raw_body,
            doc_manifest_hash,
            doc_state,
            doc_epoch,
            reclaimed_blob_storage_keys,
            doc_manifest: doc_manifest_value.clone(),
            predecessors,
        })
    }

    /// Builds the standing-comparison input for the given verified `authorizing_path`.
    ///
    /// # Errors
    /// Returns [`SyncError::Protocol`] if `documentManifest` lacks a valid identity.
    pub(in crate::sync) fn standing_input(
        &self,
        authorizing_path: &VerifiedContainerPath,
    ) -> Result<PurgeStandingInput, SyncError> {
        PurgeStandingInput::from_parts(
            &self.doc_manifest,
            self.predecessors.clone(),
            authorizing_path.as_slice(),
        )
    }
}

/// Projection-shaped history evidence carried by a [`super::purge_claim::PurgeClaim`]
/// for signer/group warmup and lineage verification.
#[derive(Debug, Clone)]
pub(in crate::sync) struct PurgeHistoryEvidence(Value);

impl PurgeHistoryEvidence {
    /// Builds projection-shaped evidence for the unverified history of `proof`.
    #[must_use]
    pub(in crate::sync) fn from_wire(
        proof: &Value,
        head: &PurgeStanding,
        path: &PathStanding,
    ) -> Self {
        let mut evidence = Map::new();
        let mut take = |name: &str, field: &str| {
            let part = proof.get(field).cloned().unwrap_or(Value::Null);
            let _ = evidence.insert(name.to_owned(), part);
        };
        if *head != PurgeStanding::VerifiedHead {
            take("documentManifest", "documentManifest");
            take("documentManifestHistory", "documentManifestPredecessors");
            take(
                "documentManifestContainerPaths",
                "documentManifestContainerPaths",
            );
        } else if !path.has_news() && !path.has_older() {
            let named: Vec<Value> = path.named.iter().map(|h| h.entry.clone()).collect();
            return Self(crate::json_obj! { "path": named });
        }
        take(
            "documentContainerManifestHistory",
            "documentContainerManifestHistory",
        );
        take("path", "authorizingContainerPath");
        Self(Value::Object(evidence))
    }

    #[must_use]
    pub(in crate::sync) const fn as_value(&self) -> &Value {
        &self.0
    }

    /// Collects signer user IDs missing from `signers` across this history evidence.
    #[must_use]
    pub(in crate::sync) fn missing_signer_users(&self, signers: &WriterKeyMap) -> Vec<String> {
        collect_missing_projection_signer_users(&self.0, signers)
    }

    /// Collects referenced principal group policies named by this history evidence.
    pub(in crate::sync) fn collect_group_refs(&self, out: &mut Vec<ReferencedGroupTarget>) {
        collect_projection_group_refs(&self.0, out);
    }

    #[cfg(test)]
    pub(in crate::sync) fn empty_for_test() -> Self {
        Self(serde_json::json!({}))
    }

    fn array_field(&self, field: &str) -> &[Value] {
        self.0
            .get(field)
            .and_then(Value::as_array)
            .map_or(&[][..], Vec::as_slice)
    }

    /// Extracts verified document manifest predecessor links (`manifestHash -> (prev, epoch)`).
    #[must_use]
    pub(in crate::sync) fn document_manifest_links(&self) -> StringMap<(Option<String>, i64)> {
        let mut links = StringMap::new();
        collect_manifest_links(self.array_field("documentManifestHistory"), &mut links);
        let last = self.0.get("documentManifest");
        collect_manifest_links(last.map_or(&[], std::slice::from_ref), &mut links);
        links
    }

    /// Extracts verified container manifest predecessor links (`manifestHash -> (prev, epoch)`).
    #[must_use]
    pub(in crate::sync) fn container_manifest_links(&self) -> StringMap<(Option<String>, i64)> {
        let mut links = StringMap::new();
        collect_manifest_links(self.array_field("path"), &mut links);
        collect_manifest_links(
            self.array_field("documentContainerManifestHistory"),
            &mut links,
        );
        links
    }
}

/// Cryptographically verifies a wire `DocumentPurgeProof` JSON object and commits
/// the immutable local `document_purge_checkpoints` pin and projection teardown.
///
/// # Errors
/// Returns [`SyncError`] on malformed proof, target/org mismatch, ML-DSA-87
/// signature refusal, unauthorized signer, checkpoint rollback, pin equivocation,
/// or [`SyncError::MissingPurgeProof`] when the proof diverges from verified state.
pub fn verify_and_commit_document_purge_proof<S: StoragePort + ?Sized>(
    storage: &mut S,
    proof: &Value,
    ctx: &DocumentPurgeCommitContext<'_>,
) -> Result<CommittedDocumentPurge, SyncError> {
    let parsed = ParsedPurgeProof::parse_for_commit(proof, ctx.document_id, ctx.organization_id)?;
    let grounds = PurgeGrounds::default();
    let mode = DocumentPurgeLocalMode::MarkRemotelyPurgedDeleteProjections;
    verify_and_commit_parsed_purge_proof(storage, &parsed, ctx, mode, &grounds, None)
}
