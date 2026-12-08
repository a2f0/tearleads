//! `verifyDocumentLinkSetManifest` and `verifyDocumentLinkSetSnapshot` of
//! `@tearleads/crypto`: an event's body, the state it leaves a document's
//! link set in, and the manifest that state derives, held to the hash its
//! caller expects, in one pass.

use super::body::DocumentAccessEventBody;
use super::evidence::{AuthorizingPaths, LinkSetEvidence, property};
use super::link_set::{
    DerivedDocumentLinkSetManifest, DocumentLinkSetManifestState, Epoch, Linked, StateSource,
};
use super::rewrap::assert_document_blob_rewrap_scope;
use super::scope::{
    CitationScope, PathReader, SignedContainer, assert_document_citation_scope,
    require_any_document_linked_container_write_access,
    require_document_container_path_write_access,
};
use crate::encode_lower_hex;
use crate::keying::container::access::{
    AccessEventEvidence, AccessManifest, AccessManifestCheckpointPath, AccessManifestExpectations,
    Cited, ExpectedAccessObject, hash_access_manifest, verify_access_manifest,
};
use crate::keying::container::grants::{ContainerPath, EventEvidence};
use crate::keying::document::js::{Held, ValueSet, is_str, is_string, strictly_equal};
use crate::keying::enums::{AccessEventType, AccessObjectKind};
use crate::keying::principal::policy::PrincipalPolicyDirectory;
use crate::keying::{JsType, JsValue, KeyingResult, KeyingVerificationCode, refuse};

/// The manifest a link-set event's verifier was handed beside the event.
#[derive(Debug, Clone, Copy)]
pub enum ReceivedManifest<'t> {
    /// The manifest as it was received; `null` or `undefined` for none, in
    /// which case the derived manifest is the one verified.
    Whole(JsValue<'t>),
    /// One too long to cross with the event: its caller verifies it after
    /// this call, so the derived manifest is held to its hash and no more.
    Apart,
}

/// An event's body, the verified values its verifier is handed, and what its
/// caller holds the outcome to.
#[derive(Debug, Clone, Copy)]
pub struct DocumentLinkSetManifestInput<'a, 't> {
    /// The verified event's body.
    pub body: JsValue<'t>,
    /// `{ event, previousManifest, targetContainerPath, historical }`: the
    /// verified event as
    /// [`EventEvidence::read`] reads it, the verified link set the event
    /// follows as [`LinkSetEvidence::read`] reads it (or a value that is not
    /// truthy), the path to the container the body names, the paths to the
    /// containers the document is in, and whether those are read as of the
    /// states they cite.
    pub evidence: JsValue<'t>,
    /// The paths to the containers the document is in, as
    /// [`AuthorizingPaths::read`] reads them; `undefined` for none.
    pub paths: JsValue<'t>,
    /// The hashes of those paths' manifests, where they cross apart;
    /// `undefined` otherwise.
    pub path_hashes: JsValue<'t>,
    /// The hash the derived manifest must have.
    pub expected_manifest_hash: Cited<'a>,
    /// The manifest as it was received.
    pub manifest: ReceivedManifest<'t>,
    /// The local checkpoint the manifest is held to, if the caller holds it
    /// to one here.
    pub checkpoint: Option<&'a AccessManifestCheckpointPath<'t, 'a>>,
}

/// What a verified link-set event left behind.
#[derive(Debug, Clone, PartialEq)]
pub struct VerifiedDocumentLinkSetManifest<'t> {
    /// The link set's state after the event, and the hashes its manifest
    /// commits to.
    pub derived: DerivedDocumentLinkSetManifest<'t>,
    /// The hash of that manifest.
    pub manifest_hash: [u8; 32],
}

/// An event's body beside everything its verifier is handed, read.
struct Transition<'a, 't> {
    body: &'a DocumentAccessEventBody<'t>,
    event: &'a EventEvidence<'t>,
    target_path: &'a ContainerPath<'t>,
    paths: &'a AuthorizingPaths<'t>,
    target_policies: Option<&'a PrincipalPolicyDirectory<'t>>,
    reader: PathReader<'t>,
}

impl<'t> Transition<'_, 't> {
    fn label(&self) -> &'static str {
        self.body.event_type.as_str()
    }

    /// `assertDocumentLinkSetCitationScope`, for a document linked into
    /// `linked` once the event's own target is set aside.
    fn assert_citation_scope(&self, linked: &ValueSet<'t>) -> KeyingResult<()> {
        assert_document_citation_scope(&CitationScope {
            label: self.label(),
            dependency_manifest_hashes: Some(self.event.dependency_manifest_hashes),
            additional_dependency_hash: None,
            linked_container_ids: linked,
            leaf_manifest_hashes: None,
            organization_id: self.event.organization_id.into(),
            paths: self.paths,
            target_path: self.target_path.entries(),
        })
    }

    /// The path to the container the body names allows the signer to write.
    fn require_target_access(&self, what: &str, organization_id: Held<'t>) -> KeyingResult<()> {
        require_document_container_path_write_access(
            self.target_path.entries(),
            what,
            &SignedContainer {
                container_id: self.body.container_id.into(),
                manifest_hash: self.body.container_manifest_hash,
                organization_id,
            },
            self.event.dependency_manifest_hashes,
            self.reader.user_id,
            self.target_policies
                .or_else(|| self.paths.principal_policies()),
        )
    }

    /// A path to one of `linked` allows the signer to write.
    fn require_linked_access(
        &self,
        what: &str,
        linked: &ValueSet<'t>,
        organization_id: Held<'t>,
    ) -> KeyingResult<()> {
        require_any_document_linked_container_write_access(
            what,
            linked,
            organization_id,
            self.paths,
            self.event.dependency_manifest_hashes,
            self.reader,
        )
    }

    /// `deriveInitialDocumentLinkSetManifestState`.
    fn initial(&self) -> KeyingResult<StateSource<'t>> {
        let (body, event) = (self.body, self.event);
        if !body.blob_rewraps.is_empty() {
            return refuse(
                KeyingVerificationCode::InvalidShape,
                "initial document.link cannot rewrap attachments",
            );
        }
        if !event.previous_manifest_hash.is_null() {
            return refuse(
                KeyingVerificationCode::StalePredecessor,
                "initial document.link must not have a previous manifest",
            );
        }
        self.assert_citation_scope(&ValueSet::default())?;
        self.require_target_access("document.link target", event.organization_id.into())?;
        Ok(StateSource {
            document_id: event.object_id,
            organization_id: event.organization_id,
            epoch: Epoch::Computed(1.0),
            previous_manifest_hash: event.previous_manifest_hash,
            event_hash: event.event_hash,
            linked_container_ids: Some(vec![Linked::Read(body.container_id)]),
        })
    }

    /// The state after an event that follows `previous`.
    fn following(&self, previous: &LinkSetEvidence<'t>) -> KeyingResult<StateSource<'t>> {
        let (body, event) = (self.body, self.event);
        if !strictly_equal(event.previous_manifest_hash, previous.manifest_hash) {
            return refuse(
                KeyingVerificationCode::StalePredecessor,
                "document access event previous manifest does not match supplied previous manifest",
            );
        }
        if !strictly_equal(previous.document_id, event.object_id)
            || !strictly_equal(previous.organization_id, event.organization_id)
        {
            return refuse(
                KeyingVerificationCode::ObjectMismatch,
                "document access previous manifest targets the wrong document",
            );
        }
        let linked = previous.linked()?;
        let unlinks = body.event_type == AccessEventType::DocumentUnlink;
        let is_target = |id: &JsValue<'t>| is_string(*id, body.container_id);
        let remaining = || linked.iter().filter(|id| !is_target(id));
        let was_linked = linked.iter().any(|id| is_target(&id));
        let previous_ids = ValueSet::of_array(linked);
        let remaining_ids = ValueSet::of(remaining().map(Held::from));
        self.assert_citation_scope(if unlinks {
            &remaining_ids
        } else {
            &previous_ids
        })?;
        let organization_id = Held::from(previous.organization_id);
        let next = if unlinks {
            self.unlink(
                was_linked,
                &remaining_ids,
                remaining().count(),
                organization_id,
            )?;
            remaining().map(Linked::Raw).collect()
        } else {
            if was_linked {
                return refuse(
                    KeyingVerificationCode::DuplicateEntry,
                    "document.link target container is already linked",
                );
            }
            self.require_linked_access(
                "document.link existing access",
                &previous_ids,
                organization_id,
            )?;
            self.require_target_access("document.link target", organization_id)?;
            linked
                .iter()
                .map(Linked::Raw)
                .chain([Linked::Read(body.container_id)])
                .collect()
        };
        Ok(StateSource {
            document_id: previous.document_id,
            organization_id: previous.organization_id,
            epoch: Epoch::Computed(next_epoch(previous.epoch)),
            previous_manifest_hash: previous.manifest_hash,
            event_hash: event.event_hash,
            linked_container_ids: Some(next),
        })
    }

    /// `deriveDocumentUnlinkManifestState`, up to the state it builds.
    fn unlink(
        &self,
        was_linked: bool,
        remaining: &ValueSet<'t>,
        remaining_count: usize,
        organization_id: Held<'t>,
    ) -> KeyingResult<()> {
        if !was_linked {
            return refuse(
                KeyingVerificationCode::MissingDependency,
                "document.unlink target container is not linked",
            );
        }
        if remaining_count == 0 {
            return refuse(
                KeyingVerificationCode::MissingDependency,
                "document.unlink must leave at least one linked container",
            );
        }
        self.require_target_access("document.unlink target", organization_id)?;
        self.require_linked_access(
            "document.unlink remaining access",
            remaining,
            organization_id,
        )
    }
}

/// `previousState.epoch + 1`, as JavaScript adds them. A value that does not
/// add up to a number is not a number here either, and is refused as one
/// where the state is read.
fn next_epoch(epoch: JsValue<'_>) -> f64 {
    match epoch.classify() {
        JsType::Number(epoch) => epoch + 1.0,
        JsType::Null | JsType::Bool(false) => 1.0,
        JsType::Bool(true) => 2.0,
        _ => f64::NAN,
    }
}

/// A value of evidence as an access manifest's verifier compares it.
fn cited(value: JsValue<'_>) -> Cited<'_> {
    if value.is_null() {
        return Cited::Null;
    }
    value.well_formed_str().map_or(Cited::Other, Cited::Text)
}

/// `deriveDocumentLinkSetManifestStateFromEvent`, then the scope of the
/// body's rewraps: the state an event leaves a document's link set in.
fn derive_state<'t>(
    body: &DocumentAccessEventBody<'t>,
    event: &EventEvidence<'t>,
    evidence: JsValue<'t>,
    paths: JsValue<'t>,
    path_hashes: JsValue<'t>,
) -> KeyingResult<DocumentLinkSetManifestState<'t>> {
    if !is_str(event.object_kind, AccessObjectKind::Document.as_str()) {
        return refuse(
            KeyingVerificationCode::ObjectMismatch,
            "document access event must target a document",
        );
    }
    if !is_str(event.event_type, body.event_type.as_str()) {
        return refuse(
            KeyingVerificationCode::InvalidDomain,
            "document access event body type does not match event type",
        );
    }
    let target_path = ContainerPath::read(property(evidence, "targetContainerPath")?)?;
    let target_policies = PrincipalPolicyDirectory::read(property(evidence, "principalPolicies")?)?;
    let paths = AuthorizingPaths::read(paths, path_hashes)?;
    let transition = Transition {
        body,
        event,
        target_path: &target_path,
        paths: &paths,
        target_policies: target_policies.as_ref(),
        reader: PathReader {
            user_id: event.signer_user_id,
            historical: matches!(
                property(evidence, "historical")?.classify(),
                JsType::Bool(true)
            ),
        },
    };
    let previous = property(evidence, "previousManifest")?;
    let source = if previous.is_truthy() {
        transition.following(&LinkSetEvidence::read(previous)?)?
    } else if body.event_type == AccessEventType::DocumentLink {
        transition.initial()?
    } else {
        return refuse(
            KeyingVerificationCode::MissingDependency,
            "document.unlink requires the previous document link-set manifest",
        );
    };
    let state = DocumentLinkSetManifestState::from_source(source)?;
    assert_document_blob_rewrap_scope(
        &body.blob_rewraps,
        state.document_id.into(),
        &ValueSet::of(state.linked_container_ids.iter().map(|id| Held::from(*id))),
        state.linked_container_ids.len(),
    )?;
    Ok(state)
}

/// `verifyDocumentLinkSetManifest`: reads the event's body, derives the
/// state the event leaves the document's link set in, and holds the manifest
/// of that state to the hash the caller expects, to the event, and to the
/// local checkpoint.
///
/// # Errors
///
/// The first refusal the TypeScript gives, in its order: the body's; the
/// event's standing against the link set and the paths it is handed; the
/// state's; the rewraps' scope; `hash_mismatch` unless the derived manifest
/// has the expected hash; then what `verify_access_manifest` refuses of the
/// manifest as it was received, or of the derived one.
pub fn verify_document_link_set_manifest<'t>(
    input: &DocumentLinkSetManifestInput<'_, 't>,
) -> KeyingResult<VerifiedDocumentLinkSetManifest<'t>> {
    let body = DocumentAccessEventBody::normalize(input.body)?;
    let event = EventEvidence::read(property(input.evidence, "event")?)?;
    let derived = derive_state(
        &body,
        &event,
        input.evidence,
        input.paths,
        input.path_hashes,
    )?
    .derive()?;
    let hashed = hash_access_manifest(derived.manifest(), None)?;
    let manifest_hash = hashed.manifest_hash;
    if !input
        .expected_manifest_hash
        .is(encode_lower_hex(&manifest_hash).as_str())
    {
        return refuse(
            KeyingVerificationCode::HashMismatch,
            "document link-set manifest hash does not match derived state",
        );
    }
    let state = &derived.state;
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
            object_kind: Cited::Text(AccessObjectKind::Document.as_str()),
            object_id: Cited::Text(state.document_id.as_str()),
        }),
        expected_previous_manifest_hash: Some(Cited::nullable(state.previous_manifest_hash)),
    };
    match input.manifest {
        ReceivedManifest::Apart => {}
        ReceivedManifest::Whole(manifest) if manifest.is_null() || manifest.is_undefined() => {
            verify_access_manifest(&hashed, &expectations, input.checkpoint)?;
        }
        ReceivedManifest::Whole(manifest) => {
            let received = hash_access_manifest(AccessManifest::normalize(manifest)?, None)?;
            verify_access_manifest(&received, &expectations, input.checkpoint)?;
        }
    }
    Ok(VerifiedDocumentLinkSetManifest {
        derived,
        manifest_hash,
    })
}

/// The first step of `verifyDocumentLinkSetSnapshot`: the state `state`
/// holds, and the manifest it derives, which must have the hash the caller
/// expects of the snapshot.
///
/// # Errors
///
/// The state's refusal, then `hash_mismatch` unless its manifest has
/// `expected_manifest_hash`.
pub fn derive_document_link_set_snapshot<'t>(
    state: JsValue<'t>,
    expected_manifest_hash: Cited<'_>,
) -> KeyingResult<DerivedDocumentLinkSetManifest<'t>> {
    let derived = DocumentLinkSetManifestState::normalize(state)?.derive()?;
    let manifest_hash = hash_access_manifest(derived.manifest(), None)?.manifest_hash;
    if !expected_manifest_hash.is(encode_lower_hex(&manifest_hash).as_str()) {
        return refuse(
            KeyingVerificationCode::HashMismatch,
            "document link-set snapshot hash does not match derived state",
        );
    }
    Ok(derived)
}
