//! The external authority of a policy chain: the history of another
//! principal's policy whose admins may sign for this one.

use super::super::PrincipalStateExternalAuthority;
use super::same_number;
use crate::keying::{JsValue, KeyingResult, KeyingVerificationCode, refuse};

/// What evidence that is not an external authority is refused with. The
/// TypeScript read whatever it was handed, and threw the engine's
/// `TypeError` or compared a value of another type.
const INVALID_AUTHORITY: &str = "principal policy external authority is invalid";

/// A policy head as an external authority and a state's citation name one:
/// its six fields. Two heads are one when every field of one is the other's.
///
/// The TypeScript joined the fields with colons and compared the text, so
/// two heads whose fields met at another colon were one head. A head's
/// principal, state hash, and key fingerprint are any text, so a citation
/// could name another head than the one it spelled. The fields are compared
/// each on its own here and in `@tearleads/crypto`.
#[derive(Debug, Clone, Copy, PartialEq)]
struct Head<'t> {
    principal_type: &'t str,
    principal_id: &'t str,
    version: f64,
    key_epoch: f64,
    state_hash: &'t str,
    key_fingerprint: &'t str,
}

impl<'t> Head<'t> {
    /// The head a principal state cites.
    const fn cited(reference: &PrincipalStateExternalAuthority<'t>) -> Self {
        Self {
            principal_type: "group",
            principal_id: reference.principal_id,
            version: reference.version,
            key_epoch: reference.key_epoch,
            state_hash: reference.state_hash,
            key_fingerprint: reference.key_fingerprint,
        }
    }

    /// A head given as evidence, if it is a head.
    fn evidence(head: JsValue<'t>) -> Option<Self> {
        let head = head.as_record()?;
        let text = |field| head.get(field).well_formed_str();
        let number = |field| {
            head.get(field)
                .as_number()
                .filter(|number| number.is_finite())
        };
        Some(Self {
            principal_type: text("principalType")?,
            principal_id: text("principalId")?,
            version: number("version")?,
            key_epoch: number("keyEpoch")?,
            state_hash: text("stateHash")?,
            key_fingerprint: text("keyFingerprint")?,
        })
    }

    fn is(&self, other: &Self) -> bool {
        self.principal_type == other.principal_type
            && self.principal_id == other.principal_id
            && same_number(self.version, other.version)
            && same_number(self.key_epoch, other.key_epoch)
            && self.state_hash == other.state_hash
            && self.key_fingerprint == other.key_fingerprint
    }
}

/// One state of the authority's history: its head, and its admins.
#[derive(Debug, Clone, PartialEq)]
struct AuthorityState<'t> {
    head: Head<'t>,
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
            head: Head::evidence(state.get("head"))?,
            admins,
        })
    }
}

/// `PrincipalPolicyExternalAuthority`: the verified state history of the
/// policy that can authorize a principal from outside it.
#[derive(Debug, Clone, Default, PartialEq)]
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
            if states.iter().any(|held| held.head.is(&state.head)) {
                return refuse(
                    KeyingVerificationCode::DuplicateEntry,
                    "external authority contains a duplicate policy head",
                );
            }
            states.push(state);
        }
        let Some(current) = Head::evidence(authority.get("currentHead")) else {
            return invalid();
        };
        // Bundle consistency only: the current head is not a freshness
        // requirement for historical citations.
        if !states.iter().any(|held| held.head.is(&current)) {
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
        let cited = Head::cited(reference);
        self.states
            .iter()
            .find(|state| state.head.is(&cited))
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
                    && !Head::cited(&reference).is(&Head::cited(&previous)));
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
