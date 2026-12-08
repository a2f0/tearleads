//! What a document access verifier reads of the values other verifiers
//! accepted: evidence `@tearleads/crypto` wrote
//! (`documentAccessEvidence.ts`), each field as the JavaScript value it is.

use crate::keying::container::grants::{ContainerPath, ContainerPathEntry};
use crate::keying::document::js::integer_within;
use crate::keying::principal::policy::PrincipalPolicyDirectory;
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

/// A chain of containers, root first, that one or more of the paths that
/// authorize an event run along.
#[derive(Debug, Clone)]
struct Chain<'t> {
    entries: Vec<ContainerPathEntry<'t>>,
    /// Whether the core held the chain sound and answered for each of its
    /// containers in a call of its own (`ResolveContainerPathAccess`). Its
    /// entries then hold each manifest's hash, the chain's organization, the
    /// container, and that answer, and nothing more.
    answered: bool,
    /// The refusal that call gave a chain that is not sound.
    refused: Option<KeyingRefusal>,
}

/// One of the container paths that authorize an event: a chain, or the
/// first of its containers.
#[derive(Debug, Clone, Copy)]
pub struct AuthorizingPath<'a, 't> {
    /// The path's manifests, root first.
    pub entries: &'a [ContainerPathEntry<'t>],
    /// Whether the core held the path sound, and answered for its
    /// containers, before: see [`AuthorizingPaths::read`].
    pub answered: bool,
    /// The refusal the core gave the path then, which the verifier gives
    /// where it holds its paths sound.
    pub refused: Option<&'a KeyingRefusal>,
    /// Inline principal policy directory for this path's containers, if any.
    pub principal_policies: Option<&'a PrincipalPolicyDirectory<'t>>,
}

/// The container paths that authorize an event.
///
/// A historical reader hands over a path for every manifest an event cites:
/// each path is the first containers of a longer one. So the paths cross as
/// the chains they run along and, for each path, its chain and its length.
#[derive(Debug, Clone, Default)]
pub struct AuthorizingPaths<'t> {
    chains: Vec<Chain<'t>>,
    /// Each path: its chain and how many of the chain's containers it holds.
    paths: Vec<(usize, usize)>,
    principal_policies: Option<PrincipalPolicyDirectory<'t>>,
}

/// The refusal a chain carries: `[code, message]` of the
/// `KeyingVerificationError` the core gave it.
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

/// The place `value` names among `count` values.
fn placed(value: JsValue<'_>, count: usize) -> Option<usize> {
    let last = u32::try_from(count).ok()?.checked_sub(1)?;
    let place = integer_within(value.as_number()?, last)?;
    usize::try_from(place).ok()
}

fn unplaced<T>() -> KeyingResult<T> {
    refuse_error("document access evidence names a container it does not hold")
}

/// A chain the core answered for before, as its evidence holds it:
/// `{ organizationId, ids, levels, refused }`, with the hashes of its
/// manifests beside it.
fn answered_chain<'t>(summary: JsValue<'t>, hashes: JsValue<'t>) -> KeyingResult<Chain<'t>> {
    let of = |key| property(summary, key);
    let organization_id = of("organizationId")?;
    // A property no summary has: `undefined`, for what such a chain omits.
    let omitted = of("")?;
    let (ids, levels, hashes) = (list(of("ids")?)?, list(of("levels")?)?, list(hashes)?);
    if ids.len() != hashes.len() || levels.len() != hashes.len() {
        return unplaced();
    }
    let entries = hashes
        .iter()
        .zip(ids.iter().zip(levels.iter()))
        .map(
            |(manifest_hash, (container_id, level))| ContainerPathEntry {
                manifest_hash,
                container_id,
                organization_id,
                parent_container_id: omitted,
                parent_manifest_hash: omitted,
                system_slot: omitted,
                direct_grants: omitted,
                principals: omitted,
                level,
            },
        )
        .collect();
    Ok(Chain {
        entries,
        answered: true,
        refused: carried_refusal(of("refused")?)?,
    })
}

impl<'t> AuthorizingPaths<'t> {
    /// Reads the paths a verifier is handed: `{ containers, chains,
    /// authorizingContainerPaths }` of `evidence`. `containers` holds each
    /// container once, as [`ContainerPath::read`] reads a path; each chain
    /// is the places of its containers there; and
    /// `authorizingContainerPaths` holds, for each path, its chain and its
    /// length, one after the other. Paths its caller does not have,
    /// `undefined` or `null`, are none.
    ///
    /// Chains too long to cross so cross as the core answered for each
    /// before, in `ResolveContainerPathAccess`: each is then
    /// `{ organizationId, ids, levels }`, its containers and what the grants
    /// of each allow the event's signer, or holds as `refused` what the core
    /// refused it with, and `hashes` holds the hashes of each chain's
    /// manifests.
    ///
    /// # Errors
    ///
    /// A plain error for evidence that is not such paths.
    pub fn read(evidence: JsValue<'t>, hashes: JsValue<'t>) -> KeyingResult<Self> {
        if evidence.is_undefined() {
            return Ok(Self::default());
        }
        let principal_policies =
            PrincipalPolicyDirectory::read(property(evidence, "principalPolicies")?)?;
        let paths = property(evidence, "authorizingContainerPaths")?;
        if paths.is_null() || paths.is_undefined() {
            return Ok(Self {
                chains: Vec::new(),
                paths: Vec::new(),
                principal_policies,
            });
        }
        let chains = list(property(evidence, "chains")?)?;
        let chains: Vec<Chain<'t>> = if hashes.is_undefined() {
            let containers = ContainerPath::read(property(evidence, "containers")?)?;
            let containers = containers.entries();
            chains
                .iter()
                .map(|chain| {
                    let entries = list(chain)?
                        .iter()
                        .map(|place| {
                            placed(place, containers.len())
                                .and_then(|place| containers.get(place))
                                .copied()
                                .map_or_else(unplaced, Ok)
                        })
                        .collect::<KeyingResult<_>>()?;
                    Ok(Chain {
                        entries,
                        answered: false,
                        refused: None,
                    })
                })
                .collect::<KeyingResult<_>>()?
        } else {
            let hashes = list(hashes)?;
            if hashes.len() != chains.len() {
                return unplaced();
            }
            chains
                .iter()
                .zip(hashes.iter())
                .map(|(chain, hashes)| answered_chain(chain, hashes))
                .collect::<KeyingResult<_>>()?
        };
        let numbers: Vec<JsValue<'t>> = list(paths)?.iter().collect();
        let paths = numbers
            .chunks(2)
            .map(|pair| {
                let (Some(chain), Some(length)) = (pair.first(), pair.get(1)) else {
                    return unplaced();
                };
                let length = length
                    .as_number()
                    .and_then(|length| integer_within(length, u32::MAX))
                    .and_then(|length| usize::try_from(length).ok());
                match (placed(*chain, chains.len()), length) {
                    // The empty path is of no chain.
                    (_, Some(0)) => Ok((0, 0)),
                    (Some(chain), Some(length))
                        if chains
                            .get(chain)
                            .is_some_and(|chain| length <= chain.entries.len()) =>
                    {
                        Ok((chain, length))
                    }
                    _ => unplaced(),
                }
            })
            .collect::<KeyingResult<_>>()?;
        Ok(Self {
            chains,
            paths,
            principal_policies,
        })
    }

    /// The inline principal policy directory carried on these paths, if any.
    #[must_use]
    pub fn principal_policies(&self) -> Option<&PrincipalPolicyDirectory<'t>> {
        self.principal_policies.as_ref()
    }

    /// The paths, in the order their caller gave them.
    pub fn iter(&self) -> impl Iterator<Item = AuthorizingPath<'_, 't>> + Clone {
        self.paths.iter().map(|(chain, length)| {
            let chain = self.chains.get(*chain);
            let entries = chain
                .and_then(|chain| chain.entries.get(..*length))
                .unwrap_or(&[]);
            AuthorizingPath {
                entries,
                answered: chain.is_some_and(|chain| chain.answered),
                // A chain is refused for a container somewhere along it; a
                // path of none of its containers is not.
                refused: chain
                    .and_then(|chain| chain.refused.as_ref())
                    .filter(|_| *length > 0),
                principal_policies: self.principal_policies.as_ref(),
            }
        })
    }

    /// Every manifest some path holds, each once for each chain it is on.
    pub fn heads(&self) -> impl Iterator<Item = &ContainerPathEntry<'t>> {
        self.chains.iter().enumerate().flat_map(|(at, chain)| {
            let longest = self
                .paths
                .iter()
                .filter(|(of, _)| *of == at)
                .map(|(_, length)| *length)
                .max()
                .unwrap_or(0);
            chain.entries.iter().take(longest)
        })
    }
}
