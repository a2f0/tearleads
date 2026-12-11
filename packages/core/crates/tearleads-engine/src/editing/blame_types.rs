//! Data types for field-level, row-level, and per-character text-span writer
//! attribution and blame across all 26 Tearleads document kinds.

/// Soft UTF-16 character cap matching TS `MAX_BLAME_CHARACTER_COUNT`.
pub const MAX_BLAME_CHARACTER_COUNT: usize = 50_000;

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
    /// Verified creator resolved from `@createdAt`'s peer, if unambiguous.
    pub created_by: Option<PeerWriterAttribution>,
    /// Verified last updater resolved from `@updatedAt`'s peer, if unambiguous.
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
    /// Prose text blame (`None` when prose exceeds `max_characters`).
    pub text_blame: Option<DocumentTextBlameSummary>,
    /// Structured `fields` map blame, sorted canonically by `field_key`.
    pub field_blame: Vec<DocumentFieldBlame>,
    /// Repeated `rows` list blame, in list order.
    pub row_blame: Vec<DocumentRowBlame>,
}
