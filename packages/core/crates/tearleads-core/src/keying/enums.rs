//! The closed sets of names keying artifacts choose from, and their readers.
//!
//! Each `normalize_*` function is the one of `keying/core/shared.ts` in
//! `@tearleads/crypto`: a string that is one of the set's names, refused as
//! `invalid_domain` otherwise.

use super::JsValue;
use super::error::{KeyingResult, KeyingVerificationCode, refuse};

closed_names! {
    /// What an access event does.
    AccessEventType {
        AttachmentBind => "attachment.bind",
        AttachmentDetach => "attachment.detach",
        ContainerCreate => "container.create",
        ContainerDelete => "container.delete",
        ContainerGrant => "container.grant",
        ContainerMove => "container.move",
        ContainerRecite => "container.recite",
        ContainerRekey => "container.rekey",
        ContainerRevoke => "container.revoke",
        DocumentLink => "document.link",
        DocumentPurge => "document.purge",
        DocumentUnlink => "document.unlink",
    }
}

closed_names! {
    /// The kind of object an access event or manifest is about.
    AccessObjectKind {
        Blob => "blob",
        Container => "container",
        Document => "document",
    }
}

closed_names! {
    /// The kind of principal a policy manages.
    ManagedPrincipalKind {
        Group => "group",
        Organization => "organization",
    }
}

closed_names! {
    /// The kind of recipient a container key is wrapped for.
    KekRecipientKind {
        Container => "container",
        Group => "group",
        User => "user",
    }
}

closed_names! {
    /// The kind of object content is written to.
    ContentObjectKind {
        Blob => "blob",
        Document => "document",
    }
}

closed_names! {
    /// What a container grant allows.
    ContainerAccessLevel {
        Admin => "admin",
        Read => "read",
        Write => "write",
    }
}

closed_names! {
    /// The kind of subject a container grant names.
    ContainerGrantSubjectType {
        Group => "group",
        User => "user",
    }
}

/// The one suite content records are encrypted under.
pub const CONTENT_RECORD_ENCRYPTION_SUITE: &str = "aes-256-gcm-hkdf-sha256-record-key";

/// `expectedObjectKindForEventType`: the kind of object an event of
/// `event_type` is about.
#[must_use]
pub fn expected_object_kind_for_event_type(event_type: AccessEventType) -> AccessObjectKind {
    let name = event_type.as_str();
    if name.starts_with("container.") {
        AccessObjectKind::Container
    } else if name.starts_with("document.") {
        AccessObjectKind::Document
    } else {
        AccessObjectKind::Blob
    }
}

/// The name `value` spells, or the `invalid_domain` refusal that names
/// `<label>.<field>`.
fn normalize<T>(
    value: JsValue<'_>,
    label: &str,
    field: &str,
    parse: impl FnOnce(&str) -> Option<T>,
) -> KeyingResult<T> {
    value.well_formed_str().and_then(parse).map_or_else(
        || {
            refuse(
                KeyingVerificationCode::InvalidDomain,
                format!("{label}.{field} is unsupported"),
            )
        },
        Ok,
    )
}

/// Declares the reader of each closed set: the function it is in
/// `@tearleads/crypto`, and the field its refusal names.
macro_rules! normalizers {
    ($($script:literal is $reader:ident: $field:literal -> $names:ident, $what:literal;)+) => {$(
        #[doc = concat!("`", $script, "`.")]
        ///
        /// # Errors
        ///
        #[doc = concat!("`invalid_domain` unless `value` is ", $what, ".")]
        pub fn $reader(value: JsValue<'_>, label: &str) -> KeyingResult<$names> {
            normalize(value, label, $field, $names::parse)
        }
    )+};
}

normalizers! {
    "normalizeAccessEventType" is normalize_access_event_type: "eventType" -> AccessEventType, "an access event type";
    "normalizeAccessObjectKind" is normalize_access_object_kind: "objectKind" -> AccessObjectKind, "an access object kind";
    "normalizeManagedPrincipalKind" is normalize_managed_principal_kind: "principalType" -> ManagedPrincipalKind, "a managed principal kind";
    "normalizeKekRecipientKind" is normalize_kek_recipient_kind: "recipientKind" -> KekRecipientKind, "a recipient kind";
    "normalizeContentObjectKind" is normalize_content_object_kind: "objectKind" -> ContentObjectKind, "a content object kind";
    "normalizeContainerAccessLevel" is normalize_container_access_level: "accessLevel" -> ContainerAccessLevel, "a container access level";
    "normalizeContainerGrantSubjectType" is normalize_container_grant_subject_type: "subjectType" -> ContainerGrantSubjectType, "a grant subject type";
}

/// `normalizeContentRecordEncryptionSuite`.
///
/// # Errors
///
/// `invalid_domain` unless `value` is the content record encryption suite.
pub fn normalize_content_record_encryption_suite(
    value: JsValue<'_>,
    label: &str,
) -> KeyingResult<&'static str> {
    normalize(value, label, "encryptionSuite", |text| {
        (text == CONTENT_RECORD_ENCRYPTION_SUITE).then_some(CONTENT_RECORD_ENCRYPTION_SUITE)
    })
}
