//! The closed sets of names keying artifacts choose from, and their readers.
//!
//! Each `normalize_*` function is the one of `keying/core/shared.ts` in
//! `@tearleads/crypto`: a string that is one of the set's names, refused as
//! `invalid_domain` otherwise.

use super::JsValue;
use super::error::{KeyingResult, KeyingVerificationCode, refuse};

macro_rules! keying_names {
    ($(#[$meta:meta])* $name:ident { $($variant:ident => $text:literal,)+ }) => {
        $(#[$meta])*
        #[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
        pub enum $name {
            $(
                #[doc = concat!("`", $text, "`")]
                $variant,
            )+
        }

        impl $name {
            /// Every name, in declaration order.
            pub const ALL: &'static [Self] = &[$(Self::$variant,)+];

            /// The name as an artifact spells it.
            #[must_use]
            pub const fn as_str(self) -> &'static str {
                match self {
                    $(Self::$variant => $text,)+
                }
            }

            /// The name `text` spells, if it is one.
            #[must_use]
            pub fn parse(text: &str) -> Option<Self> {
                match text {
                    $($text => Some(Self::$variant),)+
                    _ => None,
                }
            }
        }
    };
}

keying_names! {
    /// What an access event does.
    AccessEventType {
        AttachmentBind => "attachment.bind",
        AttachmentDetach => "attachment.detach",
        ContainerCreate => "container.create",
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

keying_names! {
    /// The kind of object an access event or manifest is about.
    AccessObjectKind {
        Blob => "blob",
        Container => "container",
        Document => "document",
    }
}

keying_names! {
    /// The kind of principal a policy manages.
    ManagedPrincipalKind {
        Group => "group",
        Organization => "organization",
    }
}

keying_names! {
    /// The kind of recipient a container key is wrapped for.
    KekRecipientKind {
        Container => "container",
        Group => "group",
        User => "user",
    }
}

keying_names! {
    /// The kind of object content is written to.
    ContentObjectKind {
        Blob => "blob",
        Document => "document",
    }
}

keying_names! {
    /// What a container grant allows.
    ContainerAccessLevel {
        Admin => "admin",
        Read => "read",
        Write => "write",
    }
}

keying_names! {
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
    value
        .as_string()
        .and_then(|text| parse(text.as_str()))
        .map_or_else(
            || {
                refuse(
                    KeyingVerificationCode::InvalidDomain,
                    format!("{label}.{field} is unsupported"),
                )
            },
            Ok,
        )
}

/// `normalizeAccessEventType`.
///
/// # Errors
///
/// `invalid_domain` unless `value` is an access event type.
pub fn normalize_access_event_type(
    value: JsValue<'_>,
    label: &str,
) -> KeyingResult<AccessEventType> {
    normalize(value, label, "eventType", AccessEventType::parse)
}

/// `normalizeAccessObjectKind`.
///
/// # Errors
///
/// `invalid_domain` unless `value` is an access object kind.
pub fn normalize_access_object_kind(
    value: JsValue<'_>,
    label: &str,
) -> KeyingResult<AccessObjectKind> {
    normalize(value, label, "objectKind", AccessObjectKind::parse)
}

/// `normalizeManagedPrincipalKind`.
///
/// # Errors
///
/// `invalid_domain` unless `value` is a managed principal kind.
pub fn normalize_managed_principal_kind(
    value: JsValue<'_>,
    label: &str,
) -> KeyingResult<ManagedPrincipalKind> {
    normalize(value, label, "principalType", ManagedPrincipalKind::parse)
}

/// `normalizeKekRecipientKind`.
///
/// # Errors
///
/// `invalid_domain` unless `value` is a recipient kind.
pub fn normalize_kek_recipient_kind(
    value: JsValue<'_>,
    label: &str,
) -> KeyingResult<KekRecipientKind> {
    normalize(value, label, "recipientKind", KekRecipientKind::parse)
}

/// `normalizeContentObjectKind`.
///
/// # Errors
///
/// `invalid_domain` unless `value` is a content object kind.
pub fn normalize_content_object_kind(
    value: JsValue<'_>,
    label: &str,
) -> KeyingResult<ContentObjectKind> {
    normalize(value, label, "objectKind", ContentObjectKind::parse)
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

/// `normalizeContainerAccessLevel`.
///
/// # Errors
///
/// `invalid_domain` unless `value` is a container access level.
pub fn normalize_container_access_level(
    value: JsValue<'_>,
    label: &str,
) -> KeyingResult<ContainerAccessLevel> {
    normalize(value, label, "accessLevel", ContainerAccessLevel::parse)
}

/// `normalizeContainerGrantSubjectType`.
///
/// # Errors
///
/// `invalid_domain` unless `value` is a grant subject type.
pub fn normalize_container_grant_subject_type(
    value: JsValue<'_>,
    label: &str,
) -> KeyingResult<ContainerGrantSubjectType> {
    normalize(
        value,
        label,
        "subjectType",
        ContainerGrantSubjectType::parse,
    )
}
