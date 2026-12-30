//! `verifyContainerAccessManifest` of `@tearleads/crypto`: an event's body,
//! the state it leaves its container in, and the manifest that state derives,
//! held to the hash its caller expects, in one pass.

use super::body::ContainerAccessEventBody;
use super::path::ContainerPath;
use super::state::{ContainerAccessManifestState, DerivedContainerAccessManifest};
use super::transition::{EventEvidence, Transition, derive_state};
use crate::encode_lower_hex;
use crate::keying::container::access::{
    AccessEventEvidence, AccessManifest, AccessManifestCheckpointPath, AccessManifestExpectations,
    Cited, ExpectedAccessObject, ReferencedPrincipalHead, ReferencedPrincipalKey,
    hash_access_manifest, normalize_referenced_principal_head, verify_access_manifest,
};
use crate::keying::container::{
    derive_organization_metadata_container_system_slot,
    derive_organization_roster_profile_container_system_slot,
};
use crate::keying::device::head::ReferencedUserDeviceHead;
use crate::keying::enums::AccessObjectKind;
use crate::keying::principal::policy::PrincipalPolicyDirectory;
use crate::keying::{JsValue, KeyingResult, KeyingVerificationCode, refuse, refuse_error};

/// An event's body, the verified values its verifier is handed, and what its
/// caller holds the outcome to.
#[derive(Debug, Clone, Copy)]
pub struct ContainerAccessManifestInput<'a, 't> {
    /// The verified event's body.
    pub body: JsValue<'t>,
    /// The verified event, as [`EventEvidence::read`] reads it.
    pub event: JsValue<'t>,
    /// `{ manifestHash, state }` of the verified manifest the event follows,
    /// or `null`.
    pub previous_manifest: JsValue<'t>,
    /// The path to the container before the event, as
    /// [`ContainerPath::read`] reads one.
    pub previous_container_path: JsValue<'t>,
    /// The path to the parent a created container names.
    pub parent_container_path: JsValue<'t>,
    /// The path to the parent a moved container moves under.
    pub destination_parent_container_path: JsValue<'t>,
    /// The principals a `container.create` body cites of which the event's
    /// signer is a member, by the principal policies the caller holds.
    pub body_members: &'a [ReferencedPrincipalKey<'a>],
    /// The hash the derived manifest must have.
    pub expected_manifest_hash: Cited<'a>,
    /// The manifest as it was received; `null` or `undefined` for none.
    pub manifest: JsValue<'t>,
    /// The local checkpoint the manifest is held to, if the caller holds it
    /// to one here.
    pub checkpoint: Option<&'a AccessManifestCheckpointPath<'t, 'a>>,
    /// Inline principal policy directory (`{ membershipAt, policies }`), or
    /// `undefined`/`null` when pre-resolved memberships cross instead.
    pub principal_policies: JsValue<'t>,
}

/// What a verified container access event left behind.
#[derive(Debug, Clone, PartialEq)]
pub struct VerifiedContainerAccessManifest<'t> {
    /// The container's state after the event, and the hashes its manifest
    /// commits to.
    pub derived: DerivedContainerAccessManifest<'t>,
    /// The hash of that manifest.
    pub manifest_hash: [u8; 32],
}

/// `assertContainerSystemTopology`: only an organization's metadata and roster
/// profiles containers are independent roots with a system slot; every other
/// slot is a child's.
fn assert_system_topology(
    body: &ContainerAccessEventBody<'_>,
    event: JsValue<'_>,
) -> KeyingResult<()> {
    let ContainerAccessEventBody::Create(body) = body else {
        return Ok(());
    };
    let Some(slot) = body.system_slot else {
        return Ok(());
    };
    let Some(organization_id) = event
        .as_record()
        .and_then(|record| record.get("event").as_record())
        .map(|inner| inner.get("organizationId"))
        .and_then(JsValue::well_formed_str)
    else {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            "container system slot requires a valid event organizationId",
        );
    };
    let metadata_slot = derive_organization_metadata_container_system_slot(organization_id)?;
    let roster_slot = derive_organization_roster_profile_container_system_slot(organization_id)?;
    let is_independent_root_slot = slot == metadata_slot || slot == roster_slot;
    let is_root = body.parent_container_id.is_none();
    if is_independent_root_slot && !is_root {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            if slot == metadata_slot {
                "organization metadata must be an independent root"
            } else {
                "organization roster profiles must be an independent root"
            },
        );
    }
    if !is_independent_root_slot && is_root {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            "root containers cannot have a system slot",
        );
    }
    Ok(())
}

/// The heads of the state before an event, read as the state's verifier wrote
/// them. A state no verifier wrote is refused by the head it could not have
/// written.
fn previous_heads<'t, T>(
    previous_manifest: JsValue<'t>,
    key: &str,
    normalize: impl Fn(JsValue<'t>) -> KeyingResult<T>,
) -> KeyingResult<Vec<T>> {
    let Some(state) = previous_manifest
        .as_record()
        .and_then(|manifest| manifest.get("state").as_record())
    else {
        return Ok(Vec::new());
    };
    let heads = state.get(key);
    if heads.is_null() || heads.is_undefined() {
        return Ok(Vec::new());
    }
    let Some(heads) = heads.as_array() else {
        return refuse_error("previous container state holds a list that is none");
    };
    heads.iter().map(normalize).collect()
}

/// `assertContainerPrincipalReferencesProgress`: a container never cites a
/// principal at an older state than it did, nor at another state of the same
/// version.
fn assert_principal_references_progress(
    previous: &[ReferencedPrincipalHead<'_>],
    next: &[ReferencedPrincipalHead<'_>],
) -> KeyingResult<()> {
    for head in next {
        // The last head of a principal is the one a `Map` keeps.
        let Some(prior) = previous
            .iter()
            .rev()
            .find(|prior| prior.key() == head.key())
        else {
            continue;
        };
        if head.version < prior.version || head.key_epoch < prior.key_epoch {
            return refuse(
                KeyingVerificationCode::Rollback,
                "Container principal reference regresses below its signed predecessor",
            );
        }
        #[expect(
            clippy::float_cmp,
            reason = "JavaScript compares these numbers exactly"
        )]
        let conflicts = head.version == prior.version
            && (head.state_hash != prior.state_hash
                || head.key_epoch != prior.key_epoch
                || head.key_fingerprint != prior.key_fingerprint);
        if conflicts {
            return refuse(
                KeyingVerificationCode::Equivocation,
                "Container principal reference conflicts at the same version",
            );
        }
    }
    Ok(())
}

/// `assertContainerUserDeviceReferencesProgress`: a container never cites a
/// user at an older key epoch than it did, nor two keys for one state or one
/// key epoch.
fn assert_user_device_references_progress(
    previous: &[ReferencedUserDeviceHead<'_>],
    next: &[ReferencedUserDeviceHead<'_>],
) -> KeyingResult<()> {
    for head in next {
        let Some(prior) = previous
            .iter()
            .rev()
            .find(|prior| prior.user_id == head.user_id)
        else {
            continue;
        };
        if head.user_key_epoch < prior.user_key_epoch {
            return refuse(
                KeyingVerificationCode::Rollback,
                "Container user device reference regresses below its signed predecessor",
            );
        }
        #[expect(
            clippy::float_cmp,
            reason = "JavaScript compares these numbers exactly"
        )]
        let same_epoch = head.user_key_epoch == prior.user_key_epoch;
        let same_key = head.key_fingerprint == prior.key_fingerprint;
        if head.user_device_state_hash == prior.user_device_state_hash && !(same_epoch && same_key)
        {
            return refuse(
                KeyingVerificationCode::Equivocation,
                "Container user device reference conflicts at the same state hash",
            );
        }
        if same_epoch && !same_key {
            return refuse(
                KeyingVerificationCode::Equivocation,
                "Container user device reference conflicts at the same key epoch",
            );
        }
    }
    Ok(())
}

/// A value of evidence as an access manifest's verifier compares it.
fn cited(value: JsValue<'_>) -> Cited<'_> {
    if value.is_null() {
        return Cited::Null;
    }
    value.well_formed_str().map_or(Cited::Other, Cited::Text)
}

/// `verifyContainerAccessManifest`: reads the event's body, derives the state
/// the event leaves its container in, and holds the manifest of that state to
/// the hash the caller expects, to the event, and to the local checkpoint.
///
/// # Errors
///
/// The first refusal the TypeScript gives, in its order: the body's; the
/// event's standing against the manifest and the paths it is handed; the
/// state's; a cited head that regresses; `hash_mismatch` unless the derived
/// manifest has the expected hash; then what `verify_access_manifest` refuses
/// of the manifest as it was received, or of the derived one.
pub fn verify_container_access_manifest<'t>(
    input: &ContainerAccessManifestInput<'_, 't>,
) -> KeyingResult<VerifiedContainerAccessManifest<'t>> {
    let body = ContainerAccessEventBody::normalize(input.body)?;
    assert_system_topology(&body, input.event)?;
    let event = EventEvidence::read(input.event)?;
    let principal_policies = PrincipalPolicyDirectory::read(input.principal_policies)?;
    let state = derive_state(&Transition {
        body: &body,
        event: &event,
        previous_manifest: input.previous_manifest,
        previous_container_path: &ContainerPath::read(input.previous_container_path)?,
        parent_container_path: &ContainerPath::read(input.parent_container_path)?,
        destination_parent_container_path: &ContainerPath::read(
            input.destination_parent_container_path,
        )?,
        body_members: input.body_members,
        principal_policies: principal_policies.as_ref(),
    })?;
    assert_principal_references_progress(
        &previous_heads(
            input.previous_manifest,
            "referencedPrincipalHeads",
            normalize_referenced_principal_head,
        )?,
        &state.referenced_principal_heads,
    )?;
    assert_user_device_references_progress(
        &previous_heads(
            input.previous_manifest,
            "referencedUserDeviceHeads",
            ReferencedUserDeviceHead::normalize,
        )?,
        &state.referenced_user_device_heads,
    )?;
    let derived = state.derive()?;
    let manifest_hash = verify_derived(input, &event, &derived)?;
    Ok(VerifiedContainerAccessManifest {
        derived,
        manifest_hash,
    })
}

/// Holds the manifest a state derives to what its caller expects, and
/// returns its hash.
fn verify_derived(
    input: &ContainerAccessManifestInput<'_, '_>,
    event: &EventEvidence<'_>,
    derived: &DerivedContainerAccessManifest<'_>,
) -> KeyingResult<[u8; 32]> {
    let state: &ContainerAccessManifestState<'_> = &derived.state;
    let hashed = hash_access_manifest(derived.manifest(), None)?;
    let manifest_hash = hashed.manifest_hash;
    if !input
        .expected_manifest_hash
        .is(encode_lower_hex(&manifest_hash).as_str())
    {
        return refuse(
            KeyingVerificationCode::HashMismatch,
            "container access manifest hash does not match derived state",
        );
    }
    let expectations = AccessManifestExpectations {
        expected_manifest_hash: input.expected_manifest_hash,
        event: AccessEventEvidence {
            event_hash: cited(event.event_hash),
            object_kind: cited(event.object_kind),
            object_id: cited(event.object_id),
            organization_id: cited(event.organization_id),
            previous_manifest_hash: cited(event.previous_manifest_hash),
        },
        expected_object: Some(ExpectedAccessObject {
            object_kind: Cited::Text(AccessObjectKind::Container.as_str()),
            object_id: Cited::Text(state.container_id.as_str()),
        }),
        expected_previous_manifest_hash: Some(Cited::nullable(state.previous_manifest_hash)),
    };
    if input.manifest.is_null() || input.manifest.is_undefined() {
        verify_access_manifest(&hashed, &expectations, input.checkpoint)?;
    } else {
        let received = hash_access_manifest(AccessManifest::normalize(input.manifest)?, None)?;
        verify_access_manifest(&received, &expectations, input.checkpoint)?;
    }
    Ok(manifest_hash)
}
