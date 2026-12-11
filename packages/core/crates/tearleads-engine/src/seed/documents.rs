//! Continuity document/folder/group projections, attachment slot resolution,
//! prepared attachment intents, deterministic `continuitySeedTag`, and
//! idempotent note/file collaborative addition diffs.

use std::collections::BTreeSet;

use crate::crdt::document_shape::DocumentAttachment;

use super::SeedError;
use super::calendar_resolve::seed_tracker_row;
pub use super::documents_prepare::{
    append_note_addition, continuity_folders, continuity_groups, continuity_seed_tag,
    pending_file_addition, prepare_continuity_attachments, with_continuity_avatar,
};
use super::ordered_json::{OrderedFields, OrderedJson};
use super::spec::{SeedFile, SeedFileAddition, SeedFolderGrant, SeedNoteAddition, SeedSpec};

/// Structured field storing the selected avatar gallery photo slot ID.
pub const AVATAR_PHOTO_FIELD: &str = "avatarPhotoSlotId";

/// Fixed slot ID used for seeded contact portraits (`${CONTACT_PHOTOS.slotId}:portrait`).
pub const CONTACT_PORTRAIT_SLOT_ID: &str = "contact-photos:portrait";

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
    used: &mut BTreeSet<&'static str>,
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
    if used.contains(definition.slot_id) && !definition.multiple {
        return Err(SeedError::InvalidSpec(format!(
            "Unknown or duplicate {kind} attachment slot: {slot}"
        )));
    }
    used.insert(definition.slot_id);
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
    /// Resolved attachment specifications.
    pub attachments: Vec<SeedDocumentAttachment>,
    /// Relative-date metadata for calendar documents.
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

/// Resolved Continuity folder subtree with positional keys (`ContinuityFolder`).
#[derive(Debug, Clone, PartialEq)]
pub struct ContinuityFolder {
    /// Folder display name.
    pub name: String,
    /// Explicit group grants declared on this folder.
    pub grants: Vec<SeedFolderGrant>,
    /// Folder notes.
    pub notes: Vec<ContinuityFolderNote>,
    /// Folder files.
    pub files: Vec<ContinuityFolderFile>,
    /// Folder calendars resolved against the seed reference date.
    pub calendars: Vec<SeedDocument>,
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
    let mut used = BTreeSet::new();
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
    Ok(SeedDocument {
        key: key.to_owned(),
        kind: file.kind.clone(),
        text: file.text.clone(),
        fields: file.fields.clone(),
        rows: seed_file_rows(&file.kind, file.rows.as_deref())?,
        attachments,
        relative_dates: None,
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
        let mut fields = contact.fields.clone();
        let attachments = if let Some(ref avatar) = contact.avatar {
            fields.insert(
                AVATAR_PHOTO_FIELD.to_owned(),
                CONTACT_PORTRAIT_SLOT_ID.to_owned(),
            );
            vec![SeedDocumentAttachment {
                file: avatar.file.clone(),
                mime_type: avatar.mime_type.clone(),
                slot: Some(CONTACT_PORTRAIT_SLOT_ID.to_owned()),
                avatar: false,
                multiple: None,
            }]
        } else {
            Vec::new()
        };
        docs.push(SeedDocument {
            key: format!("contact/{idx}"),
            kind: "contact".to_owned(),
            text: None,
            fields: Some(fields),
            rows: contact.rows.clone(),
            attachments,
            relative_dates: None,
        });
    }
    for (idx, note) in spec.notes.iter().enumerate() {
        docs.push(SeedDocument {
            key: format!("note/{idx}"),
            kind: "note".to_owned(),
            text: Some(note.text.clone()),
            fields: None,
            rows: None,
            attachments: Vec::new(),
            relative_dates: None,
        });
    }
    for (idx, file) in spec.files.iter().enumerate() {
        docs.push(seed_file_document(file, &format!("file/{idx}"))?);
    }
    Ok(docs)
}
