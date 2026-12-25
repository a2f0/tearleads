//! Resolves which attachment a document shows as its avatar, so a list can
//! show it from the projection without opening the document. Mirrors
//! `findDocumentAvatar` and `findAvatarCrop` in
//! `packages/app-domain/src/document-types/shared/documentPhotos.ts`.

use tearleads_core::canonical::StringMap;

use super::RawFieldValue;
use super::helpers::{DocumentFieldValidationIssue, read_string_field};

/// The projected field naming the gallery photo a document chose.
const AVATAR_PHOTO_FIELD: &str = "avatarPhotoSlotId";
/// A photo's square avatar crop lives in this slot prefix plus the photo slot.
const AVATAR_CROP_PREFIX: &str = "avatar-crop:";

/// One document attachment, as the avatar resolver reads it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AvatarAttachment<'a> {
    /// Stable slot identifier inside the document.
    pub slot_id: &'a str,
    /// Display file name.
    pub name: &'a str,
    /// Optional MIME type.
    pub mime_type: Option<&'a str>,
    /// Lowercase hex SHA-256 of the plaintext bytes.
    pub content_sha256: &'a str,
}

/// The gallery slot whose photos a document kind may choose as its avatar;
/// `None` for kinds without a photo gallery. Matches each app definition's
/// `photos.slotId`, which `rustDocumentProjectorAvatar.test.ts` in
/// `packages/app-domain` checks.
#[must_use]
pub fn avatar_gallery_slot(document_kind: &str) -> Option<&'static str> {
    match document_kind {
        "contact" => Some("contact-photos"),
        "vehicle" => Some("vehicle-photos"),
        "appliance" | "tool" => Some("equipment-photos"),
        _ => None,
    }
}

/// Copies `avatarPhotoSlotId` into projected `fields` when present on photo-slot
/// kinds, preserving field-level issue ordering ahead of any `rows[*]` issues.
#[inline(never)]
pub(super) fn passthrough_avatar_photo_slot(
    raw_fields: &[(String, RawFieldValue)],
    projected: &mut StringMap<String>,
    issues: &mut Vec<DocumentFieldValidationIssue>,
) {
    if raw_fields.iter().any(|(k, _)| k == AVATAR_PHOTO_FIELD) {
        let mut avatar_issues = Vec::new();
        let val = read_string_field(raw_fields, AVATAR_PHOTO_FIELD, &mut avatar_issues);
        projected.insert(AVATAR_PHOTO_FIELD.to_owned(), val);
        if let Some(issue) = avatar_issues.pop() {
            let insert_at = issues
                .iter()
                .position(|existing| existing.field.starts_with("rows["))
                .unwrap_or(issues.len());
            issues.insert(insert_at, issue);
        }
    }
}

// The last attachment recorded for a slot, as `getLatestDocumentAttachmentBySlotId`.
fn latest<'a>(attachments: &[AvatarAttachment<'a>], slot_id: &str) -> Option<AvatarAttachment<'a>> {
    attachments
        .iter()
        .rev()
        .find(|attachment| attachment.slot_id == slot_id)
        .copied()
}

fn is_image(attachment: &AvatarAttachment<'_>) -> bool {
    attachment
        .mime_type
        .is_some_and(|mime| mime.starts_with("image/"))
}

/// The slot a document shows as its avatar: the chosen gallery photo's square
/// crop when it has a current one, else the photo itself. `None` when the kind
/// has no gallery, no photo is chosen, or the choice is not an image in the
/// gallery. A crop is current only when it is a PNG named after the photo's
/// digest, so replacing the photo invalidates it.
#[must_use]
pub fn resolve_avatar_slot_id(
    document_kind: &str,
    structured_fields: &StringMap<String>,
    attachments: &[AvatarAttachment<'_>],
) -> Option<String> {
    let gallery = avatar_gallery_slot(document_kind)?;
    let chosen = structured_fields
        .get(AVATAR_PHOTO_FIELD)
        .filter(|slot| !slot.is_empty())?;
    let photo = latest(attachments, chosen)?;
    let in_gallery = photo
        .slot_id
        .strip_prefix(gallery)
        .is_some_and(|rest| rest.starts_with(':'));
    if !in_gallery || !is_image(&photo) {
        return None;
    }
    let crop_name = format!("{}.png", photo.content_sha256);
    let crop = latest(
        attachments,
        &format!("{AVATAR_CROP_PREFIX}{}", photo.slot_id),
    )
    .filter(|crop| crop.name == crop_name && crop.mime_type == Some("image/png"));
    Some(crop.map_or(photo.slot_id, |crop| crop.slot_id).to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    const PHOTO_SHA: &str = "aa";

    fn photo(slot_id: &'static str) -> AvatarAttachment<'static> {
        AvatarAttachment {
            slot_id,
            name: "face.jpg",
            mime_type: Some("image/jpeg"),
            content_sha256: PHOTO_SHA,
        }
    }

    fn crop(slot_id: &'static str, name: &'static str) -> AvatarAttachment<'static> {
        AvatarAttachment {
            slot_id,
            name,
            mime_type: Some("image/png"),
            content_sha256: "cc",
        }
    }

    fn chosen(slot_id: &str) -> StringMap<String> {
        StringMap::from([(AVATAR_PHOTO_FIELD.to_owned(), slot_id.to_owned())])
    }

    const PHOTO_SLOT: &str = "contact-photos:1";
    const CROP_SLOT: &str = "avatar-crop:contact-photos:1";

    // The avatar a contact that chose `PHOTO_SLOT` shows.
    fn contact_avatar(attachments: &[AvatarAttachment<'_>]) -> Option<String> {
        resolve_avatar_slot_id("contact", &chosen(PHOTO_SLOT), attachments)
    }

    #[test]
    fn a_current_crop_wins_over_its_photo() {
        let attachments = [photo(PHOTO_SLOT), crop(CROP_SLOT, "aa.png")];
        assert_eq!(contact_avatar(&attachments).as_deref(), Some(CROP_SLOT));
    }

    #[test]
    fn a_crop_that_is_not_current_falls_back_to_the_photo() {
        let stale = [photo(PHOTO_SLOT), crop(CROP_SLOT, "old.png")];
        let not_png = [
            photo(PHOTO_SLOT),
            AvatarAttachment {
                mime_type: Some("image/jpeg"),
                ..crop(CROP_SLOT, "aa.png")
            },
        ];
        // The crop names the first photo's digest, so the replacement has none.
        let replaced = [
            crop(CROP_SLOT, "aa.png"),
            AvatarAttachment {
                content_sha256: "bb",
                ..photo(PHOTO_SLOT)
            },
        ];
        for attachments in [&stale[..], &not_png[..], &replaced[..]] {
            assert_eq!(contact_avatar(attachments).as_deref(), Some(PHOTO_SLOT));
        }
    }

    #[test]
    fn only_an_image_in_the_kind_gallery_may_be_an_avatar() {
        let attachments = [
            photo("contact-photos:1"),
            AvatarAttachment {
                mime_type: Some("application/pdf"),
                ..photo("contact-photos:2")
            },
            photo("title"),
            photo("contact-photosx:3"),
        ];
        for slot in [
            "contact-photos:2",
            "title",
            "contact-photosx:3",
            "missing",
            "",
        ] {
            assert_eq!(
                resolve_avatar_slot_id("contact", &chosen(slot), &attachments),
                None,
                "{slot}"
            );
        }
        assert_eq!(
            resolve_avatar_slot_id("contact", &StringMap::new(), &attachments),
            None
        );
        assert_eq!(
            resolve_avatar_slot_id("note", &chosen("contact-photos:1"), &attachments),
            None
        );
    }

    #[test]
    fn each_gallery_kind_resolves_its_own_photos() {
        for (kind, slot) in [
            ("vehicle", "vehicle-photos:1"),
            ("appliance", "equipment-photos:1"),
            ("tool", "equipment-photos:1"),
        ] {
            let attachments = [AvatarAttachment {
                slot_id: slot,
                ..photo("")
            }];
            assert_eq!(
                resolve_avatar_slot_id(kind, &chosen(slot), &attachments),
                Some(slot.to_owned())
            );
        }
    }

    #[test]
    fn avatar_photo_passthrough_follows_avatar_gallery_slot_for_every_registered_kind() {
        use super::super::{
            ALL_REGISTERED_DOCUMENT_KINDS, ORGANIZATION_PROFILE_DOCUMENT_KIND, ProjectorRow,
            project_document_state_entries,
        };

        // `organization_profile` passes through arbitrary raw keys; every
        // fixed-schema app kind preserves `avatarPhotoSlotId` iff it has a gallery.
        for &kind in ALL_REGISTERED_DOCUMENT_KINDS {
            if kind == ORGANIZATION_PROFILE_DOCUMENT_KIND {
                continue;
            }
            let has_gallery = avatar_gallery_slot(kind).is_some();
            let valid_raw = vec![(
                AVATAR_PHOTO_FIELD.to_owned(),
                RawFieldValue::String("gallery:1".to_owned()),
            )];
            let projected = project_document_state_entries(kind, "", &valid_raw, &[]);
            assert_eq!(
                projected
                    .structured_fields
                    .get(AVATAR_PHOTO_FIELD)
                    .map(String::as_str),
                has_gallery.then_some("gallery:1"),
                "valid avatarPhotoSlotId mismatch for kind {kind}"
            );

            let invalid_raw = vec![(AVATAR_PHOTO_FIELD.to_owned(), RawFieldValue::Integer(99))];
            let invalid = project_document_state_entries(kind, "", &invalid_raw, &[]);
            let has_avatar_issue = invalid
                .field_validation_issues
                .iter()
                .any(|issue| issue.field == AVATAR_PHOTO_FIELD);
            assert_eq!(
                has_avatar_issue, has_gallery,
                "invalid avatarPhotoSlotId issue mismatch for kind {kind}"
            );
        }

        // Field-level avatarPhotoSlotId issues stay ahead of vehicle row issues.
        let vehicle_raw = vec![(AVATAR_PHOTO_FIELD.to_owned(), RawFieldValue::Integer(99))];
        let vehicle_rows = [ProjectorRow {
            id: "row-1".to_owned(),
            fields: StringMap::from([("work".to_owned(), String::new())]),
        }];
        let vehicle = project_document_state_entries("vehicle", "", &vehicle_raw, &vehicle_rows);
        assert_eq!(
            vehicle
                .field_validation_issues
                .first()
                .map(|issue| issue.field.as_str()),
            Some(AVATAR_PHOTO_FIELD)
        );
        assert_eq!(
            vehicle
                .field_validation_issues
                .get(1)
                .map(|issue| issue.field.as_str()),
            Some("rows[0].work")
        );
    }
}
