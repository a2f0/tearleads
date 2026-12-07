//! A document's link set: the containers it is in, and the access manifest
//! that commits to them. This is `documentLinkSetManifest.ts` of
//! `@tearleads/crypto`.

use crate::canonical::KeyingHashDomain;
use crate::encode_lower_hex;
use crate::keying::container::access::AccessManifest;
use crate::keying::enums::AccessObjectKind;
use crate::keying::reader::{
    Field, assert_exact_keys, hash_value, normalize_unique_sorted_strings, nullable_hash_value,
    positive_integer_value, read_version, string_value,
};
use crate::keying::{
    Draft, JsString, JsValue, KeyingResult, KeyingVerificationCode, domain_hash, refuse,
};

const STATE: &str = "document link-set manifest state";
const STRUCTURAL: &str = "document link-set structural state";

/// One linked container of a state that is still to be read: a value of an
/// artifact or of evidence, or a string a reader returned.
#[derive(Debug, Clone, Copy)]
pub(super) enum Linked<'t> {
    Raw(JsValue<'t>),
    Read(JsString<'t>),
}

/// A state's epoch, still to be read or computed from the state before it.
#[derive(Debug, Clone, Copy)]
pub(super) enum Epoch<'t> {
    Raw(JsValue<'t>),
    Computed(f64),
}

/// Every field of a state that is still to be read, each from where the
/// TypeScript takes it. `linked_container_ids` is `None` for a property that
/// is no array.
#[derive(Debug, Clone)]
pub(super) struct StateSource<'t> {
    pub(super) document_id: JsValue<'t>,
    pub(super) organization_id: JsValue<'t>,
    pub(super) epoch: Epoch<'t>,
    pub(super) previous_manifest_hash: JsValue<'t>,
    pub(super) event_hash: JsValue<'t>,
    pub(super) linked_container_ids: Option<Vec<Linked<'t>>>,
}

/// `normalizeDocumentLinkSetStructural`: the linked containers in canonical
/// order.
fn normalize_linked(linked: Option<Vec<Linked<'_>>>) -> KeyingResult<Vec<JsString<'_>>> {
    let Some(linked) = linked else {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            "document link-set structural state.linkedContainerIds must be an array",
        );
    };
    let ids = linked
        .into_iter()
        .enumerate()
        .map(|(index, item)| {
            let text = match item {
                Linked::Raw(value) => value.as_string(),
                Linked::Read(text) => Some(text),
            };
            text.filter(|text| !text.is_empty()).map_or_else(
                || {
                    refuse(
                        KeyingVerificationCode::InvalidShape,
                        format!("{STRUCTURAL}.linkedContainerIds[{index}] must be a string"),
                    )
                },
                Ok,
            )
        })
        .collect::<KeyingResult<Vec<_>>>()?;
    let ids = normalize_unique_sorted_strings(ids, "document link-set linkedContainerIds")?;
    if ids.is_empty() {
        return refuse(
            KeyingVerificationCode::MissingDependency,
            "document link-set must include at least one linked container",
        );
    }
    Ok(ids)
}

fn linked_of(value: JsValue<'_>) -> Option<Vec<Linked<'_>>> {
    value
        .as_array()
        .map(|items| items.iter().map(Linked::Raw).collect())
}

/// The state of a document's link set after an event.
#[derive(Debug, Clone, PartialEq)]
pub struct DocumentLinkSetManifestState<'t> {
    /// The document.
    pub document_id: JsString<'t>,
    /// The organization the document belongs to.
    pub organization_id: JsString<'t>,
    /// How many events the link set has had.
    pub epoch: f64,
    /// The manifest of the state before this one, or `None` for the first.
    pub previous_manifest_hash: Option<&'t str>,
    /// The event that left the link set in this state.
    pub event_hash: &'t str,
    /// The containers the document is linked into, in canonical order.
    pub linked_container_ids: Vec<JsString<'t>>,
}

impl<'t> DocumentLinkSetManifestState<'t> {
    /// `normalizeDocumentLinkSetManifestState`: the state `value` holds.
    ///
    /// # Errors
    ///
    /// The first refusal the TypeScript gives, in its order: the object's
    /// keys, its linked containers, then each other field.
    pub fn normalize(value: JsValue<'t>) -> KeyingResult<Self> {
        let record = assert_exact_keys(
            value,
            &[
                "documentId",
                "epoch",
                "eventHash",
                "linkedContainerIds",
                "organizationId",
                "previousManifestHash",
                "version",
            ],
            STATE,
        )?;
        let linked_container_ids = normalize_linked(linked_of(record.get("linkedContainerIds")))?;
        read_version(record, STATE)?;
        Self::read(
            &StateSource {
                document_id: record.get("documentId"),
                organization_id: record.get("organizationId"),
                epoch: Epoch::Raw(record.get("epoch")),
                previous_manifest_hash: record.get("previousManifestHash"),
                event_hash: record.get("eventHash"),
                linked_container_ids: None,
            },
            linked_container_ids,
        )
    }

    /// The state `source` holds, as the TypeScript normalizes one it built.
    pub(super) fn from_source(mut source: StateSource<'t>) -> KeyingResult<Self> {
        let linked_container_ids = normalize_linked(source.linked_container_ids.take())?;
        Self::read(&source, linked_container_ids)
    }

    fn read(
        source: &StateSource<'t>,
        linked_container_ids: Vec<JsString<'t>>,
    ) -> KeyingResult<Self> {
        let field = |key| Field { label: STATE, key };
        let epoch = field("epoch");
        Ok(Self {
            document_id: string_value(source.document_id, field("documentId"))?,
            organization_id: string_value(source.organization_id, field("organizationId"))?,
            epoch: match source.epoch {
                Epoch::Raw(value) => positive_integer_value(value, epoch)?,
                Epoch::Computed(number)
                    if number.is_finite() && number.fract() == 0.0 && number > 0.0 =>
                {
                    number
                }
                Epoch::Computed(_) => {
                    return refuse(
                        KeyingVerificationCode::InvalidShape,
                        format!("{epoch} must be a positive integer"),
                    );
                }
            },
            previous_manifest_hash: nullable_hash_value(
                source.previous_manifest_hash,
                field("previousManifestHash"),
            )?,
            event_hash: hash_value(source.event_hash, field("eventHash"))?,
            linked_container_ids,
        })
    }

    /// The state as the TypeScript hands it to the serializer.
    #[must_use]
    pub fn draft(&self) -> Draft<'t> {
        Draft::object([
            ("version", 1_u32.into()),
            ("documentId", self.document_id.into()),
            ("organizationId", self.organization_id.into()),
            ("epoch", self.epoch.into()),
            ("previousManifestHash", self.previous_manifest_hash.into()),
            ("eventHash", self.event_hash.into()),
            (
                "linkedContainerIds",
                self.linked_container_ids.clone().into(),
            ),
        ])
    }

    /// `deriveDocumentLinkSetManifest`: the hashes the state's access
    /// manifest commits to.
    ///
    /// # Errors
    ///
    /// The serializer's refusal of a container id that is not well-formed
    /// Unicode.
    pub fn derive(self) -> KeyingResult<DerivedDocumentLinkSetManifest<'t>> {
        let structural_hash = structural_hash(&self.linked_container_ids)?;
        Ok(DerivedDocumentLinkSetManifest {
            state: self,
            structural_hash: encode_lower_hex(&structural_hash),
            grant_root: encode_lower_hex(&document_link_set_grant_root()),
            key_target_hash: encode_lower_hex(&document_link_set_key_target_hash()),
        })
    }
}

fn structural_hash(linked_container_ids: &[JsString<'_>]) -> KeyingResult<[u8; 32]> {
    domain_hash(
        KeyingHashDomain::DocumentLinkSetStructural,
        Draft::object([("linkedContainerIds", linked_container_ids.to_vec().into())]),
    )
}

/// `computeDocumentLinkSetStructuralHash`: the hash of
/// `{ linkedContainerIds }`, which a link set's manifest commits to as its
/// `structuralHash`.
///
/// # Errors
///
/// The refusal of a value that is not such an object, of a list that is not
/// of distinct container ids or is empty, then the serializer's.
pub fn document_link_set_structural_hash(structural: JsValue<'_>) -> KeyingResult<[u8; 32]> {
    let record = assert_exact_keys(structural, &["linkedContainerIds"], STRUCTURAL)?;
    structural_hash(&normalize_linked(linked_of(
        record.get("linkedContainerIds"),
    ))?)
}

/// A constant payload's hash: one no artifact can make the serializer refuse.
fn constant_hash(domain: KeyingHashDomain, payload: Draft<'_>) -> [u8; 32] {
    domain_hash(domain, payload).unwrap_or_default()
}

/// `computeDocumentLinkSetGrantRoot`: a link set grants nothing itself.
#[must_use]
pub fn document_link_set_grant_root() -> [u8; 32] {
    constant_hash(
        KeyingHashDomain::DocumentLinkSetGrants,
        Draft::object([("grants", Draft::Array(Vec::new()))]),
    )
}

/// `computeDocumentLinkSetKeyTargetHash`: a document's content keys are
/// wrapped under the keys of its linked containers.
#[must_use]
pub fn document_link_set_key_target_hash() -> [u8; 32] {
    constant_hash(
        KeyingHashDomain::DocumentLinkSetKeyTarget,
        Draft::object([("targetMode", "current-linked-container-keks".into())]),
    )
}

/// A link-set state and the hashes its access manifest commits to.
#[derive(Debug, Clone, PartialEq)]
pub struct DerivedDocumentLinkSetManifest<'t> {
    /// The state.
    pub state: DocumentLinkSetManifestState<'t>,
    /// The hash of the state's linked containers.
    pub structural_hash: String,
    /// The grant root every link set has.
    pub grant_root: String,
    /// The key target hash every link set has.
    pub key_target_hash: String,
}

impl DerivedDocumentLinkSetManifest<'_> {
    /// The access manifest of the state.
    #[must_use]
    pub fn manifest(&self) -> AccessManifest<'_> {
        let state = &self.state;
        AccessManifest {
            object_kind: AccessObjectKind::Document,
            object_id: state.document_id,
            organization_id: state.organization_id,
            epoch: state.epoch,
            previous_manifest_hash: state.previous_manifest_hash,
            event_hash: state.event_hash,
            structural_hash: &self.structural_hash,
            grant_root: &self.grant_root,
            referenced_principal_heads: Vec::new(),
            referenced_user_device_heads: Draft::Array(Vec::new()),
            key_target_hash: &self.key_target_hash,
        }
    }
}
