//! Loro document projector wrappers over the single-source Loro-free
//! [`tearleads_client::projectors`] module.

use loro::LoroDoc;
pub use tearleads_client::projectors::*;

use crate::crdt::document_shape::{
    DocumentRow, list_document_rows, read_document_kind, read_document_text,
    read_raw_structured_fields, to_projector_rows,
};

/// Reads and projects a [`LoroDoc`] using pre-read rows without mutating it.
#[must_use]
pub fn project_loro_document_with_rows(
    doc: &LoroDoc,
    rows: &[DocumentRow],
) -> ProjectedDocumentState {
    let projector_rows = to_projector_rows(rows);
    project_loro_document_with_projector_rows(doc, &projector_rows)
}

/// Reads and projects a [`LoroDoc`] using pre-converted [`ProjectorRow`]s
/// without mutating it.
#[must_use]
pub fn project_loro_document_with_projector_rows(
    doc: &LoroDoc,
    rows: &[ProjectorRow],
) -> ProjectedDocumentState {
    let kind = read_document_kind(doc);
    let text = read_document_text(doc);
    let raw_fields = read_raw_structured_fields(doc);
    project_document_state(&kind, &text, &raw_fields, rows)
}

/// Reads and projects a [`LoroDoc`] without mutating it.
#[must_use]
pub fn project_loro_document(doc: &LoroDoc) -> ProjectedDocumentState {
    let rows = list_document_rows(doc);
    project_loro_document_with_rows(doc, &rows)
}

#[cfg(test)]
mod projector_parity_tests;
