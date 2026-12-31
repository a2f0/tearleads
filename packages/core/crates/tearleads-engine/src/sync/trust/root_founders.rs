//! Ties each root folder to the organization it names.
//!
//! Whoever runs the server can sign a root folder with the ID of someone else's
//! organization and give this user access to it. Only the organization's own
//! signed policy shows that it did not make the folder: the user who founds an
//! organization signs the first state of its policy and the first event of each of
//! its root folders.
//!
//! No honest organization breaks this, because the API enforces it: founding requires
//! the same user, device and key for both (`provisionOrganizationRootContainer.ts`,
//! `provisionOrganizationValidation.ts`), and `containerStructure.ts` refuses every
//! other folder without a parent, except the metadata root that founding makes.
//! Whoever changes one of them has to change this rule first.
//!
//! This is asked once, before this device has a checkpoint of the root. Folders
//! below a root follow from it, as each names its parent.

use serde_json::Value;
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::checkpoints::get_access_manifest_checkpoint;
use tearleads_client::repos::principal_policy::get_current_principal_policy_bundle;
use tearleads_core::canonical::{StringMap, StringSet};
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};

use crate::sync::SyncError;
use crate::sync::crawl::local_root_reconcile::{
    parse_container_lineage_bundle, parse_lineage_bundle_ref_map, trace_create_manifest_bundle,
};
use crate::sync::documents::document_stale_heal_support::req_field;
use crate::sync::mutations::author::ContainerMutationAuthor;
use crate::sync::trust::recipient_checkpoints::Recipient;
use crate::sync::trust::served_organization::hold_to_known_organization;

const REFUSAL: &str = "a root folder is not by the founder of its organization: ";

/// The server's code for an organization that wants two factors of this user.
pub(crate) const NEEDS_TWO_FACTORS: &str = "organization_two_factor_required";

/// What came of asking for an organization's policy.
#[derive(Debug, Clone)]
pub(in crate::sync) enum Founder {
    /// The user who signed its first state.
    Known(String),
    /// The server sent one that does not verify.
    Refused(KeyingRefusal),
    /// The request failed. The folder has to wait.
    Unread,
    /// The answer cannot be checked at all, which says nothing about the folder.
    Unusable(String),
    /// The user has to sign in with two factors first, with the server's message.
    NeedsTwoFactors(String),
}

/// Who is known to have founded which organization.
#[derive(Debug, Default)]
pub(in crate::sync) struct Founders {
    user_id: String,
    key_fingerprint: String,
    /// Whether the keys known for `user_id` are from this user and not from the server.
    identity_is_own: bool,
    /// By organization, as far as this pass asked.
    pub(in crate::sync) asked: StringMap<Founder>,
}

/// A root folder that this device has no checkpoint of.
struct NewRoot<'p> {
    organization_id: &'p str,
    root_id: &'p str,
    /// The folder at the other end of the path.
    folder_id: &'p str,
    created_by: &'p str,
}

impl Founders {
    /// What the user of `author` signed needs no policy: the server cannot make
    /// that up. Keys other than `author`'s are the user's only if
    /// `identity_is_own`.
    pub(in crate::sync) fn known_to(
        author: &ContainerMutationAuthor,
        identity_is_own: bool,
    ) -> Self {
        Self {
            user_id: author.signer_user_id.clone(),
            key_fingerprint: author.signer_key_fingerprint(),
            identity_is_own,
            asked: StringMap::new(),
        }
    }

    fn made(&self, event: &Value) -> bool {
        let field = |name| event.get(name).and_then(Value::as_str);
        field("signerUserId") == Some(self.user_id.as_str())
            && (self.identity_is_own
                || field("signerKeyFingerprint") == Some(self.key_fingerprint.as_str()))
    }

    /// The root folders on the paths of `projection` that need a proof.
    fn new_roots<'p, S: StoragePort + ?Sized>(
        &self,
        storage: &mut S,
        projection: &'p Value,
    ) -> Result<Vec<NewRoot<'p>>, SyncError> {
        let (opened, closed, history) = if projection.get("documentManifest").is_some() {
            (
                list_of(projection, "authorizingContainerPaths"),
                // Folders that this user cannot open are served without their keys.
                list_of(projection, "linkedContainerPublicPaths"),
                list_of(projection, "documentContainerManifestHistory"),
            )
        } else {
            (std::slice::from_ref(projection), &[][..], &[][..])
        };
        let mut seen: StringMap<StringSet> = StringMap::new();
        let mut new = Vec::new();
        for container in opened.iter().chain(closed) {
            let path = list_of(container, "path");
            let Some((root, folder)) = path.first().zip(path.last()) else {
                continue;
            };
            let (root_id, organization_id) = identity_of(root)?;
            if seen
                .get_or_insert_default(organization_id)
                .is_some_and(|roots| roots.insert_str(root_id))
                && get_access_manifest_checkpoint(storage, "container", organization_id, root_id)?
                    .is_none()
            {
                new.push((root, folder));
            }
        }
        let mut found = Vec::new();
        if new.is_empty() {
            return Ok(found);
        }
        let states = verified_states(opened, closed, history)?;
        let parsed_states = parse_lineage_bundle_ref_map(&states);
        for (root, folder) in new {
            let (root_id, organization_id) = identity_of(root)?;
            let first = trace_create_manifest_bundle(
                parse_container_lineage_bundle(root),
                &parsed_states,
                root_id,
            )?;
            let event = first
                .raw()
                .get("event")
                .map(|it| it.get("event").unwrap_or(it));
            let event = event.unwrap_or(&Value::Null);
            if !self.made(event) {
                found.push(NewRoot {
                    organization_id,
                    root_id,
                    folder_id: identity_of(folder)?.0,
                    created_by: req_field(event, "signerUserId", "container.create")?,
                });
            }
        }
        Ok(found)
    }

    /// The organizations whose policy has to be read before
    /// [`check_organization`] can judge `projections`. Nothing has verified those yet.
    pub(in crate::sync) fn to_ask<S: StoragePort + ?Sized>(
        &self,
        storage: &mut S,
        projections: &[&Value],
    ) -> Result<StringSet, SyncError> {
        let mut organizations = StringSet::new();
        for projection in projections {
            let roots = match self.new_roots(storage, projection) {
                Err(err @ (SyncError::Repo(_) | SyncError::Port(_))) => return Err(err),
                // A projection that cannot be read is refused when it is verified.
                roots => roots.unwrap_or_default(),
            };
            for root in roots {
                if stored_founder(storage, root.organization_id)?.is_none() {
                    let _ = organizations.insert(root.organization_id.to_owned());
                }
            }
        }
        Ok(organizations)
    }

    /// The organizations whose policy this pass read to accept `projection`.
    pub(in crate::sync) fn relied_on<S: StoragePort + ?Sized>(
        &self,
        storage: &mut S,
        projection: &Value,
    ) -> Result<Vec<String>, SyncError> {
        let roots = self.new_roots(storage, projection)?;
        Ok(roots
            .into_iter()
            .map(|root| root.organization_id.to_owned())
            .filter(|id| self.asked.contains_key(id))
            .collect())
    }
}

/// Refuses a verified folder or document that this device knows in another
/// organization, or whose root folder is new here and not by the founder of the
/// organization that it names.
///
/// # Errors
/// Returns [`SyncError::Keying`] for either, [`SyncError::RecipientBehind`] if
/// nothing tells who founded the organization, which is no fault of the folder, the
/// server's refusal if the organization wants two factors of this user, or another
/// [`SyncError`] if the projection is malformed or storage fails.
pub(in crate::sync) fn check_organization<S: StoragePort + ?Sized>(
    storage: &mut S,
    founders: &Founders,
    projection: &Value,
) -> Result<(), SyncError> {
    let _ = hold_to_known_organization(storage, projection)?;
    check_new_roots(storage, founders, projection)
}

fn check_new_roots<S: StoragePort + ?Sized>(
    storage: &mut S,
    founders: &Founders,
    projection: &Value,
) -> Result<(), SyncError> {
    for root in founders.new_roots(storage, projection)? {
        let founder = match founders.asked.get(root.organization_id) {
            Some(Founder::Known(founder)) => founder.clone(),
            Some(Founder::Refused(refusal)) => return Err(refusal.clone().into()),
            Some(Founder::Unread) => {
                let organization = Recipient::Organization(root.organization_id.to_owned());
                return Err(SyncError::RecipientBehind(organization));
            }
            // Not a refusal: a queued change waits, and the user learns why.
            Some(Founder::Unusable(message)) => return Err(SyncError::Protocol(message.clone())),
            Some(Founder::NeedsTwoFactors(message)) => {
                return Err(SyncError::http_status(
                    403,
                    Some(NEEDS_TWO_FACTORS.to_owned()),
                    message.clone(),
                    None,
                    None,
                ));
            }
            None => stored_founder(storage, root.organization_id)?.ok_or_else(|| {
                SyncError::RecipientBehind(Recipient::Folder(root.folder_id.to_owned()))
            })?,
        };
        if founder != root.created_by {
            return Err(SyncError::Keying(KeyingRefusal::verification(
                KeyingVerificationCode::SignerMismatch,
                format!("{REFUSAL}{}/{}", root.organization_id, root.root_id),
            )));
        }
    }
    Ok(())
}

fn list_of<'p>(value: &'p Value, name: &str) -> &'p [Value] {
    let list = value.get(name).and_then(Value::as_array);
    list.map_or(&[][..], Vec::as_slice)
}

/// The states that the folders of a projection were verified with, by hash.
///
/// The server can add fields that nothing verifies, and put a copy of a state there
/// which names someone else. So this reads only what the verification reads:
/// the paths, the key levels of `opened` folders and `history`. Two different copies
/// of a state are refused, because only one of them was verified.
fn verified_states<'p>(
    opened: &'p [Value],
    closed: &'p [Value],
    history: &'p [Value],
) -> Result<StringMap<&'p Value>, SyncError> {
    let paths = opened.iter().chain(closed).map(|it| list_of(it, "path"));
    let levels = opened.iter().flat_map(|it| list_of(it, "containerKeks"));
    let levels = levels.map(|level| list_of(level, "containerManifestHistory"));
    let mut states = StringMap::new();
    for state in paths.chain(levels).chain([history]).flatten() {
        let Some(hash) = state.get("manifestHash").and_then(Value::as_str) else {
            continue;
        };
        if states
            .insert(hash.to_owned(), state)
            .is_some_and(|other| other != state)
        {
            return Err(SyncError::Crypto(format!(
                "conflicting container manifest bundle bytes for {hash}"
            )));
        }
    }
    Ok(states)
}

/// The organization and the new root folder that were refused with `err`.
pub(in crate::sync) fn refused_root(err: &SyncError) -> Option<(&str, &str)> {
    match err {
        SyncError::Keying(refusal) => refusal.message.strip_prefix(REFUSAL)?.split_once('/'),
        _ => None,
    }
}

fn identity_of(bundle: &Value) -> Result<(&str, &str), SyncError> {
    let state = bundle
        .get("state")
        .ok_or_else(|| SyncError::protocol("container path bundle missing state"))?;
    Ok((
        req_field(state, "containerId", "container path bundle.state")?,
        req_field(state, "organizationId", "container path bundle.state")?,
    ))
}

/// Who signed the first state of the policy that this device verified and stored.
fn stored_founder<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
) -> Result<Option<String>, SyncError> {
    let stored = get_current_principal_policy_bundle(storage, "organization", organization_id)?;
    let Some(stored) = stored else {
        return Ok(None);
    };
    let parse = |json: &str| serde_json::from_str::<Value>(json).unwrap_or_default();
    let previous = parse(&stored.previous_states_json);
    let first = match previous.pointer("/0/state") {
        Some(first) => first.clone(),
        None => parse(&stored.current_state_json),
    };
    let is_first = first.get("version").and_then(Value::as_u64) == Some(1);
    let signer = first.get("signerUserId").and_then(Value::as_str);
    Ok(signer.filter(|_| is_first).map(str::to_owned))
}

#[cfg(test)]
#[path = "first_sight_tests.rs"]
mod first_sight_tests;

#[cfg(test)]
#[path = "refused_roots_tests.rs"]
mod refused_roots_tests;

#[cfg(test)]
#[path = "root_founders_rule_tests.rs"]
mod root_founders_rule_tests;

#[cfg(test)]
#[path = "root_founders_tests.rs"]
mod root_founders_tests;
