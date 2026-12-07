//! What a document access verifier reads of the values other verifiers
//! accepted: evidence `@tearleads/crypto` wrote
//! (`documentAccessEvidence.ts`), each field as the JavaScript value it is.

use crate::keying::container::grants::{ContainerPath, ContainerPathEntry};
use crate::keying::document::js::integer_within;
use crate::keying::{
    JsArray, JsValue, KeyingRefusal, KeyingResult, KeyingVerificationCode, refuse, refuse_error,
};

/// `value[key]` of evidence `@tearleads/crypto` wrote as an object.
///
/// # Errors
///
/// A plain error for evidence that is no object: the TypeScript would have
/// thrown reading a property of it.
pub(super) fn property<'t>(value: JsValue<'t>, key: &str) -> KeyingResult<JsValue<'t>> {
    value.as_record().map_or_else(
        || refuse_error("document access evidence is not an object"),
        |record| Ok(record.get(key)),
    )
}

/// The items of a list of evidence.
///
/// # Errors
///
/// A plain error for evidence that is no list: the TypeScript would have
/// thrown iterating it.
pub(super) fn list(value: JsValue<'_>) -> KeyingResult<JsArray<'_>> {
    value.as_array().map_or_else(
        || refuse_error("document access evidence holds a list that is none"),
        Ok,
    )
}

/// The refusal `code` with `label` and `rest` as its message: what a refusal
/// says of the change `label` names.
pub(super) fn refuse_of<T>(
    code: KeyingVerificationCode,
    label: &str,
    rest: &str,
) -> KeyingResult<T> {
    refuse(code, [label, rest].concat())
}

/// A verified link set, as its evidence holds it: `{ manifestHash, state }`,
/// the state holding its `documentId`, `organizationId`, `epoch`, and
/// `linkedContainerIds`.
#[derive(Debug, Clone, Copy)]
pub struct LinkSetEvidence<'t> {
    /// The hash of the link set's manifest.
    pub manifest_hash: JsValue<'t>,
    /// The document.
    pub document_id: JsValue<'t>,
    /// The organization the document belongs to.
    pub organization_id: JsValue<'t>,
    /// The link set's epoch.
    pub epoch: JsValue<'t>,
    /// The containers the document is linked into.
    pub linked_container_ids: JsValue<'t>,
}

impl<'t> LinkSetEvidence<'t> {
    /// Reads a link set's evidence.
    ///
    /// # Errors
    ///
    /// A plain error for evidence that is not a link set's.
    pub fn read(value: JsValue<'t>) -> KeyingResult<Self> {
        let state = property(value, "state")?;
        let of = |key| property(state, key);
        Ok(Self {
            manifest_hash: property(value, "manifestHash")?,
            document_id: of("documentId")?,
            organization_id: of("organizationId")?,
            epoch: of("epoch")?,
            linked_container_ids: of("linkedContainerIds")?,
        })
    }

    /// The containers the document is linked into.
    ///
    /// # Errors
    ///
    /// A plain error for a state whose containers are no list.
    pub fn linked(&self) -> KeyingResult<JsArray<'t>> {
        list(self.linked_container_ids)
    }
}

/// One of the container paths that authorize an event.
#[derive(Debug, Clone)]
pub struct AuthorizingPath<'t> {
    /// The path's manifests, root first. Of a path the core answered for
    /// before, each holds its manifest's hash and the path's organization,
    /// and the last the container the path leads to, and nothing more.
    pub entries: Vec<ContainerPathEntry<'t>>,
    /// For a path the core held sound and answered for in a call of its
    /// own (`ResolveContainerPathAccess`): the most it allows the event's
    /// signer, a level or `null`. `None` for a path that crossed whole.
    pub answered: Option<JsValue<'t>>,
    /// The refusal that call gave a path that is not sound, which the
    /// verifier gives where it holds its paths sound.
    pub refused: Option<KeyingRefusal>,
}

/// The refusal a summary carries: `[code, message]` of the
/// `KeyingVerificationError` the core gave its path.
fn carried_refusal(value: JsValue<'_>) -> KeyingResult<Option<KeyingRefusal>> {
    if value.is_undefined() {
        return Ok(None);
    }
    let mut parts = list(value)?.iter().map(JsValue::well_formed_str);
    let (Some(Some(code)), Some(Some(message))) = (parts.next(), parts.next()) else {
        return refuse_error("document access evidence carries a refusal that is none");
    };
    KeyingVerificationCode::ALL
        .into_iter()
        .find(|known| known.as_str() == code)
        .map_or_else(
            || refuse_error("document access evidence carries a refusal of no code"),
            |code| Ok(Some(KeyingRefusal::verification(code, message))),
        )
}

/// A path the core answered for before, as its evidence holds it:
/// `{ organizationId, containerId, level, heads, refused }`, the places of
/// its manifests' hashes in `hashes`.
fn answered_path<'t>(
    summary: JsValue<'t>,
    hashes: &[JsValue<'t>],
) -> KeyingResult<AuthorizingPath<'t>> {
    let of = |key| property(summary, key);
    let (organization_id, container_id) = (of("organizationId")?, of("containerId")?);
    // A property no summary has: `undefined`, for what such a path omits.
    let omitted = of("")?;
    let heads = list(of("heads")?)?;
    let last = heads.len().saturating_sub(1);
    let entries = heads
        .iter()
        .enumerate()
        .map(|(index, place)| {
            Ok(ContainerPathEntry {
                manifest_hash: placed(place, hashes.len())
                    .and_then(|place| hashes.get(place))
                    .copied()
                    .map_or_else(unplaced, Ok)?,
                container_id: if index == last { container_id } else { omitted },
                organization_id,
                parent_container_id: omitted,
                parent_manifest_hash: omitted,
                system_slot: omitted,
                direct_grants: omitted,
                principals: omitted,
                level: omitted,
            })
        })
        .collect::<KeyingResult<_>>()?;
    Ok(AuthorizingPath {
        entries,
        answered: Some(of("level")?),
        refused: carried_refusal(of("refused")?)?,
    })
}

/// The place `value` names among `count` values.
fn placed(value: JsValue<'_>, count: usize) -> Option<usize> {
    let last = u32::try_from(count).ok()?.checked_sub(1)?;
    let place = integer_within(value.as_number()?, last)?;
    usize::try_from(place).ok()
}

fn unplaced<T>() -> KeyingResult<T> {
    refuse_error("document access evidence names a container it does not hold")
}

/// The container paths a verifier is handed: `{ containers,
/// authorizingContainerPaths }` of `evidence`. `containers` holds each
/// container of the paths once, as [`ContainerPath::read`] reads a path, and
/// each path is the places of its containers there: the paths that authorize
/// one event share their ancestors. Paths its caller does not have,
/// `undefined` or `null`, are none.
///
/// Paths too long to cross even so cross as the core answered for each
/// before ([`AuthorizingPath::answered`]): `containers` then holds the hashes
/// of their manifests, and each path is `{ organizationId, containerId,
/// level, heads }`, or holds as `refused` what the core refused it with.
///
/// # Errors
///
/// A plain error for evidence that is not such paths.
pub fn read_container_paths(evidence: JsValue<'_>) -> KeyingResult<Vec<AuthorizingPath<'_>>> {
    if evidence.is_undefined() {
        return Ok(Vec::new());
    }
    let paths = property(evidence, "authorizingContainerPaths")?;
    if paths.is_null() || paths.is_undefined() {
        return Ok(Vec::new());
    }
    let paths = list(paths)?;
    let containers = property(evidence, "containers")?;
    if paths.iter().any(|path| path.as_record().is_some()) {
        let hashes: Vec<JsValue<'_>> = list(containers)?.iter().collect();
        return paths
            .iter()
            .map(|path| answered_path(path, &hashes))
            .collect();
    }
    let containers = ContainerPath::read(containers)?;
    let containers = containers.entries();
    paths
        .iter()
        .map(|path| {
            let entries = list(path)?
                .iter()
                .map(|place| {
                    placed(place, containers.len())
                        .and_then(|place| containers.get(place))
                        .copied()
                        .map_or_else(unplaced, Ok)
                })
                .collect::<KeyingResult<_>>()?;
            Ok(AuthorizingPath {
                entries,
                answered: None,
                refused: None,
            })
        })
        .collect()
}
