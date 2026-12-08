//! The state an event leaves a container in:
//! `deriveContainerAccessManifestStateFromEvent` of `@tearleads/crypto`, for
//! `container.create` and for what every later event checks first. What each
//! later event then does is in [`change`](super::change).

use super::body::{ContainerAccessEventBody, CreateBody};
use super::change;
use super::grant::container_access_level_rank;
use super::js::{Operand, is_text, property};
use super::path::{
    ContainerPath, require_container_path_current_parent, require_container_path_last,
    require_container_path_user_access,
};
use super::state::{ContainerAccessManifestState, KeySource, Source, StateSource};
use crate::keying::container::access::ReferencedPrincipalKey;
use crate::keying::enums::{AccessObjectKind, ContainerAccessLevel, ContainerGrantSubjectType};
use crate::keying::principal::policy::{PolicyHeadValue, PrincipalPolicyDirectory};
use crate::keying::{
    JsRecord, JsType, JsValue, KeyingResult, KeyingVerificationCode, refuse, refuse_error,
};

/// What a container access verifier reads of the verified event it follows:
/// evidence `@tearleads/crypto` wrote as `{ eventHash, event }`.
#[derive(Debug, Clone, Copy)]
pub struct EventEvidence<'t> {
    /// The event's hash.
    pub event_hash: JsValue<'t>,
    /// The kind of object the event is about.
    pub object_kind: JsValue<'t>,
    /// What the event does.
    pub event_type: JsValue<'t>,
    /// The object.
    pub object_id: JsValue<'t>,
    /// The organization the object belongs to.
    pub organization_id: JsValue<'t>,
    /// The manifest the event follows.
    pub previous_manifest_hash: JsValue<'t>,
    /// The user who signed the event.
    pub signer_user_id: JsValue<'t>,
    /// The manifests the event says it depends on.
    pub dependency_manifest_hashes: JsValue<'t>,
}

impl<'t> EventEvidence<'t> {
    /// Reads an event's evidence.
    ///
    /// # Errors
    ///
    /// A plain error for evidence that is not an event's.
    pub fn read(value: JsValue<'t>) -> KeyingResult<Self> {
        const EVIDENCE: &str = "event evidence";
        let event = property(value, "event", EVIDENCE)?;
        let of = |key| property(event, key, EVIDENCE);
        Ok(Self {
            event_hash: property(value, "eventHash", EVIDENCE)?,
            object_kind: of("objectKind")?,
            event_type: of("eventType")?,
            object_id: of("objectId")?,
            organization_id: of("organizationId")?,
            previous_manifest_hash: of("previousManifestHash")?,
            signer_user_id: of("signerUserId")?,
            dependency_manifest_hashes: of("dependencyManifestHashes")?,
        })
    }
}

/// An event's body and the verified values its verifier is handed.
#[derive(Debug, Clone, Copy)]
pub(super) struct Transition<'a, 't> {
    pub(super) body: &'a ContainerAccessEventBody<'t>,
    pub(super) event: &'a EventEvidence<'t>,
    /// `{ manifestHash, state }` of the manifest the event follows, or `null`.
    pub(super) previous_manifest: JsValue<'t>,
    pub(super) previous_container_path: &'a ContainerPath<'t>,
    pub(super) parent_container_path: &'a ContainerPath<'t>,
    pub(super) destination_parent_container_path: &'a ContainerPath<'t>,
    /// The principals a create body cites of which the signer is a member.
    pub(super) body_members: &'a [ReferencedPrincipalKey<'a>],
    /// Inline principal policy directory for reference & membership evaluation.
    pub(super) principal_policies: Option<&'a PrincipalPolicyDirectory<'t>>,
}

/// The manifest an event follows.
#[derive(Debug, Clone, Copy)]
pub(super) struct Previous<'t> {
    pub(super) manifest_hash: JsValue<'t>,
    pub(super) state: JsRecord<'t>,
}

impl<'t> Previous<'t> {
    /// `previousState.epoch + 1`, as JavaScript adds them. A value that does
    /// not add up to a number is not a number here either, and is refused as
    /// one where the state is read.
    fn next_epoch(self) -> f64 {
        match self.state.get("epoch").classify() {
            JsType::Number(epoch) => epoch + 1.0,
            JsType::Null | JsType::Bool(false) => 1.0,
            JsType::Bool(true) => 2.0,
            _ => f64::NAN,
        }
    }

    /// The fields an event carries over from the state before it, each still
    /// to be read, with `rest` for what the event decides.
    pub(super) fn next_state(
        self,
        event: &EventEvidence<'t>,
        rest: change::Decided<'t>,
    ) -> StateSource<'t> {
        let state = self.state;
        StateSource {
            version_of: None,
            container_id: state.get("containerId"),
            organization_id: state.get("organizationId"),
            epoch: Source::Ready(self.next_epoch()),
            previous_manifest_hash: Source::Raw(self.manifest_hash),
            event_hash: event.event_hash,
            parent_container_id: rest
                .parent_container_id
                .unwrap_or_else(|| Source::Raw(state.get("parentContainerId"))),
            parent_manifest_hash: rest
                .parent_manifest_hash
                .unwrap_or_else(|| Source::Raw(state.get("parentManifestHash"))),
            metadata_document_id: Source::Raw(state.get("metadataDocumentId")),
            system_slot: Source::Raw(state.get("systemSlot")),
            key: KeySource::Ready(rest.key),
            direct_grants: rest.direct_grants,
            referenced_principal_heads: rest.referenced_principal_heads,
            referenced_user_device_heads: rest.referenced_user_device_heads,
        }
    }
}

fn require_root_create_signer_admin(
    input: &Transition<'_, '_>,
    body: &CreateBody<'_>,
) -> KeyingResult<()> {
    if !input.parent_container_path.entries().is_empty() {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            "root container.create must not include a parent path",
        );
    }
    let signer = Operand::from(input.event.signer_user_id);
    let reaches_signer = |grant: &&super::grant::ContainerDirectGrant<'_>| match grant.subject_type
    {
        ContainerGrantSubjectType::User => signer.is(grant.subject_id),
        ContainerGrantSubjectType::Group => body
            .referenced_principal_heads
            .iter()
            .find(|head| {
                head.principal_type.as_str() == grant.subject_type.as_str()
                    && head.principal_id == grant.subject_id
            })
            .is_some_and(|head| {
                if let Some(policies) = input.principal_policies {
                    let ref_head = PolicyHeadValue {
                        principal_type: head.principal_type.as_str(),
                        principal_id: head.principal_id,
                        version: head.version,
                        key_epoch: head.key_epoch,
                        state_hash: head.state_hash,
                        key_fingerprint: head.key_fingerprint,
                    };
                    policies.is_referenced_head_member(&ref_head, input.event.signer_user_id)
                } else {
                    input.body_members.contains(&head.key())
                }
            }),
    };
    let admin = container_access_level_rank(ContainerAccessLevel::Admin);
    let is_admin = body
        .direct_grants
        .iter()
        .filter(|grant| container_access_level_rank(grant.access_level) >= admin)
        .any(|grant| reaches_signer(&grant));
    if !is_admin {
        return refuse(
            KeyingVerificationCode::Unauthorized,
            "root container.create signer must grant themselves admin access",
        );
    }
    Ok(())
}

fn derive_create<'t>(
    input: &Transition<'_, 't>,
    body: &CreateBody<'t>,
) -> KeyingResult<ContainerAccessManifestState<'t>> {
    let event = input.event;
    let previous = input.previous_manifest;
    if !(previous.is_null() || previous.is_undefined()) || !event.previous_manifest_hash.is_null() {
        return refuse(
            KeyingVerificationCode::StalePredecessor,
            "container.create must not have a previous manifest",
        );
    }
    if body.parent_container_id.is_none() && body.parent_manifest_hash.is_none() {
        require_root_create_signer_admin(input, body)?;
    } else {
        let path = input.parent_container_path.entries();
        if body.system_slot.is_some() {
            let [parent] = path else {
                return refuse(
                    KeyingVerificationCode::InvalidShape,
                    "system container parent must be a root",
                );
            };
            if !parent.parent_container_id.is_null() {
                return refuse(
                    KeyingVerificationCode::InvalidShape,
                    "system container parent must be a root",
                );
            }
            if !parent.system_slot.is_null() {
                return refuse(
                    KeyingVerificationCode::InvalidShape,
                    "system container parent must be a data root",
                );
            }
        }
        require_container_path_current_parent(
            path,
            event.organization_id,
            body.parent_container_id.into(),
            body.parent_manifest_hash.into(),
            "container.create",
        )?;
        let minimum = if body.system_slot.is_none() {
            ContainerAccessLevel::Write
        } else {
            ContainerAccessLevel::Admin
        };
        require_container_path_user_access(
            path,
            "container.create",
            minimum,
            event.signer_user_id,
            input.principal_policies,
        )?;
    }
    ContainerAccessManifestState::read(StateSource {
        version_of: None,
        container_id: event.object_id,
        organization_id: event.organization_id,
        epoch: Source::Ready(1.0),
        previous_manifest_hash: Source::Ready(None),
        event_hash: event.event_hash,
        parent_container_id: Source::Ready(body.parent_container_id),
        parent_manifest_hash: Source::Ready(body.parent_manifest_hash),
        metadata_document_id: Source::Ready(body.metadata_document_id),
        system_slot: Source::Ready(body.system_slot),
        key: KeySource::Ready(body.key),
        direct_grants: Source::Ready(body.direct_grants.clone()),
        referenced_principal_heads: Source::Ready(body.referenced_principal_heads.clone()),
        referenced_user_device_heads: Source::Ready(body.referenced_user_device_heads.clone()),
    })
}

/// `preparePreviousContainerAccessTransition`: the manifest an event follows,
/// which the event must name and the container's path must end at.
fn previous_of<'t>(input: &Transition<'_, 't>) -> KeyingResult<Previous<'t>> {
    const EVIDENCE: &str = "previous manifest evidence";
    if !input.previous_manifest.is_truthy() {
        return refuse(
            KeyingVerificationCode::MissingDependency,
            format!(
                "{} requires the previous container manifest",
                input.body.event_type().as_str()
            ),
        );
    }
    let manifest_hash = property(input.previous_manifest, "manifestHash", EVIDENCE)?;
    let Some(state) = property(input.previous_manifest, "state", EVIDENCE)?.as_record() else {
        return refuse_error("previous manifest evidence has no state");
    };
    if !Operand::from(input.event.previous_manifest_hash).is(manifest_hash) {
        return refuse(
            KeyingVerificationCode::StalePredecessor,
            "container access event previous manifest mismatch",
        );
    }
    let last = require_container_path_last(
        input.previous_container_path.entries(),
        "previous container",
    )?;
    if !Operand::from(last.manifest_hash).is(manifest_hash) {
        return refuse(
            KeyingVerificationCode::MissingDependency,
            "previous container path does not end at the expected manifest",
        );
    }
    Ok(Previous {
        manifest_hash,
        state,
    })
}

/// `deriveContainerAccessManifestStateFromEvent`: the state the event leaves
/// its container in.
pub(super) fn derive_state<'t>(
    input: &Transition<'_, 't>,
) -> KeyingResult<ContainerAccessManifestState<'t>> {
    if !is_text(
        input.event.object_kind,
        AccessObjectKind::Container.as_str(),
    ) {
        return refuse(
            KeyingVerificationCode::ObjectMismatch,
            "container access event must target a container",
        );
    }
    if !is_text(input.event.event_type, input.body.event_type().as_str()) {
        return refuse(
            KeyingVerificationCode::InvalidDomain,
            "container access event body type does not match event type",
        );
    }
    if let ContainerAccessEventBody::Create(body) = input.body {
        return derive_create(input, body);
    }
    let previous = previous_of(input)?;
    let decided = match input.body {
        ContainerAccessEventBody::Grant(body) => {
            change::unrotated(input, previous, body.key, Some(body))?
        }
        ContainerAccessEventBody::Recite(body) => {
            change::unrotated(input, previous, body.key, None)?
        }
        ContainerAccessEventBody::Revoke(body) => change::revoke(input, previous, body)?,
        ContainerAccessEventBody::Rekey(body) => change::rekey(input, previous, body)?,
        ContainerAccessEventBody::Move(body) => change::moved(input, previous, body)?,
        ContainerAccessEventBody::Create(_) => {
            return refuse_error("a create follows no manifest");
        }
    };
    ContainerAccessManifestState::read(previous.next_state(input.event, decided))
}
