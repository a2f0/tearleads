//! Types and metadata helpers for interactive CRDT document editing sessions
//! across all 26 registered Tearleads document kinds.

use tearleads_core::canonical::StringMap;

use loro::{LoroDoc, LoroValue, PeerID, ValueOrContainer};

use crate::crdt::document_shape::{
    DEFAULT_DOCUMENT_KIND, DOCUMENT_METADATA_MAP_KEY, DocumentAttachment, DocumentRow,
    DocumentRowAttribution,
};
use crate::crdt::{EngineCrdtError, encode_encoded_version_vector, merge_version_vectors};
use crate::materializer::ProjectionSliceChanges;
use crate::projectors::DocumentFieldValidationIssue;
use tearleads_client::repos::documents::DocumentRecord;

/// Default local app kind for ordinary user documents.
pub const DOCUMENTS_APP_KIND: &str = "documents";
pub use tearleads_client::repos::container_access::{
    CONTAINER_METADATA_APP_KIND, normalize_effective_access_level,
};

const DOCUMENT_ICON_KEY: &str = "icon";
const MAX_ICON_ID_LENGTH: usize = 96;

/// Returns `true` when `effective_access_level` authorizes local document/container writes.
#[must_use]
pub fn can_write_effective_access_level(level: &str) -> bool {
    matches!(level, "write" | "admin")
}

/// Resolves the outgoing-delta export base version vector for an existing
/// persisted document, preserving unexported `deferRemoteSync` operations by
/// starting from `pending_base_version` (merged with `committed_version` when
/// both are set) and falling back to `doc.oplog_vv()` when unset.
///
/// # Errors
/// Returns [`EngineCrdtError`] if merging persisted version vectors fails.
pub fn resolve_export_base_version(
    existing: &DocumentRecord,
    doc: &LoroDoc,
) -> Result<String, EngineCrdtError> {
    let pending_base = existing
        .pending_base_version
        .as_deref()
        .filter(|s| !s.is_empty());
    let committed = existing
        .committed_version
        .as_deref()
        .filter(|s| !s.is_empty());
    match (pending_base, committed) {
        (Some(pb), Some(cv)) => merge_version_vectors(&[pb, cv]),
        (Some(pb), None) => Ok(pb.to_owned()),
        (None, _) => Ok(encode_encoded_version_vector(&doc.oplog_vv())),
    }
}

fn is_valid_icon_segment(seg: &str) -> bool {
    if seg.is_empty() || seg.starts_with('-') || seg.ends_with('-') {
        return false;
    }
    let mut prev_dash = false;
    for byte in seg.bytes() {
        if byte == b'-' {
            if prev_dash {
                return false;
            }
            prev_dash = true;
        } else if byte.is_ascii_lowercase() || byte.is_ascii_digit() {
            prev_dash = false;
        } else {
            return false;
        }
    }
    true
}

/// Trims and lowercases a candidate namespaced icon slug (`<namespace>:<name>`),
/// returning `None` unless well formed (matching `validators/src/iconId.ts`).
#[must_use]
pub fn normalize_icon_id(raw: Option<&str>) -> Option<String> {
    let candidate = raw?.trim().to_ascii_lowercase();
    if candidate.is_empty() || candidate.len() > MAX_ICON_ID_LENGTH {
        return None;
    }
    let (ns, name) = candidate.split_once(':')?;
    if name.contains(':') {
        return None;
    }
    if is_valid_icon_segment(ns) && is_valid_icon_segment(name) {
        Some(candidate)
    } else {
        None
    }
}

/// Reads the normalized custom icon slug from `metadata.icon` without mutating `doc`.
#[must_use]
pub fn read_stored_document_icon(doc: &LoroDoc) -> Option<String> {
    let map = doc.get_map(DOCUMENT_METADATA_MAP_KEY);
    match map.get(DOCUMENT_ICON_KEY) {
        Some(ValueOrContainer::Value(LoroValue::String(s))) => normalize_icon_id(Some(s.as_str())),
        _ => None,
    }
}

/// Writes or clears `metadata.icon` in `doc` without calling `doc.commit()`,
/// returning `true` when the CRDT map changed.
pub(crate) fn write_stored_document_icon_no_commit(
    doc: &LoroDoc,
    icon: Option<&str>,
) -> Result<bool, EngineCrdtError> {
    let map = doc.get_map(DOCUMENT_METADATA_MAP_KEY);
    let current = map.get(DOCUMENT_ICON_KEY);
    let next = normalize_icon_id(icon);
    match next {
        None => {
            if current.is_none() {
                return Ok(false);
            }
            map.delete(DOCUMENT_ICON_KEY)?;
            Ok(true)
        }
        Some(slug) => {
            if matches!(
                current,
                Some(ValueOrContainer::Value(LoroValue::String(ref existing)))
                    if existing.as_str() == slug.as_str()
            ) {
                return Ok(false);
            }
            map.insert(DOCUMENT_ICON_KEY, slug.as_str())?;
            Ok(true)
        }
    }
}

/// Writes or clears `metadata.icon` in `doc`, returning `true` when the CRDT map changed.
///
/// # Errors
/// Returns [`EngineCrdtError::Loro`] if modifying the metadata map fails.
pub fn write_stored_document_icon(
    doc: &LoroDoc,
    icon: Option<&str>,
) -> Result<bool, EngineCrdtError> {
    let changed = write_stored_document_icon_no_commit(doc, icon)?;
    if changed {
        doc.commit();
    }
    Ok(changed)
}

/// Options for opening or creating an interactive CRDT document session.
#[derive(Debug, Clone)]
pub struct OpenDocumentSessionOptions {
    /// Stable device-local document identifier.
    pub local_id: String,
    /// Local domain namespace (defaults to `"documents"`).
    pub app_kind: String,
    /// Deterministic Loro peer ID for local authoring.
    pub peer_id: PeerID,
    /// Salt behind `peer_id`, kept in the row on brand-new creation.
    pub peer_salt: Option<String>,
    /// Optional enrolled device signing credentials used to embed ML-DSA-87
    /// `PeerClaim` entries in encrypted Loro metadata on the peer's first commit.
    pub peer_claim_signer: Option<crate::sync::peer_claim::PeerClaimSigner>,
    /// Document kind used when creating a new document (defaults to `"note"`).
    pub document_kind: String,
    /// Optional server document ID when already known.
    pub document_id: Option<String>,
    /// Optional primary container ID.
    pub container_id: Option<String>,
    /// Optional fallback owning organization ID.
    pub organization_id: Option<String>,
    /// Effective access level for newly created documents (defaults to `"admin"`).
    pub effective_access_level: String,
    /// When `true`, creates the document in storage if it does not yet exist.
    pub create_if_missing: bool,
    /// When `true` on creation, holds outgoing sync by storing the birth update
    /// as settled local tail history with `pending_base_version = empty_version_vector()`
    /// so the initial attachment rides together with the birth update.
    pub defer_initial_update: bool,
    /// Initial plain text written only on brand-new creation.
    pub initial_text: Option<String>,
    /// Initial structured fields written only on brand-new creation.
    pub initial_fields: StringMap<String>,
    /// Initial rows written only on brand-new creation.
    pub initial_rows: Vec<(String, StringMap<String>, DocumentRowAttribution)>,
    /// Initial custom icon written only on brand-new creation.
    pub initial_icon: Option<String>,
    /// Optional seed tag written only on brand-new creation.
    pub initial_seed_tag: Option<String>,
    /// ISO-8601 timestamp for creation/projection metadata.
    pub now_iso: String,
}

impl OpenDocumentSessionOptions {
    /// Builds default options for opening (and creating if missing) a document
    /// under `"documents"` with `"admin"` local access.
    #[must_use]
    pub fn new(local_id: impl Into<String>, peer_id: PeerID, now_iso: impl Into<String>) -> Self {
        Self {
            local_id: local_id.into(),
            app_kind: DOCUMENTS_APP_KIND.to_owned(),
            peer_id,
            peer_salt: None,
            peer_claim_signer: None,
            document_kind: DEFAULT_DOCUMENT_KIND.to_owned(),
            document_id: None,
            container_id: None,
            organization_id: None,
            effective_access_level: "admin".to_owned(),
            create_if_missing: true,
            defer_initial_update: false,
            initial_text: None,
            initial_fields: StringMap::new(),
            initial_rows: Vec::new(),
            initial_icon: None,
            initial_seed_tag: None,
            now_iso: now_iso.into(),
        }
    }
}

/// Durability strategy applied when executing an edit on an open session.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum DocumentSessionCommitMode {
    /// Apply to the live `LoroDoc`, export the dirty delta, persist
    /// `documents` + queued `document_history_updates` + all SQLite projections
    /// atomically inside one `SAVEPOINT`.
    #[default]
    Immediate,
    /// Apply to the live `LoroDoc` and persist durable history tail + projections
    /// WITHOUT enqueuing a `QueuedLocal` `update_id` (keeps `pending_base_version`
    /// unchanged so a later edit enqueues the combined delta).
    DeferRemoteSync,
    /// Apply strictly to the live in-memory `LoroDoc` and return the projected
    /// snapshot without touching SQLite; coalesced changes flush on the next
    /// `Immediate` edit or explicit `flush_session_at`.
    StageOnly,
}

/// Coordinate system used by incremental text splice edits.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum TextSpliceEncoding {
    /// Unicode scalar value (code point) offsets, matching Rust `LoroText::splice`.
    #[default]
    Unicode,
    /// UTF-16 code unit offsets, matching JavaScript/DOM selection offsets.
    Utf16,
}

/// Fine-grained CRDT edit operation applicable to any of the 26 document kinds.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DocumentSessionEdit {
    /// Diff-based replacement of `doc.get_text("text")`.
    SetText {
        /// New complete plain text content.
        text: String,
    },
    /// Incremental splice directly on `doc.get_text("text")` without full-text diffing.
    SpliceText {
        /// Start position in `encoding` units.
        pos: usize,
        /// Number of units to delete starting at `pos`.
        delete_len: usize,
        /// Replacement text to insert at `pos`.
        insert: String,
        /// Coordinate unit (`Unicode` or `Utf16`).
        encoding: TextSpliceEncoding,
    },
    /// Single structured field update (`Some`) or deletion (`None`).
    SetField {
        /// Field key inside `doc.get_map("fields")`.
        key: String,
        /// New string value, or `None` to delete the field.
        value: Option<String>,
    },
    /// Multi-field patch applied to `doc.get_map("fields")`.
    PatchFields {
        /// Map of field keys to `Some(value)` or `None` (delete).
        patch: tearleads_core::canonical::StringMap<Option<String>>,
    },
    /// Updates or clears the document's custom icon (`metadata.icon`).
    SetIcon {
        /// Namespaced `<pack>:<name>` icon slug, or `None` to clear.
        icon: Option<String>,
    },
    /// Inserts a new row or updates an existing row in `doc.get_list("rows")`.
    UpsertRow {
        /// Stable row identifier (`@id`).
        row_id: String,
        /// Non-metadata row cell values.
        fields: StringMap<String>,
        /// When `true`, deletes user cells omitted from `fields` (matching `replaceDocumentRowFields`).
        replace_all_fields: bool,
        /// Writer attribution metadata (`user_id`, `at`).
        attribution: DocumentRowAttribution,
    },
    /// Removes the row matching `row_id` from `doc.get_list("rows")`.
    DeleteRow {
        /// Row identifier (`@id`) to delete.
        row_id: String,
    },
    /// Adds one or more attachments to `content["attachment:<slotId>"]`.
    AddAttachments {
        /// Attachments to insert.
        attachments: Vec<DocumentAttachment>,
        /// When `true` and the session holds `defer_initial_update`, lifts the
        /// hold so the birth + attachment ride together in one queued update.
        settle_deferred_initial_update: bool,
    },
    /// Replaces an existing attachment slot's metadata while preserving its `order`.
    ReplaceAttachment {
        /// Replacement attachment entry.
        attachment: DocumentAttachment,
        /// When `true` and the session holds `defer_initial_update`, lifts the hold.
        settle_deferred_initial_update: bool,
    },
    /// Removes attachment slots from `content`.
    RemoveAttachments {
        /// Slot identifiers to remove.
        slot_ids: Vec<String>,
    },
    /// Applies a sequence of edits atomically inside one CRDT commit and savepoint.
    Batch(Vec<DocumentSessionEdit>),
}

/// Explicit write-authorization state for a live [`super::session::DocumentSession`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DocumentSessionWriteAccess {
    /// Writes are allowed (`write` or `admin` effective access and not relinked/purged).
    Writable,
    /// Document's effective access level is `read`.
    ReadOnly,
    /// Another local record took over this server document ID; edits are blocked.
    RelinkedElsewhere,
    /// Document was remotely purged on the server; edits are blocked.
    RemotelyPurged,
}

impl DocumentSessionWriteAccess {
    /// Returns `true` when mutations are permitted.
    #[must_use]
    pub const fn can_write(self) -> bool {
        matches!(self, Self::Writable)
    }

    /// Returns `true` when blocked specifically due to relinking elsewhere.
    #[must_use]
    pub const fn is_relinked_elsewhere(self) -> bool {
        matches!(self, Self::RelinkedElsewhere)
    }
}

/// What became of an edit that may name the version it was made for.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SessionEditOutcome {
    /// The document holds the edit.
    Applied(DocumentSessionSnapshot),
    /// The document has changes that the caller had not seen. Nothing was edited.
    Overtaken(DocumentSessionSnapshot),
}

impl SessionEditOutcome {
    /// The document as it is now.
    #[must_use]
    pub fn into_snapshot(self) -> DocumentSessionSnapshot {
        match self {
            Self::Applied(snapshot) | Self::Overtaken(snapshot) => snapshot,
        }
    }
}

/// Live projected snapshot of an open interactive CRDT document session.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocumentSessionSnapshot {
    /// Stable local document identifier.
    pub local_id: String,
    /// Server document identifier once synced.
    pub document_id: Option<String>,
    /// Primary container identifier (`None` when orphaned).
    pub container_id: Option<String>,
    /// Stored document kind (one of the 26 registered kinds or custom).
    pub document_kind: String,
    /// Projected display title.
    pub title: String,
    /// Normalized custom icon slug from `metadata.icon`.
    pub icon: Option<String>,
    /// Optional `content.seedTag` value.
    pub seed_tag: Option<String>,
    /// Plain body text from `LoroText("text")`.
    pub text: String,
    /// Normalized structured fields produced by the kind's projector.
    pub structured_fields: StringMap<String>,
    /// Ordered rows from `LoroList("rows")`.
    pub rows: Vec<DocumentRow>,
    /// Ordered attachments from `LoroMap("content")`.
    pub attachments: Vec<DocumentAttachment>,
    /// Field and row validation issues emitted by the projector.
    pub field_validation_issues: Vec<DocumentFieldValidationIssue>,
    /// Effective access level (`read`, `write`, `admin`).
    pub effective_access_level: String,
    /// Explicit write-authorization state (`Writable`, `ReadOnly`, `RelinkedElsewhere`, `RemotelyPurged`).
    pub write_access: DocumentSessionWriteAccess,
    /// Whether creation's initial update is currently held pending first attach.
    pub defer_initial_update: bool,
    /// Whether unsent local edits or queued updates exist for this session.
    pub has_pending_local_writes: bool,
    /// Whether in-memory Loro ops have not yet been flushed to SQLite.
    pub unsaved_local_edits: bool,
    /// Base64 Loro oplog version vector of the live document.
    pub version_vector: String,
    /// Base64 outgoing-delta marker version vector.
    pub pending_base_version: String,
    /// Queued update ID minted by the latest durable commit, if any.
    pub queued_update_id: Option<String>,
    /// Whether the latest durable commit touched secondary projection slices.
    pub slice_changes: ProjectionSliceChanges,
}

impl DocumentSessionSnapshot {
    /// Returns `true` when the session currently authorizes writes.
    #[must_use]
    pub const fn can_write(&self) -> bool {
        self.write_access.can_write()
    }

    /// Returns `true` when another local record took over this document ID.
    #[must_use]
    pub const fn relinked_elsewhere(&self) -> bool {
        self.write_access.is_relinked_elsewhere()
    }
}
