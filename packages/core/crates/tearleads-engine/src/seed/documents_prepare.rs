//! Continuity folder/group projections, prepared attachment intents,
//! deterministic `continuitySeedTag`, and collaborative addition diffs.

use tearleads_core::canonical::{StringMap, StringSet};

use loro::LoroDoc;
use tearleads_client::projectors::RawFieldValue;

use crate::crdt::document_shape::{
    DocumentAttachment, list_document_attachments, list_document_rows, read_document_kind,
    read_document_text, read_raw_structured_fields, read_seed_tag,
};

use super::SeedError;
use super::calendar_resolve::{
    is_valid_relative_row_value, resolve_seed_calendar_additions, resolve_seed_calendar_document,
};
use super::deterministic::{derive_stable_document_id, seed_digest_bytes, seed_digest_str};
use super::documents::{
    AVATAR_PHOTO_FIELD, ContinuityFolder, ContinuityFolderCalendar, ContinuityFolderFile,
    ContinuityFolderNote, ContinuityGroup, ContinuityGroupMember, PendingFileAddition,
    PreparedAttachment, SeedDocument, seed_file_document, seed_file_rows,
    unslotted_seed_attachments,
};
use super::ordered_json::{OrderedFields, OrderedJson};
use super::spec::{
    SeedAssetSource, SeedFileAddition, SeedFolder, SeedManifestEntry, SeedSpec,
    verify_and_read_asset,
};

fn map_continuity_folders(
    folders: &[SeedFolder],
    prefix: &str,
    reference_date: &str,
) -> Result<Vec<ContinuityFolder>, SeedError> {
    let mut out = Vec::with_capacity(folders.len());
    for (folder_idx, folder) in folders.iter().enumerate() {
        let folder_prefix = format!("{prefix}folder/{folder_idx}");
        let mut notes = Vec::with_capacity(folder.notes.len());
        for (note_idx, note) in folder.notes.iter().enumerate() {
            notes.push(ContinuityFolderNote {
                document: SeedDocument {
                    id: note.id.clone(),
                    key: format!("{folder_prefix}/note/{note_idx}"),
                    kind: "note".to_owned(),
                    text: Some(note.text.clone()),
                    fields: None,
                    rows: None,
                    row_ids: Vec::new(),
                    attachments: unslotted_seed_attachments(&note.attachments),
                    favorite: note.favorite,
                    relative_dates: None,
                },
                additions: note.additions.clone(),
            });
        }
        let mut files = Vec::with_capacity(folder.files.len());
        for (file_idx, folder_file) in folder.files.iter().enumerate() {
            let document = seed_file_document(
                &folder_file.file,
                &format!("{folder_prefix}/file/{file_idx}"),
            )?;
            let mut additions = Vec::with_capacity(folder_file.additions.len());
            for add in &folder_file.additions {
                let normalized_rows = seed_file_rows(&folder_file.file.kind, add.rows.as_deref())?;
                additions.push(SeedFileAddition {
                    author: add.author.clone(),
                    fields: add.fields.clone(),
                    rows: normalized_rows,
                });
            }
            files.push(ContinuityFolderFile {
                document,
                additions,
            });
        }
        let mut calendars = Vec::with_capacity(folder.calendars.len());
        for (cal_idx, calendar) in folder.calendars.iter().enumerate() {
            let document = resolve_seed_calendar_document(
                calendar,
                &format!("{folder_prefix}/calendar/{cal_idx}"),
                reference_date,
            )?;
            let additions = resolve_seed_calendar_additions(calendar, reference_date)?;
            calendars.push(ContinuityFolderCalendar {
                document,
                additions,
            });
        }
        let children = map_continuity_folders(
            &folder.folders,
            &format!("{folder_prefix}/"),
            reference_date,
        )?;
        out.push(ContinuityFolder {
            name: folder.name.clone(),
            icon: folder.icon.clone(),
            favorite: folder.favorite,
            grants: folder.grants.clone(),
            notes,
            files,
            calendars,
            linked_documents: folder.linked_documents.clone(),
            primary_document: folder.primary_document.clone(),
            folders: children,
        });
    }
    Ok(out)
}

/// Projects `spec.folders` into positional [`ContinuityFolder`] trees with
/// calendars resolved relative to `reference_date` (`YYYY-MM-DD`).
///
/// # Errors
/// Returns [`SeedError::InvalidSpec`] on invalid calendar date, slots, or tracker rows.
pub fn continuity_folders(
    spec: &SeedSpec,
    reference_date: &str,
) -> Result<Vec<ContinuityFolder>, SeedError> {
    map_continuity_folders(&spec.folders, "", reference_date)
}

/// Resolves `spec.groups` with each member's contact first and last names
/// (`continuityGroups`).
///
/// # Errors
/// Returns [`SeedError::InvalidSpec`] if any group member lacks a named contact.
pub fn continuity_groups(spec: &SeedSpec) -> Result<Vec<ContinuityGroup>, SeedError> {
    let contacts = StringMap::from_pairs(spec.contacts.iter().map(|c| (c.id.clone(), &c.fields)));
    let mut out = Vec::with_capacity(spec.groups.len());
    for group in &spec.groups {
        let mut members = Vec::with_capacity(group.members.len());
        for contact_id in &group.members {
            let fields = contacts.get(contact_id.as_str());
            let first = fields.and_then(|f| f.get("firstName")).unwrap_or("");
            let last = fields.and_then(|f| f.get("lastName")).unwrap_or("");
            if first.is_empty() || last.is_empty() {
                return Err(SeedError::InvalidSpec(format!(
                    "Group member {contact_id} has no contact name."
                )));
            }
            members.push(ContinuityGroupMember {
                contact_id: contact_id.clone(),
                first_name: first.to_owned(),
                last_name: last.to_owned(),
            });
        }
        out.push(ContinuityGroup {
            name: group.name.clone(),
            members,
        });
    }
    Ok(out)
}

/// Reads, verifies, and derives deterministic slot IDs and SHA-256 intents for
/// all attachments on `document`, matching `prepareContinuityAttachments`.
///
/// # Errors
/// Returns [`SeedError::Asset`] on missing, invalid, empty, or manifest-mismatched files.
pub fn prepare_continuity_attachments<A: SeedAssetSource + ?Sized>(
    local_id: &str,
    document: &SeedDocument,
    manifest_entries: &[SeedManifestEntry],
    source: &mut A,
) -> Result<Vec<PreparedAttachment>, SeedError> {
    let mut prepared = Vec::with_capacity(document.attachments.len());
    for (index, att) in document.attachments.iter().enumerate() {
        let item_id = derive_stable_document_id(&format!("{local_id}/attachment/{index}"));
        let slot_id = match (att.multiple, att.slot.as_deref()) {
            (Some(true), Some(slot)) => format!("{slot}:{item_id}"),
            (_, Some(slot)) => slot.to_owned(),
            (_, None) => item_id,
        };
        let bytes = verify_and_read_asset(source, manifest_entries, &att.file)?;
        if bytes.is_empty() {
            return Err(SeedError::Asset(format!(
                "Empty seed attachment: {}",
                att.file
            )));
        }
        let content_sha256 = seed_digest_bytes(&bytes);
        let byte_length = bytes.len() as u64;
        prepared.push(PreparedAttachment {
            bytes,
            intent: DocumentAttachment {
                content_sha256,
                slot_id,
                name: att.file.clone(),
                byte_length,
                mime_type: Some(att.mime_type.clone()),
            },
        });
    }
    Ok(prepared)
}

/// Returns `document` with `avatarPhotoSlotId` set to the prepared slot of the
/// attachment marked `avatar: true`, matching `withContinuityAvatar`.
#[must_use]
pub fn with_continuity_avatar(
    document: &SeedDocument,
    attachments: &[PreparedAttachment],
) -> SeedDocument {
    let Some(index) = document.attachments.iter().position(|a| a.avatar) else {
        return document.clone();
    };
    let Some(prepared) = attachments.get(index) else {
        return document.clone();
    };
    let mut next = document.clone();
    let mut fields = next.fields.unwrap_or_default();
    fields.insert(
        AVATAR_PHOTO_FIELD.to_owned(),
        prepared.intent.slot_id.clone(),
    );
    next.fields = Some(fields);
    next
}

/// Computes the deterministic SHA-256 `continuitySeedTag` matching
/// `writeContinuityDocument.ts::continuitySeedTag` bit-for-bit.
#[must_use]
pub fn continuity_seed_tag(document: &SeedDocument, attachments: &[PreparedAttachment]) -> String {
    let doc_json = match &document.relative_dates {
        Some(rel) => rel.seed_tag_basis.clone(),
        None => seed_document_to_ordered_json(document),
    };
    let intents_json = OrderedJson::Array(
        attachments
            .iter()
            .map(|p| {
                // Exact key order matching `prepareAttachment`:
                // name, mimeType, slotId, byteLength, contentSha256.
                let mut entries = vec![(
                    "name".to_owned(),
                    OrderedJson::String(p.intent.name.clone()),
                )];
                if let Some(ref mime) = p.intent.mime_type {
                    entries.push(("mimeType".to_owned(), OrderedJson::String(mime.clone())));
                }
                entries.push((
                    "slotId".to_owned(),
                    OrderedJson::String(p.intent.slot_id.clone()),
                ));
                entries.push((
                    "byteLength".to_owned(),
                    OrderedJson::Uint(p.intent.byte_length),
                ));
                entries.push((
                    "contentSha256".to_owned(),
                    OrderedJson::String(p.intent.content_sha256.clone()),
                ));
                OrderedJson::Object(entries)
            })
            .collect(),
    );
    let tuple = OrderedJson::Array(vec![doc_json, intents_json]);
    seed_digest_str(&tuple.to_json_string())
}

fn seed_document_to_ordered_json(doc: &SeedDocument) -> OrderedJson {
    // Exact key order matching `seedDocuments.ts` (`seedFileDocument` & `continuityDocuments`):
    // key, kind, [text], [fields], [rows], attachments.
    let mut entries = vec![
        ("key".to_owned(), OrderedJson::String(doc.key.clone())),
        ("kind".to_owned(), OrderedJson::String(doc.kind.clone())),
    ];
    if let Some(ref text) = doc.text {
        entries.push(("text".to_owned(), OrderedJson::String(text.clone())));
    }
    if let Some(ref fields) = doc.fields {
        entries.push(("fields".to_owned(), fields.to_ordered_json()));
    }
    if let Some(ref rows) = doc.rows {
        entries.push((
            "rows".to_owned(),
            OrderedJson::Array(rows.iter().map(OrderedFields::to_ordered_json).collect()),
        ));
    }
    let att_arr = doc
        .attachments
        .iter()
        .map(|att| {
            let mut att_entries = vec![
                ("file".to_owned(), OrderedJson::String(att.file.clone())),
                (
                    "mimeType".to_owned(),
                    OrderedJson::String(att.mime_type.clone()),
                ),
            ];
            if let Some(ref slot) = att.slot {
                att_entries.push(("slot".to_owned(), OrderedJson::String(slot.clone())));
            }
            if att.avatar {
                att_entries.push(("avatar".to_owned(), OrderedJson::Bool(true)));
            }
            if let Some(mult) = att.multiple {
                att_entries.push(("multiple".to_owned(), OrderedJson::Bool(mult)));
            }
            OrderedJson::Object(att_entries)
        })
        .collect();
    entries.push(("attachments".to_owned(), OrderedJson::Array(att_arr)));
    OrderedJson::Object(entries)
}

/// Returns `text` with `addition` appended on its own line, or `None` when the
/// exact contiguous sequence of lines in `addition` is already present in `text`
/// (`appendNoteAddition` in `continuityFolders.ts`).
#[must_use]
pub fn append_note_addition(text: &str, addition: &str) -> Option<String> {
    let existing: Vec<&str> = text.split('\n').collect();
    let lines: Vec<&str> = addition.split('\n').collect();
    if contains_line_sequence(&existing, &lines) {
        return None;
    }
    if text.is_empty() || text.ends_with('\n') {
        Some(format!("{text}{addition}"))
    } else {
        Some(format!("{text}\n{addition}"))
    }
}

fn contains_line_sequence(existing: &[&str], needle: &[&str]) -> bool {
    if needle.is_empty() || needle.len() > existing.len() {
        return false;
    }
    existing
        .windows(needle.len())
        .any(|window| window == needle)
}

/// Computes the fields and rows `addition` still needs to apply to a file
/// holding `current_fields` and `current_rows`, respecting `later` additions
/// so overwritten fields are not reverted on reruns (`pendingFileAddition`).
#[must_use]
pub fn pending_file_addition(
    current_fields: &StringMap<String>,
    current_rows: &[StringMap<String>],
    addition: &SeedFileAddition,
    later: &[SeedFileAddition],
) -> Option<PendingFileAddition> {
    pending_file_addition_with_row_ids(
        current_fields,
        current_rows,
        &StringSet::new(),
        &[],
        addition,
        later,
        &[],
    )
}

/// Variant of [`pending_file_addition`] matching rows by deterministic
/// `expected_row_ids` against `existing_row_ids`.
#[must_use]
pub fn pending_file_addition_with_row_ids(
    current_fields: &StringMap<String>,
    current_rows: &[StringMap<String>],
    existing_row_ids: &StringSet,
    expected_row_ids: &[String],
    addition: &SeedFileAddition,
    later: &[SeedFileAddition],
    relative_row_keys: &[String],
) -> Option<PendingFileAddition> {
    let mut fields = OrderedFields::new();
    if let Some(ref add_fields) = addition.fields {
        for (key, value) in add_fields.iter() {
            let current_val = current_fields.get(key).map(String::as_str);
            let held = current_val == Some(value)
                || later.iter().any(|next| {
                    next.fields
                        .as_ref()
                        .and_then(|f| f.get(key))
                        .is_some_and(|later_val| current_val == Some(later_val))
                });
            if !held {
                fields.insert(key.to_owned(), value.to_owned());
            }
        }
    }
    let mut rows = Vec::new();
    let mut row_indices = Vec::new();
    if let Some(ref add_rows) = addition.rows {
        for (idx, row) in add_rows.iter().enumerate() {
            let id_exists = expected_row_ids
                .get(idx)
                .is_some_and(|id| existing_row_ids.contains(id.as_str()));
            // Relative-date rows deduplicate strictly by deterministic row ID.
            let already_stored = id_exists
                || (relative_row_keys.is_empty()
                    && current_rows.iter().any(|stored| {
                        row.iter()
                            .all(|(c, v)| stored.get(c).map(String::as_str) == Some(v))
                    }));
            if !already_stored {
                rows.push(row.clone());
                row_indices.push(idx);
            }
        }
    }
    if fields.is_empty() && rows.is_empty() {
        None
    } else {
        Some(PendingFileAddition {
            fields,
            rows,
            row_indices,
        })
    }
}

/// Checks whether a document's founding CRDT update matches the Continuity
/// fixture content, porting `foundingSeed.ts::foundedWithFixture`.
#[must_use]
pub fn founding_seed_matches(
    doc: &LoroDoc,
    expected_document: &SeedDocument,
    expected_seed_tag: &str,
    expected_intents: &[DocumentAttachment],
) -> bool {
    if read_seed_tag(doc).as_deref() != Some(expected_seed_tag) {
        return false;
    }
    if read_document_kind(doc) != expected_document.kind {
        return false;
    }
    if read_document_text(doc) != expected_document.text.as_deref().unwrap_or("") {
        return false;
    }
    let raw_fields = read_raw_structured_fields(doc);
    let expected_field_count = expected_document
        .fields
        .as_ref()
        .map_or(0, OrderedFields::len);
    if raw_fields.len() != expected_field_count {
        return false;
    }
    if let Some(ref exp_fields) = expected_document.fields {
        for (k, v) in exp_fields.iter() {
            if raw_fields.get(k) != Some(&RawFieldValue::String(v.to_owned())) {
                return false;
            }
        }
    }
    let stored_rows = list_document_rows(doc);
    let expected_rows = expected_document.rows.as_deref().unwrap_or(&[]);
    if stored_rows.len() != expected_rows.len() {
        return false;
    }
    let rel_keys = expected_document
        .relative_dates
        .as_ref()
        .map_or(&[][..], |r| r.row_keys.as_slice());
    for (stored, expected) in stored_rows.iter().zip(expected_rows.iter()) {
        let exp_map = expected.to_string_map();
        if !row_fields_match(&expected_document.kind, &stored.fields, &exp_map, rel_keys) {
            return false;
        }
    }
    list_document_attachments(doc) == expected_intents
}

/// Compares one stored document row against its expected seed row, tolerating
/// valid relative date representations for `relative_row_keys` and optional
/// non-empty `assignee` on `todo_list` rows across `--roster` vs non-`--roster` runs.
pub(super) fn row_fields_match(
    doc_kind: &str,
    actual: &StringMap<String>,
    expected: &StringMap<String>,
    relative_row_keys: &[String],
) -> bool {
    let allow_optional_assignee = doc_kind == "todo_list";
    for (k, exp_v) in expected {
        match actual.get(k) {
            Some(act_v) => {
                if relative_row_keys.iter().any(|rk| rk == k) {
                    if !is_valid_relative_row_value(k, act_v) {
                        return false;
                    }
                } else if act_v != exp_v {
                    return false;
                }
            }
            None if allow_optional_assignee && k == "assignee" && !exp_v.trim().is_empty() => {}
            None => return false,
        }
    }
    for (k, act_v) in actual {
        if expected.get(k).is_none()
            && !(allow_optional_assignee && k == "assignee" && !act_v.trim().is_empty())
        {
            return false;
        }
    }
    true
}
