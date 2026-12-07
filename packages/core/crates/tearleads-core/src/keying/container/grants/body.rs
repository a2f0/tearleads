//! Container access event bodies: `normalizeContainerAccessEventBody` of
//! `@tearleads/crypto`, for the events that create a container and that
//! grant to one. The events that rotate a container's key are in
//! [`rotation`](super::rotation).

use super::grant::{
    ContainerDirectGrant, assert_heads_match_direct_grants, normalize_container_direct_grants,
    normalize_container_grant_principal_head, normalize_container_grant_principal_heads,
};
use super::key::ContainerAccessKeyState;
use super::rotation::{MoveBody, ReciteBody, RekeyBody, RevokeBody};
use crate::keying::container::access::ReferencedPrincipalHead;
use crate::keying::container::{METADATA, STRUCTURAL, is_container_system_slot};
use crate::keying::device::head::{
    ReferencedUserDeviceHead, normalize_referenced_user_device_heads,
};
use crate::keying::enums::{AccessEventType, ContainerGrantSubjectType};
use crate::keying::reader::{
    assert_exact_keys, read_nullable_hash_string, read_nullable_string, read_string,
};
use crate::keying::{
    Draft, JsArray, JsRecord, JsString, JsValue, KeyingResult, KeyingVerificationCode, refuse,
};

/// The array a body holds as `key`.
///
/// # Errors
///
/// `invalid_shape`, naming the body and the property, for anything else.
pub(super) fn array_of<'t>(
    record: JsRecord<'t>,
    key: &str,
    label: &str,
) -> KeyingResult<JsArray<'t>> {
    record.get(key).as_array().map_or_else(
        || {
            refuse(
                KeyingVerificationCode::InvalidShape,
                format!("{label}.{key} must be an array"),
            )
        },
        Ok,
    )
}

/// `normalizeContainerAccessStructural`: where a container sits, read from
/// the body that says so.
pub(super) fn structural_of(
    record: JsRecord<'_>,
) -> KeyingResult<(Option<JsString<'_>>, Option<&str>)> {
    let parent_container_id = read_nullable_string(record, "parentContainerId", STRUCTURAL)?;
    let parent_manifest_hash = read_nullable_hash_string(record, "parentManifestHash", STRUCTURAL)?;
    if parent_container_id.is_none() != parent_manifest_hash.is_none() {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            "container access parent id and parent manifest hash must both be present or both be null",
        );
    }
    Ok((parent_container_id, parent_manifest_hash))
}

pub(super) fn key_of(record: JsRecord<'_>) -> KeyingResult<ContainerAccessKeyState<'_>> {
    ContainerAccessKeyState::of(
        record.get("containerKeyEpochId"),
        record.get("containerKeyPublicKey"),
    )
}

pub(super) fn drafts<'t, T>(items: &[T], draft: impl Fn(&T) -> Draft<'t>) -> Draft<'t> {
    Draft::Array(items.iter().map(draft).collect())
}

/// The body of `container.create`.
#[derive(Debug, Clone, PartialEq)]
pub struct CreateBody<'t> {
    /// The parent container, or `None` for a root.
    pub parent_container_id: Option<JsString<'t>>,
    /// The parent's manifest, present exactly when the parent is.
    pub parent_manifest_hash: Option<&'t str>,
    /// The key epoch the container starts at.
    pub key: ContainerAccessKeyState<'t>,
    /// The system slot the container fills, if it fills one.
    pub system_slot: Option<&'t str>,
    /// The document that holds the container's metadata.
    pub metadata_document_id: JsString<'t>,
    /// The container's direct grants, in canonical order.
    pub direct_grants: Vec<ContainerDirectGrant<'t>>,
    /// The head of each group it grants to, in canonical order.
    pub referenced_principal_heads: Vec<ReferencedPrincipalHead<'t>>,
    /// The head of each user it grants to, in canonical order.
    pub referenced_user_device_heads: Vec<ReferencedUserDeviceHead<'t>>,
}

impl<'t> CreateBody<'t> {
    fn normalize(value: JsValue<'t>) -> KeyingResult<Self> {
        const LABEL: &str = "container.create event body";
        let record = assert_exact_keys(
            value,
            &[
                "containerKeyEpochId",
                "containerKeyPublicKey",
                "directGrants",
                "eventType",
                "metadataDocumentId",
                "systemSlot",
                "parentContainerId",
                "parentManifestHash",
                "referencedPrincipalHeads",
                "referencedUserDeviceHeads",
            ],
            LABEL,
        )?;
        let grants = array_of(record, "directGrants", LABEL)?;
        let principal_heads = array_of(record, "referencedPrincipalHeads", LABEL)?;
        let user_heads = array_of(record, "referencedUserDeviceHeads", LABEL)?;
        let (parent_container_id, parent_manifest_hash) = structural_of(record)?;
        let key = key_of(record)?;
        let system_slot = match read_nullable_string(record, "systemSlot", METADATA)? {
            None => None,
            Some(slot) if is_container_system_slot(slot.as_str()) => Some(slot.as_str()),
            Some(_) => {
                return refuse(
                    KeyingVerificationCode::InvalidShape,
                    "container system slot is invalid",
                );
            }
        };
        let metadata_document_id = read_string(record, "metadataDocumentId", METADATA)?;
        let direct_grants = normalize_container_direct_grants(grants.iter())?;
        let referenced_principal_heads =
            normalize_container_grant_principal_heads(principal_heads.iter())?;
        let referenced_user_device_heads =
            normalize_referenced_user_device_heads(user_heads.iter())?;
        assert_heads_match_direct_grants(
            &direct_grants,
            &referenced_principal_heads,
            &referenced_user_device_heads,
        )?;
        Ok(Self {
            parent_container_id,
            parent_manifest_hash,
            key,
            system_slot,
            metadata_document_id,
            direct_grants,
            referenced_principal_heads,
            referenced_user_device_heads,
        })
    }

    fn draft(&self) -> Draft<'t> {
        Draft::object([
            (
                "eventType",
                AccessEventType::ContainerCreate.as_str().into(),
            ),
            ("parentContainerId", self.parent_container_id.into()),
            ("parentManifestHash", self.parent_manifest_hash.into()),
            (
                "containerKeyEpochId",
                self.key.container_key_epoch_id.into(),
            ),
            (
                "containerKeyPublicKey",
                self.key.container_key_public_key.into(),
            ),
            ("systemSlot", self.system_slot.into()),
            ("metadataDocumentId", self.metadata_document_id.into()),
            (
                "directGrants",
                drafts(&self.direct_grants, ContainerDirectGrant::draft),
            ),
            (
                "referencedPrincipalHeads",
                drafts(
                    &self.referenced_principal_heads,
                    ReferencedPrincipalHead::draft,
                ),
            ),
            (
                "referencedUserDeviceHeads",
                drafts(
                    &self.referenced_user_device_heads,
                    ReferencedUserDeviceHead::draft,
                ),
            ),
        ])
    }
}

/// The body of `container.grant`.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct GrantBody<'t> {
    /// The key epoch the container stays at.
    pub key: ContainerAccessKeyState<'t>,
    /// The grant the event makes.
    pub grant: ContainerDirectGrant<'t>,
    /// The head of the group granted to, for a grant to a group.
    pub referenced_principal_head: Option<ReferencedPrincipalHead<'t>>,
    /// The head of the user granted to, for a grant to a user.
    pub referenced_user_device_head: Option<ReferencedUserDeviceHead<'t>>,
}

impl<'t> GrantBody<'t> {
    fn normalize(value: JsValue<'t>) -> KeyingResult<Self> {
        let record = assert_exact_keys(
            value,
            &[
                "containerKeyEpochId",
                "containerKeyPublicKey",
                "eventType",
                "grant",
                "referencedPrincipalHead",
                "referencedUserDeviceHead",
            ],
            "container.grant event body",
        )?;
        let grant = ContainerDirectGrant::normalize(record.get("grant"))?;
        let principal_head = record.get("referencedPrincipalHead");
        let referenced_principal_head = if principal_head.is_null() {
            None
        } else {
            Some(normalize_container_grant_principal_head(principal_head)?)
        };
        let user_head = record.get("referencedUserDeviceHead");
        let referenced_user_device_head = if user_head.is_null() {
            None
        } else {
            Some(ReferencedUserDeviceHead::normalize(user_head)?)
        };
        let missing = |message: &str| refuse(KeyingVerificationCode::MissingDependency, message);
        match grant.subject_type {
            ContainerGrantSubjectType::User => {
                if referenced_principal_head.is_some() {
                    return missing(
                        "container.grant user grants must not include a referenced principal head",
                    );
                }
                if referenced_user_device_head.is_none_or(|head| head.user_id != grant.subject_id) {
                    return missing(
                        "container.grant user grants must include the matching referenced user device head",
                    );
                }
            }
            ContainerGrantSubjectType::Group => {
                if referenced_principal_head.is_none_or(|head| head.key().sort_key() != grant.key())
                {
                    return missing(
                        "container.grant managed-principal grants must include the matching referenced principal head",
                    );
                }
                if referenced_user_device_head.is_some() {
                    return missing(
                        "container.grant group grants must not include a referenced user device head",
                    );
                }
            }
        }
        Ok(Self {
            key: key_of(record)?,
            grant,
            referenced_principal_head,
            referenced_user_device_head,
        })
    }

    fn draft(&self) -> Draft<'t> {
        Draft::object([
            ("eventType", AccessEventType::ContainerGrant.as_str().into()),
            (
                "containerKeyEpochId",
                self.key.container_key_epoch_id.into(),
            ),
            (
                "containerKeyPublicKey",
                self.key.container_key_public_key.into(),
            ),
            ("grant", self.grant.draft()),
            (
                "referencedPrincipalHead",
                self.referenced_principal_head
                    .as_ref()
                    .map(ReferencedPrincipalHead::draft)
                    .into(),
            ),
            (
                "referencedUserDeviceHead",
                self.referenced_user_device_head
                    .as_ref()
                    .map(ReferencedUserDeviceHead::draft)
                    .into(),
            ),
        ])
    }
}

/// What a container access event says it does to its container.
#[derive(Debug, Clone, PartialEq)]
pub enum ContainerAccessEventBody<'t> {
    /// `container.create`.
    Create(CreateBody<'t>),
    /// `container.grant`.
    Grant(GrantBody<'t>),
    /// `container.revoke`.
    Revoke(RevokeBody<'t>),
    /// `container.rekey`.
    Rekey(RekeyBody<'t>),
    /// `container.recite`.
    Recite(ReciteBody<'t>),
    /// `container.move`.
    Move(MoveBody<'t>),
}

impl<'t> ContainerAccessEventBody<'t> {
    /// `normalizeContainerAccessEventBody`: the body `value` holds.
    ///
    /// # Errors
    ///
    /// `invalid_shape` for a value that is no object or names no event type,
    /// `invalid_domain` for the type of no container event, then the refusal
    /// of the first field that is not what a body of its type requires, in
    /// the order the TypeScript reads them.
    pub fn normalize(value: JsValue<'t>) -> KeyingResult<Self> {
        let Some(record) = value.as_record() else {
            return refuse(
                KeyingVerificationCode::InvalidShape,
                "container access event body must be a plain object",
            );
        };
        let event_type = read_string(record, "eventType", "container access body")?;
        match event_type.well_formed().and_then(AccessEventType::parse) {
            Some(AccessEventType::ContainerCreate) => {
                CreateBody::normalize(value).map(Self::Create)
            }
            Some(AccessEventType::ContainerGrant) => GrantBody::normalize(value).map(Self::Grant),
            Some(AccessEventType::ContainerRevoke) => {
                RevokeBody::normalize(value).map(Self::Revoke)
            }
            Some(AccessEventType::ContainerRekey) => RekeyBody::normalize(value).map(Self::Rekey),
            Some(AccessEventType::ContainerRecite) => {
                ReciteBody::normalize(value).map(Self::Recite)
            }
            Some(AccessEventType::ContainerMove) => MoveBody::normalize(value).map(Self::Move),
            _ => refuse(
                KeyingVerificationCode::InvalidDomain,
                "container access event body eventType is unsupported",
            ),
        }
    }

    /// The type of event the body is of.
    #[must_use]
    pub const fn event_type(&self) -> AccessEventType {
        match self {
            Self::Create(_) => AccessEventType::ContainerCreate,
            Self::Grant(_) => AccessEventType::ContainerGrant,
            Self::Revoke(_) => AccessEventType::ContainerRevoke,
            Self::Rekey(_) => AccessEventType::ContainerRekey,
            Self::Recite(_) => AccessEventType::ContainerRecite,
            Self::Move(_) => AccessEventType::ContainerMove,
        }
    }

    /// The body as the TypeScript returns it.
    #[must_use]
    pub fn draft(&self) -> Draft<'t> {
        match self {
            Self::Create(body) => body.draft(),
            Self::Grant(body) => body.draft(),
            Self::Revoke(body) => body.draft(),
            Self::Rekey(body) => body.draft(),
            Self::Recite(body) => body.draft(),
            Self::Move(body) => body.draft(),
        }
    }
}
