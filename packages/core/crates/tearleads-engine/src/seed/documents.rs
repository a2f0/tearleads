//! Continuity document/folder/group projections, attachment slot resolution,
//! prepared attachment intents, deterministic `continuitySeedTag`, and
//! idempotent note/file collaborative addition diffs.

use crate::crdt::document_shape::DocumentAttachment;

use super::SeedError;
use super::calendar_resolve::seed_tracker_row;
pub use super::documents_prepare::{
    append_note_addition, continuity_folders, continuity_groups, continuity_seed_tag,
    pending_file_addition, pending_file_addition_with_row_ids, prepare_continuity_attachments,
    with_continuity_avatar,
};
pub use super::documents_v9::{
    owner_seed_document, resolve_file_addition_for_account, resolve_seed_document_for_account,
    seed_contact_document, seed_note_document, trash_seed_documents, unslotted_seed_attachments,
};
use super::ordered_json::{OrderedFields, OrderedJson};
use super::spec::{SeedFile, SeedFileAddition, SeedFolderGrant, SeedNoteAddition, SeedSpec};

/// Structured field storing the selected avatar gallery photo slot ID.
pub const AVATAR_PHOTO_FIELD: &str = "avatarPhotoSlotId";

/// Multi-item gallery slot ID for contact photos (`CONTACT_PHOTOS.slotId`).
pub const CONTACT_PHOTOS_SLOT_ID: &str = "contact-photos";

/// Fixed slot ID used for seeded contact portraits (`${CONTACT_PHOTOS.slotId}:portrait`).
pub const CONTACT_PORTRAIT_SLOT_ID: &str = "contact-photos:portrait";

/// Prefix for canonical owner self-contact local document IDs (`SELF_CONTACT_DOCUMENT_ID_PREFIX`).
pub const SELF_CONTACT_LOCAL_ID_PREFIX: &str = "self_contact_v1_";

/// Canonical fixture key identifying the owner self-contact seed document.
pub const OWNER_SEED_DOCUMENT_KEY: &str = "owner";

const TRACKER_KINDS: &[&str] = &["weight", "blood_pressure"];

#[derive(Clone, Copy)]
struct SlotDefinition {
    slot_id: &'static str,
    multiple: bool,
}

const DRIVERS_LICENSE_SLOTS: &[SlotDefinition] = &[
    SlotDefinition {
        slot_id: "driver-license-front-image",
        multiple: false,
    },
    SlotDefinition {
        slot_id: "driver-license-back-image",
        multiple: false,
    },
];
const PASSPORT_SLOTS: &[SlotDefinition] = &[SlotDefinition {
    slot_id: "passport-image",
    multiple: false,
}];
const BIRTH_CERT_SLOTS: &[SlotDefinition] = &[SlotDefinition {
    slot_id: "birth-certificate-image",
    multiple: false,
}];
const CREDIT_CARD_SLOTS: &[SlotDefinition] = &[
    SlotDefinition {
        slot_id: "credit-card-front-image",
        multiple: false,
    },
    SlotDefinition {
        slot_id: "credit-card-back-image",
        multiple: false,
    },
];
const EQUIPMENT_SLOTS: &[SlotDefinition] = &[
    SlotDefinition {
        slot_id: "equipment-photos",
        multiple: true,
    },
    SlotDefinition {
        slot_id: "receipt-image",
        multiple: false,
    },
];
const VEHICLE_SLOTS: &[SlotDefinition] = &[
    SlotDefinition {
        slot_id: "vehicle-photos",
        multiple: true,
    },
    SlotDefinition {
        slot_id: "title",
        multiple: false,
    },
    SlotDefinition {
        slot_id: "registration",
        multiple: false,
    },
];
const INSURANCE_SLOTS: &[SlotDefinition] = &[
    SlotDefinition {
        slot_id: "card-front",
        multiple: false,
    },
    SlotDefinition {
        slot_id: "card-back",
        multiple: false,
    },
    SlotDefinition {
        slot_id: "policy-documents",
        multiple: true,
    },
];
const LICENSE_SLOTS: &[SlotDefinition] = &[
    SlotDefinition {
        slot_id: "front",
        multiple: false,
    },
    SlotDefinition {
        slot_id: "back",
        multiple: false,
    },
    SlotDefinition {
        slot_id: "license-documents",
        multiple: true,
    },
];
const MEDICATION_SLOTS: &[SlotDefinition] = &[
    SlotDefinition {
        slot_id: "label",
        multiple: false,
    },
    SlotDefinition {
        slot_id: "prescription",
        multiple: false,
    },
];

fn slot_definitions_for_kind(kind: &str) -> Option<&'static [SlotDefinition]> {
    match kind {
        "drivers_license" => Some(DRIVERS_LICENSE_SLOTS),
        "passport" => Some(PASSPORT_SLOTS),
        "birth_certificate" => Some(BIRTH_CERT_SLOTS),
        "credit_card" => Some(CREDIT_CARD_SLOTS),
        "tool" | "appliance" => Some(EQUIPMENT_SLOTS),
        "vehicle" => Some(VEHICLE_SLOTS),
        "insurance_policy" => Some(INSURANCE_SLOTS),
        "license" => Some(LICENSE_SLOTS),
        "medication" => Some(MEDICATION_SLOTS),
        _ => None,
    }
}

fn resolve_seed_slot(
    kind: &str,
    slot: &str,
    used: &mut Vec<&'static str>,
) -> Result<SlotDefinition, SeedError> {
    let slots = slot_definitions_for_kind(kind).unwrap_or(&[]);
    let resolved = if kind == "drivers_license" {
        match slot {
            "front" => "driver-license-front-image",
            "back" => "driver-license-back-image",
            other => other,
        }
    } else {
        slot
    };
    let Some(&definition) = slots.iter().find(|cand| cand.slot_id == resolved) else {
        return Err(SeedError::InvalidSpec(format!(
            "Unknown or duplicate {kind} attachment slot: {slot}"
        )));
    };
    if used.contains(&definition.slot_id) && !definition.multiple {
        return Err(SeedError::InvalidSpec(format!(
            "Unknown or duplicate {kind} attachment slot: {slot}"
        )));
    }
    used.push(definition.slot_id);
    Ok(definition)
}

/// Resolved attachment entry on a [`SeedDocument`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SeedDocumentAttachment {
    /// Local fixture file name.
    pub file: String,
    /// MIME type.
    pub mime_type: String,
    /// Resolved slot ID (when slotted or contact portrait).
    pub slot: Option<String>,
    /// Whether this attachment is the document's selected avatar.
    pub avatar: bool,
    /// `Some(true)` for multi-item gallery/document slots, `None` otherwise
    /// (matching `definition.multiple` in TypeScript `seedDocuments.ts`).
    pub multiple: Option<bool>,
}

/// Date-independent `seedTag` basis for calendars whose row dates vary by day.
#[derive(Debug, Clone, PartialEq)]
pub struct SeedRelativeDates {
    /// Ordered JSON object hashed instead of the concrete calendar document.
    pub seed_tag_basis: OrderedJson,
    /// Row field keys (`["startDate", "endDate"]`) allowed to vary across seed days.
    pub row_keys: Vec<String>,
}

/// Resolved Continuity document ready to build into a Loro CRDT snapshot (`SeedDocument`).
#[derive(Debug, Clone, PartialEq)]
pub struct SeedDocument {
    /// Optional symbolic Continuity v9 ID for multi-folder linking and primary documents.
    pub id: Option<String>,
    /// Positional fixture key (e.g. `"contact/0"`, `"note/0"`, `"folder/0/file/1"`).
    pub key: String,
    /// Registered document kind.
    pub kind: String,
    /// Optional plain-text body.
    pub text: Option<String>,
    /// Optional structured fields preserving JSON key order.
    pub fields: Option<OrderedFields>,
    /// Optional structured rows preserving JSON key order.
    pub rows: Option<Vec<OrderedFields>>,
    /// Optional explicit deterministic `@id` per row (parallel to `rows`).
    pub row_ids: Vec<Option<String>>,
    /// Resolved attachment specifications.
    pub attachments: Vec<SeedDocumentAttachment>,
    /// Whether this document is pinned as a favorite.
    pub favorite: bool,
    /// Relative-date metadata for calendar or todo documents.
    pub relative_dates: Option<SeedRelativeDates>,
}

/// Attachment bytes paired with their deterministic [`DocumentAttachment`] intent.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PreparedAttachment {
    /// Raw plaintext bytes read and verified from `SeedAssetSource`.
    pub bytes: Vec<u8>,
    /// Attachment metadata stored in `content["attachment:<slotId>"]`.
    pub intent: DocumentAttachment,
}

/// Folder note with its owner fixture and ordered member additions.
#[derive(Debug, Clone, PartialEq)]
pub struct ContinuityFolderNote {
    /// Owner's note fixture.
    pub document: SeedDocument,
    /// Lines group members append as themselves.
    pub additions: Vec<SeedNoteAddition>,
}

/// Folder file with its owner fixture and ordered member additions.
#[derive(Debug, Clone, PartialEq)]
pub struct ContinuityFolderFile {
    /// Owner's file fixture.
    pub document: SeedDocument,
    /// Fields and rows group members add as themselves.
    pub additions: Vec<SeedFileAddition>,
}

/// Folder calendar with its owner fixture and ordered member event additions.
#[derive(Debug, Clone, PartialEq)]
pub struct ContinuityFolderCalendar {
    /// Owner's calendar fixture resolved against the seed reference date.
    pub document: SeedDocument,
    /// Resolved member calendar event additions (shape identical to `SeedFileAddition`).
    pub additions: Vec<SeedFileAddition>,
}

/// Resolved Continuity folder subtree with positional keys (`ContinuityFolder`).
#[derive(Debug, Clone, PartialEq)]
pub struct ContinuityFolder {
    /// Folder display name.
    pub name: String,
    /// Optional Tearleads theme icon slug (`theme:<icon-name>`).
    pub icon: Option<String>,
    /// Whether this folder is pinned as a favorite.
    pub favorite: bool,
    /// Explicit group grants declared on this folder.
    pub grants: Vec<SeedFolderGrant>,
    /// Folder notes.
    pub notes: Vec<ContinuityFolderNote>,
    /// Folder files.
    pub files: Vec<ContinuityFolderFile>,
    /// Folder calendars resolved against the seed reference date.
    pub calendars: Vec<ContinuityFolderCalendar>,
    /// Symbolic IDs of documents/contacts linked into this folder.
    pub linked_documents: Vec<String>,
    /// Symbolic ID of this folder's designated primary document.
    pub primary_document: Option<String>,
    /// Nested child folders.
    pub folders: Vec<Self>,
}

/// Resolved Continuity group member (`ContinuityGroupMember`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContinuityGroupMember {
    /// Stable Continuity contact ID.
    pub contact_id: String,
    /// Member first name.
    pub first_name: String,
    /// Member last name.
    pub last_name: String,
}

/// Resolved Continuity organization group (`ContinuityGroup`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContinuityGroup {
    /// Group name.
    pub name: String,
    /// Group members with resolved names.
    pub members: Vec<ContinuityGroupMember>,
}

/// Pending diff computed by [`pending_file_addition`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PendingFileAddition {
    /// Structured fields still needing to be written.
    pub fields: OrderedFields,
    /// Rows still needing to be appended.
    pub rows: Vec<OrderedFields>,
    /// Original 0-based indices of `rows` inside the source `addition.rows`.
    pub row_indices: Vec<usize>,
}

/// Normalizes tracker rows for tracker kinds (`weight`, `blood_pressure`),
/// passing other kinds' rows through unchanged (`seedFileRows`).
///
/// # Errors
/// Returns [`SeedError::InvalidSpec`] if a tracker row has an invalid `measuredAt`.
pub fn seed_file_rows(
    kind: &str,
    rows: Option<&[OrderedFields]>,
) -> Result<Option<Vec<OrderedFields>>, SeedError> {
    let Some(list) = rows else {
        return Ok(None);
    };
    if TRACKER_KINDS.contains(&kind) {
        let mut out = Vec::with_capacity(list.len());
        for row in list {
            out.push(seed_tracker_row(row)?);
        }
        Ok(Some(out))
    } else {
        Ok(Some(list.to_vec()))
    }
}

/// Converts a [`SeedFile`] into a [`SeedDocument`] with resolved slots and
/// normalized tracker rows (`seedFileDocument`).
///
/// # Errors
/// Returns [`SeedError::InvalidSpec`] on missing, unknown, or duplicate slots
/// or invalid tracker timestamps.
pub fn seed_file_document(file: &SeedFile, key: &str) -> Result<SeedDocument, SeedError> {
    let mut used: Vec<&'static str> = Vec::new();
    let mut attachments = Vec::with_capacity(file.attachments.len());
    for att in &file.attachments {
        if let Some(ref slot) = att.slot {
            let def = resolve_seed_slot(&file.kind, slot, &mut used)?;
            attachments.push(SeedDocumentAttachment {
                file: att.file.clone(),
                mime_type: att.mime_type.clone(),
                slot: Some(def.slot_id.to_owned()),
                avatar: att.avatar,
                multiple: def.multiple.then_some(true),
            });
        } else if slot_definitions_for_kind(&file.kind).is_some() {
            return Err(SeedError::InvalidSpec(format!(
                "Missing {} attachment slot",
                file.kind
            )));
        } else {
            attachments.push(SeedDocumentAttachment {
                file: att.file.clone(),
                mime_type: att.mime_type.clone(),
                slot: None,
                avatar: att.avatar,
                multiple: None,
            });
        }
    }
    let rows = seed_file_rows(&file.kind, file.rows.as_deref())?;
    let has_dynamic_todo = file.kind == "todo_list"
        && rows.as_ref().is_some_and(|list| {
            list.iter().any(|row| {
                row.get("dueOffsetDays").is_some()
                    || row.get("assigneeContact").is_some()
                    || row.get("parentRef").is_some()
                    || row.get("id").is_some()
            })
        });
    let relative_dates = has_dynamic_todo.then(|| {
        let mut basis_entries = vec![
            ("key".to_owned(), OrderedJson::String(key.to_owned())),
            ("kind".to_owned(), OrderedJson::String(file.kind.clone())),
        ];
        if let Some(ref fields) = file.fields {
            basis_entries.push(("fields".to_owned(), fields.to_ordered_json()));
        }
        if let Some(ref raw_rows) = rows {
            basis_entries.push((
                "rows".to_owned(),
                OrderedJson::Array(
                    raw_rows
                        .iter()
                        .map(OrderedFields::to_ordered_json)
                        .collect(),
                ),
            ));
        }
        SeedRelativeDates {
            seed_tag_basis: OrderedJson::Object(basis_entries),
            row_keys: vec!["dueDate".to_owned()],
        }
    });
    Ok(SeedDocument {
        id: file.id.clone(),
        key: key.to_owned(),
        kind: file.kind.clone(),
        text: file.text.clone(),
        fields: file.fields.clone(),
        rows,
        row_ids: Vec::new(),
        attachments,
        favorite: file.favorite,
        relative_dates,
    })
}

/// Flattens top-level Continuity contacts, notes, and files into positional
/// [`SeedDocument`] entries (`continuityDocuments`).
///
/// # Errors
/// Returns [`SeedError::InvalidSpec`] if any file has invalid slots or tracker rows.
pub fn continuity_documents(spec: &SeedSpec) -> Result<Vec<SeedDocument>, SeedError> {
    let mut docs = Vec::with_capacity(spec.contacts.len() + spec.notes.len() + spec.files.len());
    for (idx, contact) in spec.contacts.iter().enumerate() {
        docs.push(seed_contact_document(
            contact,
            &format!("contact/{idx}"),
            &[],
        ));
    }
    for (idx, note) in spec.notes.iter().enumerate() {
        docs.push(seed_note_document(note, &format!("note/{idx}")));
    }
    for (idx, file) in spec.files.iter().enumerate() {
        docs.push(seed_file_document(file, &format!("file/{idx}"))?);
    }
    Ok(docs)
}

#[cfg(test)]
mod tests {
    use tearleads_client::projectors::avatar_gallery_slot;

    use super::{CONTACT_PHOTOS_SLOT_ID, CONTACT_PORTRAIT_SLOT_ID, EQUIPMENT_SLOTS, VEHICLE_SLOTS};

    #[test]
    fn seed_gallery_slot_ids_match_avatar_gallery_registry() {
        assert_eq!(avatar_gallery_slot("contact"), Some(CONTACT_PHOTOS_SLOT_ID));
        assert_eq!(
            CONTACT_PORTRAIT_SLOT_ID,
            format!("{CONTACT_PHOTOS_SLOT_ID}:portrait")
        );
        let equipment_gallery = EQUIPMENT_SLOTS.first().map(|slot| slot.slot_id);
        assert_eq!(avatar_gallery_slot("appliance"), equipment_gallery);
        assert_eq!(avatar_gallery_slot("tool"), equipment_gallery);
        let vehicle_gallery = VEHICLE_SLOTS.first().map(|slot| slot.slot_id);
        assert_eq!(avatar_gallery_slot("vehicle"), vehicle_gallery);
    }
}
