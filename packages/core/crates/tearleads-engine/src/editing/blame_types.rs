//! Data types for oplog-native field-level, row-level, deletion-tombstone, and
//! span-based text writer attribution and blame across all 26 Tearleads document kinds.

use tearleads_core::canonical::StringMap;

/// One server-verified peer counter interval credited to a signing identity.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocumentAttributionInterval {
    /// Decimal Loro peer ID string.
    pub peer_id: String,
    /// Inclusive starting counter.
    pub start_counter: i32,
    /// Exclusive ending counter.
    pub end_counter: i32,
    /// Signing writer user ID.
    pub writer_user_id: String,
    /// Signing public-key SHA-256 fingerprint.
    pub writer_key_fingerprint: String,
    /// Attribution authority kind (e.g. `"direct"`).
    pub authority_kind: String,
}

/// Op-level writer attribution resolved from a counter interval.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OpIdAttribution {
    /// Signing writer user ID.
    pub writer_user_id: String,
    /// Signing key fingerprint.
    pub writer_key_fingerprint: String,
    /// Authority kind (e.g. `"direct"`).
    pub authority_kind: String,
}

/// Peer-level writer identity (without counter disambiguation).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PeerWriterAttribution {
    /// Signing writer user ID.
    pub writer_user_id: String,
    /// Signing key fingerprint.
    pub writer_key_fingerprint: String,
}

/// Per-writer op-count rollup (`DocumentContributor`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocumentContributor {
    /// Signing writer user ID.
    pub writer_user_id: String,
    /// Signing key fingerprint.
    pub writer_key_fingerprint: String,
    /// Total Loro op counters attributed to this writer.
    pub op_count: u64,
}

/// Single Unicode code point's inserting op ID (`TextCharOpId`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CharacterOpId {
    /// Decimal Loro peer ID string.
    pub peer_id: String,
    /// Inserting op counter.
    pub counter: i32,
}

/// Extracted code points + inserting op IDs for a `LoroText` container.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TextCharBlameSource {
    /// Unicode scalar values of the prose in document order.
    pub code_points: Vec<char>,
    /// Inserting `(peer_id, counter)` for each entry of `code_points`.
    pub op_ids: Vec<CharacterOpId>,
}

/// Live character count rollup for one signing identity.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocumentCharacterBlame {
    /// Signing writer user ID.
    pub writer_user_id: String,
    /// Signing key fingerprint.
    pub writer_key_fingerprint: String,
    /// Live Unicode code points currently attributed to this identity.
    pub character_count: usize,
}

/// Whole-document character blame totals (`DocumentCharacterBlameSummary`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocumentCharacterBlameSummary {
    /// Writers ordered by `character_count` desc, then canonical identity asc.
    pub writers: Vec<DocumentCharacterBlame>,
    /// Total live Unicode code points in the prose.
    pub total_character_count: usize,
    /// Code points not covered by any attribution interval.
    pub unattributed_character_count: usize,
}

/// Contiguous run of prose attributed to a single writer/authority (or unattributed).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocumentBlameRange {
    /// Inclusive Unicode code-point start index.
    pub start_index: usize,
    /// Exclusive Unicode code-point end index.
    pub end_index: usize,
    /// UTF-8 substring covered by `[start_index..end_index)`.
    pub text: String,
    /// Attributed writer user ID, or `None` when unattributed.
    pub writer_user_id: Option<String>,
    /// Attributed writer key fingerprint, or `None` when unattributed.
    pub writer_key_fingerprint: Option<String>,
    /// Attribution authority kind, or `None` when unattributed.
    pub authority_kind: Option<String>,
}

/// Combined prose character counts and coalesced blame runs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocumentTextBlameSummary {
    /// Per-writer live character totals.
    pub character_blame: DocumentCharacterBlameSummary,
    /// Coalesced per-writer prose spans.
    pub blame_ranges: Vec<DocumentBlameRange>,
}

/// Raw last-editor peer for one key in `doc.get_map("fields")`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FieldEditor {
    /// Structured field key (e.g., `"firstName"`).
    pub key: String,
    /// Decimal Loro peer ID that last wrote this key, if recorded.
    pub peer_id: Option<String>,
}

/// Resolved writer attribution for one structured field (`DocumentFieldBlame`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocumentFieldBlame {
    /// Structured field key.
    pub field_key: String,
    /// Resolved writer user ID, or `None` when unresolved or ambiguous.
    pub writer_user_id: Option<String>,
    /// Resolved writer key fingerprint, or `None` when unresolved or ambiguous.
    pub writer_key_fingerprint: Option<String>,
}

/// Resolved writer attribution for one row and its individual cells.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocumentRowBlame {
    /// Stable row identifier (`@id`).
    pub row_id: String,
    /// Verified creator resolved from `@createdAt`'s op ID, if covered.
    pub created_by: Option<PeerWriterAttribution>,
    /// Verified last updater resolved from `@updatedAt`'s op ID, if covered.
    pub updated_by: Option<PeerWriterAttribution>,
    /// Per-cell last-writer attribution keyed identically to the row's fields.
    pub field_blame: Vec<DocumentFieldBlame>,
}

/// Complete blame report across text, structured fields, and repeated rows
/// for any of the 26 Tearleads document kinds.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocumentBlameReport {
    /// Document kind.
    pub document_kind: String,
    /// Overall contributor op-count rollup.
    pub contributors: Vec<DocumentContributor>,
    /// Prose text blame (`None` only when an explicit caller bound is exceeded).
    pub text_blame: Option<DocumentTextBlameSummary>,
    /// Structured `fields` map blame, sorted canonically by `field_key`.
    pub field_blame: Vec<DocumentFieldBlame>,
    /// Repeated `rows` list blame, in list order.
    pub row_blame: Vec<DocumentRowBlame>,
}

/// One chronological revision of a structured field in `fields`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FieldHistoryEntry {
    /// Decimal Loro peer ID that authored this write.
    pub op_peer_id: String,
    /// Exact Loro op counter within `op_peer_id`.
    pub op_counter: i32,
    /// Loro Lamport timestamp of the op.
    pub lamport: u32,
    /// Self-reported commit timestamp (Unix seconds).
    pub committed_at: i64,
    /// `true` when this revision deleted the field key.
    pub deleted: bool,
    /// Field value written (formatted as string), or `None` on delete/null.
    pub value: Option<String>,
    /// Verified counter-exact writer attribution, if covered.
    pub writer: Option<OpIdAttribution>,
}

/// One cell write or deletion inside a row revision.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RowCellChange {
    /// User field key on the row map.
    pub field_key: String,
    /// `true` when this change deleted the cell key.
    pub deleted: bool,
    /// New cell value, or `None` on delete/null.
    pub value: Option<String>,
}

/// One chronological revision of a row in `rows` (creation, cell update, or deletion).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RowHistoryEntry {
    /// Decimal Loro peer ID that authored this revision.
    pub op_peer_id: String,
    /// Starting Loro op counter of this revision.
    pub op_counter: i32,
    /// Loro Lamport timestamp of this revision.
    pub lamport: u32,
    /// Self-reported commit timestamp (Unix seconds).
    pub committed_at: i64,
    /// Revision kind: `"created"`, `"updated"`, or `"deleted"`.
    pub action: String,
    /// Cell writes/deletes performed in this revision, sorted canonically by `field_key`.
    pub cell_changes: Vec<RowCellChange>,
    /// Verified counter-exact writer attribution, if covered.
    pub writer: Option<OpIdAttribution>,
}

/// A deleted text tombstone recovered from the document oplog with both
/// original-author and deleter attribution.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeletedTextRegion {
    /// Exact deleted UTF-8 text substring.
    pub text: String,
    /// Decimal Loro peer ID that originally inserted `text`.
    pub author_peer_id: String,
    /// Inclusive starting counter of the deleted text run.
    pub author_start_counter: i32,
    /// Exclusive ending counter of the deleted text run.
    pub author_end_counter: i32,
    /// Verified original author attribution, if covered.
    pub author: Option<OpIdAttribution>,
    /// Decimal Loro peer ID that issued the delete op.
    pub deleter_peer_id: String,
    /// Exact op counter of the delete op.
    pub deleter_counter: i32,
    /// Self-reported delete commit timestamp (Unix seconds).
    pub deleter_committed_at: i64,
    /// Verified deleter attribution, if covered.
    pub deleter: Option<OpIdAttribution>,
}

/// A deleted row tombstone recovered from the document oplog with last cell
/// values, creator attribution, and deleter attribution.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeletedRowTombstone {
    /// Stable row identifier (`@id`).
    pub row_id: String,
    /// Last non-`@` string cell values recorded before/on deletion.
    pub fields: StringMap<String>,
    /// Verified creator attribution from `@createdAt` (or row insert op), if covered.
    pub created_by: Option<OpIdAttribution>,
    /// Verified deleter attribution from the `ListOp::Delete` op, if covered.
    pub deleted_by: Option<OpIdAttribution>,
    /// Decimal Loro peer ID that issued the row delete op.
    pub delete_peer_id: String,
    /// Exact op counter of the row delete op.
    pub delete_counter: i32,
    /// Self-reported delete commit timestamp (Unix seconds).
    pub deleted_at: i64,
}
