//! Non-mutating upfront edit validation (including multi-edit `Batch` text
//! bounds simulation without forking `LoroDoc`) and removed-slot collection.

use loro::LoroDoc;
use tearleads_core::canonical::StringSet;

use crate::crdt::document_shape::{DOCUMENT_TEXT_KEY, DocumentAttachment};

use super::error::EditingError;
use super::session_types::{DocumentSessionEdit, TextSpliceEncoding};

pub(super) fn validate_attachment(att: &DocumentAttachment) -> Result<(), EditingError> {
    if att.slot_id.is_empty() || att.name.is_empty() || att.content_sha256.is_empty() {
        return Err(EditingError::InvalidInput(
            "attachment slot_id, name, and content_sha256 must be non-empty".to_owned(),
        ));
    }
    Ok(())
}

struct TextValidationSim {
    materialized: Option<String>,
    unicode_len: usize,
    utf16_len: usize,
    initialized: bool,
}

impl TextValidationSim {
    const fn new() -> Self {
        Self {
            materialized: None,
            unicode_len: 0,
            utf16_len: 0,
            initialized: false,
        }
    }

    fn ensure_lengths(&mut self, doc: &LoroDoc) {
        if !self.initialized {
            let text = doc.get_text(DOCUMENT_TEXT_KEY);
            self.unicode_len = text.len_unicode();
            self.utf16_len = text.len_utf16();
            self.initialized = true;
        }
    }

    fn set_text(&mut self, next: &str) {
        self.unicode_len = next.chars().count();
        self.utf16_len = next.encode_utf16().count();
        self.materialized = Some(next.to_owned());
        self.initialized = true;
    }

    fn apply_splice(
        &mut self,
        doc: &LoroDoc,
        pos: usize,
        delete_len: usize,
        insert: &str,
        encoding: TextSpliceEncoding,
    ) -> Result<(), EditingError> {
        self.ensure_lengths(doc);
        let current_len = match encoding {
            TextSpliceEncoding::Unicode => self.unicode_len,
            TextSpliceEncoding::Utf16 => self.utf16_len,
        };
        if pos > current_len || pos.saturating_add(delete_len) > current_len {
            return Err(EditingError::InvalidInput(format!(
                "text splice ({pos}..+{delete_len}) exceeds document length {current_len}"
            )));
        }
        let needs_utf16_boundary_check =
            encoding == TextSpliceEncoding::Utf16 && self.utf16_len != self.unicode_len;
        if delete_len == 0 && !needs_utf16_boundary_check {
            self.unicode_len = self.unicode_len.saturating_add(insert.chars().count());
            self.utf16_len = self.utf16_len.saturating_add(insert.encode_utf16().count());
            if let Some(ref mut s) = self.materialized {
                let byte_idx = try_byte_offset_for_unit(s, pos, encoding)?;
                s.insert_str(byte_idx, insert);
            }
            return Ok(());
        }
        let s = self
            .materialized
            .get_or_insert_with(|| doc.get_text(DOCUMENT_TEXT_KEY).to_string());
        let start_byte = try_byte_offset_for_unit(s, pos, encoding)?;
        let end_byte = try_byte_offset_for_unit(s, pos.saturating_add(delete_len), encoding)?;
        s.replace_range(start_byte..end_byte, insert);
        self.unicode_len = s.chars().count();
        self.utf16_len = s.encode_utf16().count();
        Ok(())
    }
}

fn try_byte_offset_for_unit(
    s: &str,
    unit_pos: usize,
    encoding: TextSpliceEncoding,
) -> Result<usize, EditingError> {
    let mut units = 0_usize;
    for (byte_idx, ch) in s.char_indices() {
        if units == unit_pos {
            return Ok(byte_idx);
        }
        let step = match encoding {
            TextSpliceEncoding::Unicode => 1,
            TextSpliceEncoding::Utf16 => ch.len_utf16(),
        };
        if units.saturating_add(step) > unit_pos {
            return Err(EditingError::InvalidInput(format!(
                "UTF-16 splice offset {unit_pos} splits a surrogate pair"
            )));
        }
        units = units.saturating_add(step);
    }
    if units == unit_pos {
        Ok(s.len())
    } else {
        Err(EditingError::InvalidInput(format!(
            "text splice offset {unit_pos} exceeds length {units}"
        )))
    }
}

fn validate_plan_inner(
    doc: &LoroDoc,
    edit: &DocumentSessionEdit,
    sim: &mut TextValidationSim,
) -> Result<(), EditingError> {
    match edit {
        DocumentSessionEdit::SetText { text } => {
            sim.set_text(text);
            Ok(())
        }
        DocumentSessionEdit::SpliceText {
            pos,
            delete_len,
            insert,
            encoding,
        } => sim.apply_splice(doc, *pos, *delete_len, insert, *encoding),
        DocumentSessionEdit::UpsertRow { row_id, .. } => {
            if row_id.is_empty() {
                return Err(EditingError::InvalidInput(
                    "row_id must not be empty".to_owned(),
                ));
            }
            Ok(())
        }
        DocumentSessionEdit::AddAttachments { attachments, .. } => {
            for att in attachments {
                validate_attachment(att)?;
            }
            Ok(())
        }
        DocumentSessionEdit::ReplaceAttachment { attachment, .. } => {
            validate_attachment(attachment)
        }
        DocumentSessionEdit::Batch(edits) => {
            for item in edits {
                validate_plan_inner(doc, item, sim)?;
            }
            Ok(())
        }
        DocumentSessionEdit::SetField { .. }
        | DocumentSessionEdit::PatchFields { .. }
        | DocumentSessionEdit::SetIcon { .. }
        | DocumentSessionEdit::DeleteRow { .. }
        | DocumentSessionEdit::RemoveAttachments { .. } => Ok(()),
    }
}

/// Validates `edit` (including nested `Batch` plans) against `doc` without
/// forking the CRDT document or creating any Loro operations.
pub(super) fn validate_edit_plan(
    doc: &LoroDoc,
    edit: &DocumentSessionEdit,
) -> Result<(), EditingError> {
    let mut sim = TextValidationSim::new();
    validate_plan_inner(doc, edit, &mut sim)
}

fn collect_net_removed_inner(edit: &DocumentSessionEdit, removed: &mut StringSet) {
    match edit {
        DocumentSessionEdit::RemoveAttachments { slot_ids } => {
            for slot_id in slot_ids {
                removed.insert(slot_id.clone());
            }
        }
        DocumentSessionEdit::AddAttachments { attachments, .. } => {
            for att in attachments {
                removed.remove(&att.slot_id);
            }
        }
        DocumentSessionEdit::ReplaceAttachment { attachment, .. } => {
            removed.remove(&attachment.slot_id);
        }
        DocumentSessionEdit::Batch(edits) => {
            for item in edits {
                collect_net_removed_inner(item, removed);
            }
        }
        _ => {}
    }
}

/// Collects attachment slot IDs that remain removed at the end of `edit`
/// (recursing in order through `Batch` so a later re-add of the same slot in
/// the same batch preserves its new projection).
pub(crate) fn collect_removed_attachment_slots(edit: &DocumentSessionEdit, out: &mut Vec<String>) {
    let mut removed = StringSet::new();
    collect_net_removed_inner(edit, &mut removed);
    out.extend(removed);
}
