//! The items of a principal's collections: what each holds, how each is
//! checked, and the text each is hashed as.

use super::collection::{
    CollectionCarry, RootStep, RunError, item_text, normalize, normalize_run, out_of_order, root,
    root_run,
};
use super::envelope::{GivenEnvelope, PrincipalStateMemberEnvelope, invalid_envelope};
use super::text::ObjectText;
use crate::CoreError;
use crate::keying::reader::is_sha256_hex;
use crate::keying::{JsValue, KeyingRefusal, KeyingResult, PrincipalPolicyValidationCode};

/// A member of a principal: a user. Members are ordered by user id.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PrincipalStateMember<'t> {
    /// The user.
    pub user_id: &'t str,
}

impl<'t> PrincipalStateMember<'t> {
    fn read(item: JsValue<'t>) -> KeyingResult<Self> {
        item_text(item, "userId")
            .map(|user_id| Self { user_id })
            .ok_or_else(|| KeyingRefusal::error("Principal state member userId must be a string"))
    }

    fn write(&self, out: &mut String) {
        ObjectText::open(out).string("userId", self.user_id).close();
    }
}

/// A member as a principal's projection shows one. Ordered by user id.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PrincipalProjectionMember<'t> {
    /// The user.
    pub user_id: &'t str,
    /// `member` or `admin`. Another role is not refused here: the verifier
    /// of the policy the projection belongs to decides that.
    pub role: &'t str,
    /// The fingerprint of the user's identity bundle: 64 lowercase hex.
    pub identity_bundle_fingerprint: &'t str,
}

impl<'t> PrincipalProjectionMember<'t> {
    fn read(item: JsValue<'t>) -> KeyingResult<Self> {
        let Some(identity_bundle_fingerprint) =
            item_text(item, "identityBundleFingerprint").filter(|text| is_sha256_hex(text))
        else {
            return Err(KeyingRefusal::principal_policy(
                PrincipalPolicyValidationCode::InvalidShape,
                "Principal projection identity bundle fingerprint must be lowercase SHA-256",
            ));
        };
        // The TypeScript checked neither of these and carried what it was
        // handed into the root.
        let text = |field: &str| {
            item_text(item, field).ok_or_else(|| {
                KeyingRefusal::error(format!(
                    "Principal projection member {field} must be a string"
                ))
            })
        };
        Ok(Self {
            user_id: text("userId")?,
            role: text("role")?,
            identity_bundle_fingerprint,
        })
    }

    fn write(&self, out: &mut String) {
        ObjectText::open(out)
            .string("userId", self.user_id)
            .string("role", self.role)
            .string(
                "identityBundleFingerprint",
                self.identity_bundle_fingerprint,
            )
            .close();
    }
}

/// A container a principal is granted directly. Ordered by container id; a
/// principal has at most one grant on a container.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PrincipalContainerGrant<'t> {
    /// `admin`, `read`, or `write`.
    pub access_level: &'t str,
    /// The container.
    pub container_id: &'t str,
}

impl<'t> PrincipalContainerGrant<'t> {
    fn read(item: JsValue<'t>) -> KeyingResult<Self> {
        let container_id = item_text(item, "containerId").filter(|text| !text.is_empty());
        let access_level = item_text(item, "accessLevel")
            .filter(|level| matches!(*level, "admin" | "read" | "write"));
        match (container_id, access_level) {
            (Some(container_id), Some(access_level)) => Ok(Self {
                access_level,
                container_id,
            }),
            _ => Err(KeyingRefusal::error("Principal container grant is invalid")),
        }
    }

    fn write(&self, out: &mut String) {
        ObjectText::open(out)
            .string("accessLevel", self.access_level)
            .string("containerId", self.container_id)
            .close();
    }
}

/// One item of a collection, as it is read from an artifact.
#[derive(Debug, Clone, Copy)]
pub(super) enum Given<'t> {
    Member(PrincipalStateMember<'t>),
    Projection(PrincipalProjectionMember<'t>),
    Grant(PrincipalContainerGrant<'t>),
    Envelope(GivenEnvelope<'t>),
}

impl<'t> Given<'t> {
    /// The key an item is ordered by, and by which two are one.
    pub(super) fn key(&self) -> &'t str {
        match self {
            Self::Member(member) => member.user_id,
            Self::Projection(member) => member.user_id,
            Self::Grant(grant) => grant.container_id,
            Self::Envelope(envelope) => envelope.key(),
        }
    }

    /// What orders two items of one key.
    pub(super) const fn tie_break(&self) -> &'t str {
        match self {
            Self::Grant(grant) => grant.access_level,
            Self::Member(_) | Self::Projection(_) | Self::Envelope(_) => "",
        }
    }

    /// Checks an item in canonical order, before it is compared with the
    /// item ahead of it.
    pub(super) fn admit(&self) -> KeyingResult<()> {
        match self {
            Self::Envelope(envelope) => envelope.admit(),
            Self::Member(_) | Self::Projection(_) | Self::Grant(_) => Ok(()),
        }
    }

    /// Checks the rest of an item in canonical order.
    pub(super) fn finish(self) -> KeyingResult<Normalized<'t>> {
        Ok(match self {
            Self::Member(member) => Normalized::Member(member),
            Self::Projection(member) => Normalized::Projection(member),
            Self::Grant(grant) => Normalized::Grant(grant),
            Self::Envelope(envelope) => Normalized::Envelope(envelope.finish()?),
        })
    }
}

/// One item of a collection every check accepted: the fields its root covers.
#[derive(Debug, Clone, Copy)]
pub(super) enum Normalized<'t> {
    Member(PrincipalStateMember<'t>),
    Projection(PrincipalProjectionMember<'t>),
    Grant(PrincipalContainerGrant<'t>),
    Envelope(PrincipalStateMemberEnvelope<'t>),
}

impl<'t> Normalized<'t> {
    /// The key the item is ordered by.
    pub(super) const fn key(&self) -> &'t str {
        match self {
            Self::Member(member) => member.user_id,
            Self::Projection(member) => member.user_id,
            Self::Grant(grant) => grant.container_id,
            Self::Envelope(envelope) => envelope.user_id,
        }
    }

    /// Appends the item's JSON text, its properties in the order the root
    /// covers them.
    pub(super) fn write(&self, out: &mut String) {
        match self {
            Self::Member(member) => member.write(out),
            Self::Projection(member) => member.write(out),
            Self::Grant(grant) => grant.write(out),
            Self::Envelope(envelope) => envelope.write(out),
        }
    }
}

/// `normalizePrincipalStateMembers`: the members in canonical order. A member
/// given twice is kept twice; [`principal_membership_root`] refuses one.
///
/// # Errors
///
/// A plain `Error` for a collection that is no array of members.
pub fn normalize_principal_state_members(
    members: JsValue<'_>,
) -> KeyingResult<Vec<PrincipalStateMember<'_>>> {
    Ok(normalize(PrincipalCollectionKind::Members, members, false)?
        .into_iter()
        .filter_map(|item| match item {
            Normalized::Member(member) => Some(member),
            _ => None,
        })
        .collect())
}

/// `computePrincipalMembershipRoot`.
///
/// # Errors
///
/// As [`normalize_principal_state_members`], and for a member given twice.
pub fn principal_membership_root(members: JsValue<'_>) -> KeyingResult<[u8; 32]> {
    root(PrincipalCollectionKind::Members, members)
}

/// `normalizePrincipalProjectionMembers`: the projection in canonical order.
/// A member given twice is kept twice; [`principal_projection_root`] refuses
/// one.
///
/// # Errors
///
/// `PrincipalPolicyValidationError` (`invalid_shape`) for a fingerprint that
/// is not 64 lowercase hex; a plain `Error` for a collection that is no array
/// of projection members.
pub fn normalize_principal_projection_members(
    projection: JsValue<'_>,
) -> KeyingResult<Vec<PrincipalProjectionMember<'_>>> {
    Ok(
        normalize(PrincipalCollectionKind::Projection, projection, false)?
            .into_iter()
            .filter_map(|item| match item {
                Normalized::Projection(member) => Some(member),
                _ => None,
            })
            .collect(),
    )
}

/// `computePrincipalProjectionRoot`.
///
/// # Errors
///
/// As [`normalize_principal_projection_members`], and for a member given
/// twice.
pub fn principal_projection_root(projection: JsValue<'_>) -> KeyingResult<[u8; 32]> {
    root(PrincipalCollectionKind::Projection, projection)
}

/// `normalizePrincipalContainerGrants`: the grants in canonical order.
///
/// # Errors
///
/// A plain `Error` for a grant that is not one, and for two grants on one
/// container.
pub fn normalize_principal_container_grants(
    grants: JsValue<'_>,
) -> KeyingResult<Vec<PrincipalContainerGrant<'_>>> {
    Ok(normalize(PrincipalCollectionKind::Grants, grants, false)?
        .into_iter()
        .filter_map(|item| match item {
            Normalized::Grant(grant) => Some(grant),
            _ => None,
        })
        .collect())
}

/// `computePrincipalContainerGrantRoot`.
///
/// # Errors
///
/// As [`normalize_principal_container_grants`].
pub fn principal_container_grant_root(grants: JsValue<'_>) -> KeyingResult<[u8; 32]> {
    root(PrincipalCollectionKind::Grants, grants)
}

/// `normalizePrincipalStateMemberEnvelopes`: the envelopes in canonical
/// order.
///
/// # Errors
///
/// `PrincipalPolicyValidationError` (`invalid_artifact`) for the first
/// envelope, in canonical order, that is not one or that follows another for
/// the same member. `@tearleads/crypto` throws it as its
/// `PrincipalMemberEnvelopeValidationError`.
pub fn normalize_principal_state_member_envelopes(
    envelopes: JsValue<'_>,
) -> KeyingResult<Vec<PrincipalStateMemberEnvelope<'_>>> {
    Ok(
        normalize(PrincipalCollectionKind::MemberEnvelopes, envelopes, false)?
            .into_iter()
            .filter_map(|item| match item {
                Normalized::Envelope(envelope) => Some(envelope),
                _ => None,
            })
            .collect(),
    )
}

/// `computePrincipalMemberEnvelopesRoot`.
///
/// # Errors
///
/// As [`normalize_principal_state_member_envelopes`].
pub fn principal_member_envelopes_root(envelopes: JsValue<'_>) -> KeyingResult<[u8; 32]> {
    root(PrincipalCollectionKind::MemberEnvelopes, envelopes)
}

/// `computePrincipalStatePayloadCiphertextHash`: SHA-256 of the UTF-8 text of
/// a principal state's encrypted payload.
#[must_use]
pub fn principal_state_payload_ciphertext_hash(ciphertext: &str) -> [u8; 32] {
    crate::hash::sha256_bytes(ciphertext.as_bytes())
}

/// The collections a principal state commits to by a root.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PrincipalCollectionKind {
    /// [`PrincipalStateMember`]s.
    Members,
    /// [`PrincipalStateMemberEnvelope`]s.
    MemberEnvelopes,
    /// [`PrincipalProjectionMember`]s.
    Projection,
    /// [`PrincipalContainerGrant`]s.
    Grants,
}

impl PrincipalCollectionKind {
    /// What a collection that is no array is refused with.
    pub(super) fn not_a_collection(self) -> KeyingRefusal {
        match self {
            Self::Members => KeyingRefusal::error("Principal state members must be an array"),
            Self::MemberEnvelopes => {
                invalid_envelope("Principal member envelopes must be an array")
            }
            Self::Projection => KeyingRefusal::error("Principal projection must be an array"),
            Self::Grants => KeyingRefusal::error("Principal container grants must be an array"),
        }
    }

    /// What a collection that holds an item twice is refused with.
    pub(super) fn duplicate(self) -> KeyingRefusal {
        match self {
            Self::Members => {
                KeyingRefusal::error("Principal state cannot contain duplicate members")
            }
            Self::MemberEnvelopes => {
                invalid_envelope("Principal state cannot contain duplicate member envelopes")
            }
            Self::Projection => {
                KeyingRefusal::error("Principal state projection cannot contain duplicate members")
            }
            Self::Grants => {
                KeyingRefusal::error("Principal cannot contain duplicate container grants")
            }
        }
    }

    /// Whether the normalizer, and not only the root, refuses a duplicate.
    pub(super) const fn normalizer_refuses_duplicates(self) -> bool {
        matches!(self, Self::MemberEnvelopes | Self::Grants)
    }

    /// Reads one item. Called on the items in the order they were given.
    pub(super) fn read(self, item: JsValue<'_>) -> KeyingResult<Given<'_>> {
        Ok(match self {
            Self::Members => Given::Member(PrincipalStateMember::read(item)?),
            // The TypeScript orders envelopes before it checks one, so
            // reading an envelope refuses nothing.
            Self::MemberEnvelopes => Given::Envelope(GivenEnvelope { item }),
            Self::Projection => Given::Projection(PrincipalProjectionMember::read(item)?),
            Self::Grants => Given::Grant(PrincipalContainerGrant::read(item)?),
        })
    }

    /// Where each item of one run of a collection of this kind stands once
    /// the run is normalized: the positions the items were given at, in
    /// canonical order. `after` is the key of the last item of the run
    /// before, if there was one.
    ///
    /// # Errors
    ///
    /// [`CoreError::InvalidArgument`] for a run that does not follow the one
    /// before it.
    pub fn normalized_order(
        self,
        items: JsValue<'_>,
        after: Option<&str>,
    ) -> Result<KeyingResult<Vec<usize>>, CoreError> {
        match normalize_run(self, items, after, self.normalizer_refuses_duplicates()) {
            Ok(run) => Ok(Ok(run.order)),
            Err(RunError::Refused(refusal)) => Ok(Err(refusal)),
            Err(RunError::OutOfOrder) => Err(out_of_order()),
        }
    }

    /// Reads one run of a collection of this kind into its root. `carry` is
    /// `None` for the first run, and `more` says another follows.
    ///
    /// # Errors
    ///
    /// [`CoreError::InvalidArgument`] for a run that does not follow the one
    /// before it, an empty run that another follows, or a carry this build
    /// did not produce.
    pub fn root_run(
        self,
        items: JsValue<'_>,
        carry: Option<&CollectionCarry>,
        more: bool,
    ) -> Result<KeyingResult<RootStep>, CoreError> {
        root_run(self, items, carry, more)
    }
}
