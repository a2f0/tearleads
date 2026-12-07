//! The external authority of a policy chain: the history of another
//! principal's policy whose admins may sign for this one.

use super::super::PrincipalStateExternalAuthority;
use super::super::text::push_number;
use super::same_number;
use crate::keying::{JsValue, KeyingResult, KeyingVerificationCode, refuse};

/// What evidence that is not an external authority is refused with. The
/// TypeScript read whatever it was handed, and threw the engine's
/// `TypeError` or compared a value of another type.
const INVALID_AUTHORITY: &str = "principal policy external authority is invalid";

/// `externalAuthorityHeadKey`: a head's six fields joined by colons, as
/// `Array.prototype.join` writes them. Two heads are one when their keys are.
fn head_key(
    principal_type: &str,
    principal_id: &str,
    version: f64,
    key_epoch: f64,
    state_hash: &str,
    key_fingerprint: &str,
) -> String {
    let mut key = String::with_capacity(
        principal_type.len() + principal_id.len() + state_hash.len() + key_fingerprint.len() + 48,
    );
    key.push_str(principal_type);
    key.push(':');
    key.push_str(principal_id);
    key.push(':');
    push_number(&mut key, version);
    key.push(':');
    push_number(&mut key, key_epoch);
    key.push(':');
    key.push_str(state_hash);
    key.push(':');
    key.push_str(key_fingerprint);
    key
}

/// The key of the head a principal state cites.
fn reference_key(reference: &PrincipalStateExternalAuthority<'_>) -> String {
    head_key(
        "group",
        reference.principal_id,
        reference.version,
        reference.key_epoch,
        reference.state_hash,
        reference.key_fingerprint,
    )
}

/// The key of a head given as evidence, if it is a head.
fn evidence_key(head: JsValue<'_>) -> Option<String> {
    let head = head.as_record()?;
    let text = |field| head.get(field).well_formed_str();
    let number = |field| {
        head.get(field)
            .as_number()
            .filter(|number| number.is_finite())
    };
    Some(head_key(
        text("principalType")?,
        text("principalId")?,
        number("version")?,
        number("keyEpoch")?,
        text("stateHash")?,
        text("keyFingerprint")?,
    ))
}

/// One state of the authority's history: its head, and its admins.
#[derive(Debug, Clone, PartialEq, Eq)]
struct AuthorityState<'t> {
    key: String,
    admins: Vec<&'t str>,
}

impl<'t> AuthorityState<'t> {
    fn read(state: JsValue<'t>) -> Option<Self> {
        let state = state.as_record()?;
        let mut admins = Vec::new();
        for member in state.get("projection").as_array()?.iter() {
            let member = member.as_record()?;
            let user_id = member.get("userId").well_formed_str()?;
            if member.get("role").well_formed_str()? == "admin" {
                admins.push(user_id);
            }
        }
        Some(Self {
            key: evidence_key(state.get("head"))?,
            admins,
        })
    }
}

/// `PrincipalPolicyExternalAuthority`: the verified state history of the
/// policy that can authorize a principal from outside it.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ExternalAuthority<'t> {
    states: Vec<AuthorityState<'t>>,
}

impl<'t> ExternalAuthority<'t> {
    /// `buildExternalAuthorityStateMap`: the authority `value` holds, or one
    /// with no states for a value that is falsy.
    ///
    /// # Errors
    ///
    /// `duplicate_entry` for a head held twice; `missing_dependency` for a
    /// current head the history does not hold; `invalid_shape` for evidence
    /// that is not an authority.
    pub fn read(value: JsValue<'t>) -> KeyingResult<Self> {
        if !value.is_truthy() {
            return Ok(Self::default());
        }
        let invalid = || refuse(KeyingVerificationCode::InvalidShape, INVALID_AUTHORITY);
        let Some(authority) = value.as_record() else {
            return invalid();
        };
        let Some(given) = authority.get("states").as_array() else {
            return invalid();
        };
        let mut states: Vec<AuthorityState<'t>> = Vec::with_capacity(given.len());
        for state in given.iter() {
            let Some(state) = AuthorityState::read(state) else {
                return invalid();
            };
            if states.iter().any(|held| held.key == state.key) {
                return refuse(
                    KeyingVerificationCode::DuplicateEntry,
                    "external authority contains a duplicate policy head",
                );
            }
            states.push(state);
        }
        let Some(current) = evidence_key(authority.get("currentHead")) else {
            return invalid();
        };
        // Bundle consistency only: the current head is not a freshness
        // requirement for historical citations.
        if !states.iter().any(|held| held.key == current) {
            return refuse(
                KeyingVerificationCode::MissingDependency,
                "external authority current head is missing from its state history",
            );
        }
        Ok(Self { states })
    }

    /// `externalAuthorityIncludesAdminSigner`: whether `signer` is an admin
    /// at the head `reference` cites.
    #[must_use]
    pub fn includes_admin_signer(
        &self,
        reference: Option<&PrincipalStateExternalAuthority<'_>>,
        signer: &str,
    ) -> bool {
        let Some(reference) = reference else {
            return false;
        };
        let key = reference_key(reference);
        self.states
            .iter()
            .find(|state| state.key == key)
            .is_some_and(|state| state.admins.contains(&signer))
    }
}

/// `verifyPrincipalPolicyExternalAuthorityProgress`: the citations of a
/// chain, which may not go back.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct ExternalAuthorityProgress<'t> {
    /// The head the last entry that cited one cited.
    pub latest: Option<PrincipalStateExternalAuthority<'t>>,
}

impl<'t> ExternalAuthorityProgress<'t> {
    /// Admits the citation of the next entry.
    ///
    /// # Errors
    ///
    /// `rollback` for a citation of another principal than the last, of an
    /// earlier version, or of another head at the same version.
    pub fn admit(
        &mut self,
        reference: Option<PrincipalStateExternalAuthority<'t>>,
    ) -> KeyingResult<()> {
        let Some(reference) = reference else {
            return Ok(());
        };
        if let Some(previous) = self.latest {
            let rolled_back = reference.principal_id != previous.principal_id
                || reference.version < previous.version
                || (same_number(reference.version, previous.version)
                    && reference_key(&reference) != reference_key(&previous));
            if rolled_back {
                return refuse(
                    KeyingVerificationCode::Rollback,
                    "principal policy external authority head rolled back",
                );
            }
        }
        self.latest = Some(reference);
        Ok(())
    }
}
