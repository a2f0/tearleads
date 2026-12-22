//! Container deletions. An empty container is deleted by an event that an
//! admin signs, which names the whole path that makes the signer one. That the
//! container is empty is for the server to check: no signature shows it.
//!
//! The event leaves no manifest behind, so it is not one of
//! [`ContainerAccessEventBody`](super::ContainerAccessEventBody).

use super::js::{Operand, is_text, property};
use super::terminal::{AUTHORIZING_PATH, TerminalEvent};
use super::{ContainerPath, EventEvidence};
use crate::keying::enums::{AccessEventType, AccessObjectKind};
use crate::keying::principal::policy::PrincipalPolicyDirectory;
use crate::keying::reader::assert_exact_keys;
use crate::keying::{Draft, JsValue, KeyingResult, KeyingVerificationCode, refuse};

const EVENT: TerminalEvent = TerminalEvent::CONTAINER_DELETE;

/// The body of a `container.delete` event.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContainerDeleteAccessEventBody<'t> {
    /// The manifests of the path that authorizes the signer, root first. The
    /// last is the container's own.
    pub authorizing_container_manifest_hashes: Vec<&'t str>,
}

impl<'t> ContainerDeleteAccessEventBody<'t> {
    /// The body `value` holds.
    ///
    /// # Errors
    ///
    /// The refusal of the object's keys, then its path, then its event type.
    pub fn normalize(value: JsValue<'t>) -> KeyingResult<Self> {
        let keys = [AUTHORIZING_PATH, "eventType"];
        let record = assert_exact_keys(value, &keys, "container.delete event body")?;
        Ok(Self {
            authorizing_container_manifest_hashes: EVENT.read_path(record)?,
        })
    }

    /// The body as the serializer takes it.
    #[must_use]
    pub fn draft(&self) -> Draft<'t> {
        let hashes = self.authorizing_container_manifest_hashes.clone();
        Draft::object([
            (AUTHORIZING_PATH, hashes.into()),
            (
                "eventType",
                AccessEventType::ContainerDelete.as_str().into(),
            ),
        ])
    }
}

/// Holds a verified `container.delete` event to the container the caller
/// expects and to the path that makes its signer an admin of it.
///
/// `evidence` is `{ event, authorizingContainerPath, expectedContainerId,
/// principalPolicies }`: the verified event as [`EventEvidence::read`] reads
/// it, and the path as [`ContainerPath::read`] reads it, with its group grants
/// read as of the states it cites.
///
/// Whether the path is current, or older than what the caller has verified, is
/// not decided here.
///
/// # Errors
///
/// The first refusal of the body, the event's identity, what it cites, the
/// path, the container, and the signer. A root container and one with a system
/// slot are refused as `invalid_domain`.
pub fn verify_container_delete_event<'t>(
    body: JsValue<'t>,
    evidence: JsValue<'t>,
) -> KeyingResult<()> {
    let body = ContainerDeleteAccessEventBody::normalize(body)?;
    let hashes = &body.authorizing_container_manifest_hashes;
    let of = |key| property(evidence, key, "container delete evidence");
    let event = EventEvidence::read(of("event")?)?;
    if !is_text(event.event_type, AccessEventType::ContainerDelete.as_str())
        || !is_text(event.object_kind, AccessObjectKind::Container.as_str())
    {
        return invalid("container delete event must target a container");
    }
    if !Operand::from(event.object_id).is(of("expectedContainerId")?) {
        return mismatch("container delete event targets the wrong container");
    }
    if !hashes
        .last()
        .is_some_and(|last| is_text(event.previous_manifest_hash, last))
    {
        return refuse(
            KeyingVerificationCode::StalePredecessor,
            "container delete event does not follow the last manifest of its path",
        );
    }
    EVENT.assert_binds(&event, hashes)?;
    let path = ContainerPath::read(of("authorizingContainerPath")?)?;
    let container = EVENT.require_path(&path, hashes, event.organization_id)?;
    if !Operand::from(container.container_id).is(event.object_id) {
        return mismatch("container delete authorization path does not end at the container");
    }
    if container.parent_container_id.is_null() {
        return invalid("a root container cannot be deleted");
    }
    if !container.system_slot.is_null() {
        return invalid("a container with a system slot cannot be deleted");
    }
    let principal_policies = PrincipalPolicyDirectory::read(of("principalPolicies")?)?;
    EVENT.require_admin(&event, &path, principal_policies.as_ref())
}

fn invalid<T>(message: &str) -> KeyingResult<T> {
    refuse(KeyingVerificationCode::InvalidDomain, message)
}

fn mismatch<T>(message: &str) -> KeyingResult<T> {
    refuse(KeyingVerificationCode::ObjectMismatch, message)
}
