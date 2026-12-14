//! Pure comparison between adjacent document history snapshots
//! (`documentHistoryChange.ts`).

use std::collections::{BTreeMap, BTreeSet};

use crate::crdt::document_shape::{DocumentAttachment, DocumentRow};
use crate::projectors::DocumentFieldValidationIssue;

/// Projected document content at a single history stop (`DocumentHistoryView`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocumentHistoryView {
    /// Stored document kind.
    pub document_kind: String,
    /// Projected display title.
    pub title: String,
    /// Normalized custom icon slug, if any.
    pub icon: Option<String>,
    /// Optional `content.seedTag` string.
    pub seed_tag: Option<String>,
    /// Plain body text from `LoroText("text")`.
    pub text: String,
    /// Normalized structured fields from the projector.
    pub structured_fields: BTreeMap<String, String>,
    /// Ordered rows from `LoroList("rows")`.
    pub rows: Vec<DocumentRow>,
    /// Ordered attachments from `LoroMap("content")`.
    pub attachments: Vec<DocumentAttachment>,
    /// Validation issues emitted by the projector at this stop.
    pub field_validation_issues: Vec<DocumentFieldValidationIssue>,
}

/// The minimal single region of text that differs between two versions, in
/// UTF-16 code units of the newer text (preserving surrogate pairs).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DocumentHistoryTextChange {
    /// Start index in UTF-16 code units in both the older and newer text.
    pub start: usize,
    /// Length of the differing span in UTF-16 units in the newer text.
    pub inserted_length: usize,
    /// Length of the replaced span in UTF-16 units in the older text.
    pub removed_length: usize,
}

/// Cell keys modified within one existing row across adjacent stops.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocumentHistoryRowChange {
    /// Stable row identifier (`@id`).
    pub id: String,
    /// Sorted cell keys set, changed, or cleared.
    pub fields: Vec<String>,
}

/// Summary of row additions, modifications, and removals between stops.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct DocumentHistoryRowsChange {
    /// Row IDs present in `after` that were absent in `before`.
    pub added: Vec<String>,
    /// Existing rows whose cell values changed.
    pub changed: Vec<DocumentHistoryRowChange>,
    /// Row IDs present in `before` that were removed in `after`.
    pub removed: Vec<String>,
}

/// Summary of attachment slot additions, replacements, and removals between stops.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct DocumentHistoryAttachmentsChange {
    /// Slot IDs added in `after`.
    pub added: Vec<String>,
    /// Slot IDs removed in `after`.
    pub removed: Vec<String>,
    /// Slot IDs present in both whose digest, name, length, or MIME changed.
    pub replaced: Vec<String>,
}

/// What one history stop changed compared with the stop immediately before it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocumentHistoryChange {
    /// Attachment slot delta.
    pub attachments: DocumentHistoryAttachmentsChange,
    /// Sorted structured field keys set, changed, or cleared.
    pub fields: Vec<String>,
    /// Whether `document_kind` changed.
    pub kind_changed: bool,
    /// Row list delta.
    pub rows: DocumentHistoryRowsChange,
    /// Differing text span, or `None` when body text is identical.
    pub text: Option<DocumentHistoryTextChange>,
}

impl DocumentHistoryChange {
    /// Returns `true` when nothing user-visible changed between the two stops.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        !self.kind_changed
            && self.text.is_none()
            && self.fields.is_empty()
            && self.rows.added.is_empty()
            && self.rows.changed.is_empty()
            && self.rows.removed.is_empty()
            && self.attachments.added.is_empty()
            && self.attachments.removed.is_empty()
            && self.attachments.replaced.is_empty()
    }
}

const fn is_high_surrogate(code_unit: u16) -> bool {
    code_unit >= 0xD800 && code_unit <= 0xDBFF
}

const fn is_low_surrogate(code_unit: u16) -> bool {
    code_unit >= 0xDC00 && code_unit <= 0xDFFF
}

fn compare_text_change(before: &str, after: &str) -> Option<DocumentHistoryTextChange> {
    if before == after {
        return None;
    }
    let before_u16: Vec<u16> = before.encode_utf16().collect();
    let after_u16: Vec<u16> = after.encode_utf16().collect();
    let shorter = before_u16.len().min(after_u16.len());

    let mut start = 0_usize;
    while start < shorter && before_u16.get(start) == after_u16.get(start) {
        start += 1;
    }
    if start > 0
        && before_u16
            .get(start - 1)
            .is_some_and(|&u| is_high_surrogate(u))
    {
        start -= 1;
    }

    let mut shared = 0_usize;
    while shared < shorter.saturating_sub(start) {
        let b_idx = before_u16.len().saturating_sub(1 + shared);
        let a_idx = after_u16.len().saturating_sub(1 + shared);
        if before_u16.get(b_idx) != after_u16.get(a_idx) {
            break;
        }
        shared += 1;
    }
    if shared > 0
        && before_u16
            .get(before_u16.len().saturating_sub(shared))
            .is_some_and(|&u| is_low_surrogate(u))
    {
        shared -= 1;
    }

    Some(DocumentHistoryTextChange {
        start,
        inserted_length: after_u16.len().saturating_sub(shared + start),
        removed_length: before_u16.len().saturating_sub(shared + start),
    })
}

fn changed_keys(
    before: &BTreeMap<String, String>,
    after: &BTreeMap<String, String>,
) -> Vec<String> {
    let mut keys = BTreeSet::new();
    for key in before.keys().chain(after.keys()) {
        if before.get(key) != after.get(key) {
            keys.insert(key.clone());
        }
    }
    keys.into_iter().collect()
}

fn compare_rows(before: &[DocumentRow], after: &[DocumentRow]) -> DocumentHistoryRowsChange {
    let mut before_by_id: tearleads_core::canonical::StringMap<&DocumentRow> =
        tearleads_core::canonical::StringMap::new();
    for row in before {
        before_by_id.insert(row.id.clone(), row);
    }
    let after_ids: BTreeSet<String> =
        tearleads_core::canonical::collect_btree_set(after.iter().map(|r| r.id.clone()));
    let mut added = Vec::new();
    let mut changed = Vec::new();
    for row in after {
        match before_by_id.get(row.id.as_str()) {
            None => added.push(row.id.clone()),
            Some(prev) => {
                let fields = changed_keys(&prev.fields, &row.fields);
                if !fields.is_empty() {
                    changed.push(DocumentHistoryRowChange {
                        id: row.id.clone(),
                        fields,
                    });
                }
            }
        }
    }
    let removed = before
        .iter()
        .filter(|r| !after_ids.contains(r.id.as_str()))
        .map(|r| r.id.clone())
        .collect();
    DocumentHistoryRowsChange {
        added,
        changed,
        removed,
    }
}

fn same_attachment(left: &DocumentAttachment, right: &DocumentAttachment) -> bool {
    left.content_sha256 == right.content_sha256
        && left.name == right.name
        && left.byte_length == right.byte_length
        && left.mime_type == right.mime_type
}

fn compare_attachments(
    before: &[DocumentAttachment],
    after: &[DocumentAttachment],
) -> DocumentHistoryAttachmentsChange {
    let mut before_by_slot: tearleads_core::canonical::StringMap<&DocumentAttachment> =
        tearleads_core::canonical::StringMap::new();
    for att in before {
        before_by_slot.insert(att.slot_id.clone(), att);
    }
    let after_slots: BTreeSet<String> =
        tearleads_core::canonical::collect_btree_set(after.iter().map(|a| a.slot_id.clone()));
    let mut added = Vec::new();
    let mut replaced = Vec::new();
    for att in after {
        match before_by_slot.get(att.slot_id.as_str()) {
            None => added.push(att.slot_id.clone()),
            Some(prev) if !same_attachment(prev, att) => replaced.push(att.slot_id.clone()),
            Some(_) => {}
        }
    }
    let removed = before
        .iter()
        .filter(|a| !after_slots.contains(a.slot_id.as_str()))
        .map(|a| a.slot_id.clone())
        .collect();
    DocumentHistoryAttachmentsChange {
        added,
        removed,
        replaced,
    }
}

/// Pure comparison between two projected [`DocumentHistoryView`]s.
#[must_use]
pub fn compare_document_history_views(
    before: &DocumentHistoryView,
    after: &DocumentHistoryView,
) -> DocumentHistoryChange {
    DocumentHistoryChange {
        attachments: compare_attachments(&before.attachments, &after.attachments),
        fields: changed_keys(&before.structured_fields, &after.structured_fields),
        kind_changed: before.document_kind != after.document_kind,
        rows: compare_rows(&before.rows, &after.rows),
        text: compare_text_change(&before.text, &after.text),
    }
}
