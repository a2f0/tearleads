//! Which folder is the root of an organization, as this install has verified it.
//!
//! The answer to a sign-in or a session renewal names a root folder, and nobody
//! signs that answer. New documents go to the root, so a served id counts only
//! when the signed history of that folder proves it
//! (`SystemDestination.tla::RefuseRootSwap`). This module is the one place that
//! decides which signature an organization's root needs.

use tearleads_client::ports::{ClockPort, HttpPort, StoragePort};
use tearleads_client::repos::containers::{
    ContainerRecord, VerifiedSessionRoot, get_verified_root_signer, list_all_containers,
    list_verified_organization_roots, upsert_verified_session_root,
};
use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, get_trusted_user_identity_pin,
};
use tearleads_client::repos::incidents::{
    SecurityIncidentWrite, append_security_incident, has_security_incident,
};
use tearleads_core::canonical::StringMap;

use crate::sync::SyncError;
use crate::sync::crawl::local_root_reconcile::{
    is_personal_root, organization_root, parse_container_projection_lineage,
    parse_lineage_bundle_map, require_personal_root, root_creator_in_history,
    verify_root_projection, verify_root_reconciliation_target,
};
use crate::sync::ids::{ContainerId, OrganizationId};
use crate::sync::proj::projections_wire::HeldProjectionCitations;
use crate::sync::runner::executor::DefaultSyncLaneExecutor;
use crate::sync::runner::executor_trust::fetch_and_verify_available_container_projection;
use crate::sync::transport::http::SyncHttpClient;
#[path = "session_root_proof.rs"]
pub(crate) mod proof;

pub use self::proof::{
    PersonalRootProofBackfill, backfill_personal_root_proof_from_stored_manifests,
    verify_personal_root_proof,
};
use self::proof::{
    load_verified_container_manifest_bundles, record_personal_root_proof_from_projection,
    verified_personal_root_proof_creator,
};
use crate::sync::steps::policy::step_projection_checkpoints::keying_incident_code;
use crate::sync::steps::repair::step_repair_parse::VerifiedContainerProjectionRef;

const ROOT_INCIDENT_OPERATION: &str = "session.root.acknowledge";

/// Whose signature the creation of an organization's root has to carry.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RootAuthority<'a> {
    /// The user's personal organization, as its id shows. The user signed the root,
    /// and this install pinned that user's identity from keys of its own, not from
    /// the server.
    Owner(&'a str),
    /// An organization that somebody else may have founded. The root verified
    /// first is kept. A rule about who may sign it belongs here.
    FirstVerified,
}

/// Whether this install pinned the identity of `user_id` from its own keys. A
/// pin that only repeats what the server said proves nothing about a signer.
///
/// # Errors
/// Returns [`SyncError`] when the pin cannot be read.
pub fn own_identity_is_pinned<S: StoragePort + ?Sized>(
    storage: &mut S,
    trust_domain: &str,
    user_id: &str,
) -> Result<bool, SyncError> {
    Ok(
        get_trusted_user_identity_pin(storage, trust_domain, user_id)?
            .is_some_and(|pin| pin.provenance == IdentityPinProvenance::SelfPin),
    )
}

/// Refuses to act on a user's own signature before that identity is pinned.
pub(in crate::sync) fn require_own_identity_pin<S: StoragePort + ?Sized>(
    storage: &mut S,
    trust_domain: &str,
    user_id: &str,
) -> Result<(), SyncError> {
    if own_identity_is_pinned(storage, trust_domain, user_id)? {
        return Ok(());
    }
    // Not a refusal: it says nothing about the folder the server named.
    Err(SyncError::protocol(
        "the user's own identity is not pinned on this install",
    ))
}

/// Whether the row stands at the top of the tree and is no system folder.
fn is_root_row(container: &ContainerRecord) -> bool {
    container.parent_id.is_none() && container.system_slot.as_deref().is_none_or(str::is_empty)
}

/// Where this install knows a verified root from.
enum KnownRoot {
    Recorded(String),
    /// Only from the manifests it verified in earlier work. Old ones are dropped.
    InHistory(VerifiedSessionRoot),
}

/// The verified root of `organization_id`, or `None` while this install has not
/// verified one. It needs no network and writes nothing.
///
/// # Errors
/// Returns [`SyncError`] when the local records cannot be read.
pub fn known_organization_root<S: StoragePort + ?Sized>(
    storage: &mut S,
    trust_domain: &str,
    organization_id: &str,
    authority: RootAuthority<'_>,
) -> Result<Option<String>, SyncError> {
    let known = find_known_root(storage, trust_domain, organization_id, authority)?;
    Ok(known.map(|known| match known {
        KnownRoot::Recorded(root_id) => root_id,
        KnownRoot::InHistory(root) => root.container_id,
    }))
}

/// Like [`known_organization_root`]. It also records a root that is only known
/// from the stored history, so that the history may go.
///
/// # Errors
/// Returns [`SyncError`] when the local records cannot be read or written.
pub fn keep_known_organization_root<S: StoragePort + ?Sized>(
    storage: &mut S,
    trust_domain: &str,
    organization_id: &str,
    authority: RootAuthority<'_>,
) -> Result<Option<String>, SyncError> {
    Ok(
        match find_known_root(storage, trust_domain, organization_id, authority)? {
            Some(KnownRoot::Recorded(root_id)) => Some(root_id),
            Some(KnownRoot::InHistory(root)) => {
                upsert_verified_session_root(storage, &root)?;
                Some(root.container_id)
            }
            None => None,
        },
    )
}

fn find_known_root<S: StoragePort + ?Sized>(
    storage: &mut S,
    trust_domain: &str,
    organization_id: &str,
    authority: RootAuthority<'_>,
) -> Result<Option<KnownRoot>, SyncError> {
    let owner = match authority {
        RootAuthority::Owner(user_id) => {
            if !own_identity_is_pinned(storage, trust_domain, user_id)? {
                return Ok(None);
            }
            Some(user_id)
        }
        RootAuthority::FirstVerified => None,
    };
    let may_be_it = |root_id: &str| owner.is_none() || is_personal_root(organization_id, root_id);
    let recorded = list_verified_organization_roots(storage, organization_id, owner)?;
    if let Some(root) = recorded.into_iter().find(|root_id| may_be_it(root_id)) {
        return Ok(Some(KnownRoot::Recorded(root)));
    }
    for container in list_all_containers(storage)? {
        if container.organization_id == organization_id
            && is_root_row(&container)
            && may_be_it(&container.id)
        {
            let creator = match root_creator_on_record(storage, organization_id, &container.id)? {
                Some(creator) => Some(creator),
                None if owner.is_some() => verified_personal_root_proof_creator(
                    storage,
                    trust_domain,
                    organization_id,
                    &container.id,
                    None,
                )?,
                None => None,
            };
            if let Some(creator) = creator
                && owner.is_none_or(|user_id| user_id == creator)
            {
                let root = organization_root(organization_id, &container.id, &creator);
                return Ok(Some(KnownRoot::InHistory(root)));
            }
        }
    }
    Ok(None)
}

/// The root of the personal organization of this install's own user, for a page
/// without a session. A returning user finds their documents again before the
/// next sign-in, and a new device that has restored a backup carrying the user's
/// ML-DSA-87-signed root creation statement verifies it offline against
/// `root_signing_public_key`. Other organizations that the user founded may be
/// shared, so their roots do not count, even if the server hides the personal
/// one. `None` when several personal roots are on record: those of two users, or
/// a replaced one that is not cleared yet.
///
/// # Errors
/// Returns [`SyncError`] when the local records cannot be read.
pub fn own_root_on_record<S: StoragePort + ?Sized>(
    storage: &mut S,
    trust_domain: &str,
    root_signing_public_key: Option<&[u8]>,
) -> Result<Option<String>, SyncError> {
    let mut own_root = None;
    for container in list_all_containers(storage)? {
        if !is_root_row(&container) || !is_personal_root(&container.organization_id, &container.id)
        {
            continue;
        }
        let creator =
            match get_verified_root_signer(storage, &container.organization_id, &container.id)? {
                Some(creator) => Some(creator),
                None => root_creator_on_record(storage, &container.organization_id, &container.id)?,
            };
        let verified_from_local = match creator {
            Some(creator) => own_identity_is_pinned(storage, trust_domain, &creator)?,
            None => false,
        };
        let verified_from_proof = !verified_from_local
            && verified_personal_root_proof_creator(
                storage,
                trust_domain,
                &container.organization_id,
                &container.id,
                root_signing_public_key,
            )?
            .is_some();
        if (verified_from_local || verified_from_proof) && own_root.replace(container.id).is_some()
        {
            return Ok(None);
        }
    }
    Ok(own_root)
}

/// Who created a root that this install verified in earlier work, read from its
/// pinned manifest back to the first one. An install of an earlier version has
/// this history, but no verified root.
fn root_creator_on_record<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
    container_id: &str,
) -> Result<Option<String>, SyncError> {
    let Some((head_hash, bundles)) =
        load_verified_container_manifest_bundles(storage, organization_id, container_id)?
    else {
        return Ok(None);
    };
    // A missing or damaged row only means that the server has to be asked.
    let parsed_bundles = parse_lineage_bundle_map(&bundles);
    Ok(parsed_bundles.get(&head_hash).copied().and_then(|head| {
        root_creator_in_history(head, &parsed_bundles, container_id, organization_id).ok()
    }))
}

/// Decides which root the answer to a sign-in may name: the verified one, or
/// `None` while there is none. Another root than the verified one is refused and
/// recorded; an organization's root never changes.
///
/// # Errors
/// Returns [`SyncError`] when the local records cannot be read or written.
pub fn accept_served_root<S: StoragePort + ?Sized>(
    storage: &mut S,
    trust_domain: &str,
    user_id: &str,
    organization_id: &str,
    served_root_id: &str,
    now_iso: &str,
) -> Result<Option<String>, SyncError> {
    let known = keep_known_organization_root(
        storage,
        trust_domain,
        organization_id,
        RootAuthority::Owner(user_id),
    )?;
    if known.as_deref().is_some_and(|root| root != served_root_id) {
        record_refused_root(
            storage,
            trust_domain,
            organization_id,
            served_root_id,
            None,
            now_iso,
        )?;
    }
    Ok(known)
}

/// Records a refused root, once per folder: a server that names it again at
/// every renewal does not make it a new incident.
///
/// # Errors
/// Returns [`SyncError`] when the incident cannot be read or written.
pub fn record_refused_root<S: StoragePort + ?Sized>(
    storage: &mut S,
    trust_domain: &str,
    organization_id: &str,
    root_id: &str,
    code: Option<&str>,
    now_iso: &str,
) -> Result<(), SyncError> {
    if has_security_incident(
        storage,
        trust_domain,
        ROOT_INCIDENT_OPERATION,
        root_id,
        organization_id,
    )? {
        return Ok(());
    }
    let _ = append_security_incident(
        storage,
        &SecurityIncidentWrite {
            trust_domain: Some(trust_domain.to_owned()),
            code: code.unwrap_or("object_mismatch").to_owned(),
            operation: ROOT_INCIDENT_OPERATION.to_owned(),
            object_kind: "container".to_owned(),
            object_id: Some(root_id.to_owned()),
            organization_id: Some(organization_id.to_owned()),
            evidence_hashes: StringMap::new(),
            detected_at: now_iso.to_owned(),
            last_detected_at: now_iso.to_owned(),
            occurrence_count: 1,
        },
    )?;
    Ok(())
}

/// The incident code of an error that proves a served root wrong, or `None` for
/// an error that says nothing about it, such as a lost connection.
#[must_use]
pub fn root_refusal_code(err: &SyncError) -> Option<&'static str> {
    keying_incident_code(err).or(match err {
        SyncError::Crypto(_) => Some("object_mismatch"),
        _ => None,
    })
}

/// What the check of a root came to when nothing proved it wrong.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RootCheck {
    /// It is the organization's root, and this install remembers that.
    Verified,
    /// The server does not hand out the folder, which proves nothing about it.
    Unavailable,
}

/// Target scope and authority for [`verify_organization_root`].
#[derive(Debug, Clone, Copy)]
pub struct VerifyOrganizationRootTarget<'a> {
    /// Candidate root container identifier to fetch and verify.
    pub root_id: ContainerId<'a>,
    /// Owning organization identifier.
    pub organization_id: OrganizationId<'a>,
    /// Required signature authority for the root container.
    pub authority: RootAuthority<'a>,
    /// Current ISO-8601 wall-clock timestamp.
    pub now_iso: &'a str,
}

/// Fetches and verifies `target.root_id` and records it as the root of
/// `target.organization_id` when `target.authority` is satisfied.
///
/// # Errors
/// Returns [`SyncError::Crypto`] or [`SyncError::Keying`] when the folder is not
/// that root, or another [`SyncError`] on transport or storage failure.
pub fn verify_organization_root<S, H, K>(
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    held: &mut HeldProjectionCitations,
    target: VerifyOrganizationRootTarget<'_>,
) -> Result<RootCheck, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let VerifyOrganizationRootTarget {
        root_id,
        organization_id,
        authority,
        now_iso,
    } = target;
    let root_id = root_id.as_str();
    let organization_id = organization_id.as_str();
    let signer_user_id = exec.author().signer_user_id.clone();
    require_own_identity_pin(storage, client.api_origin(), &signer_user_id)?;
    if let RootAuthority::Owner(user_id) = authority
        && user_id != signer_user_id
    {
        require_own_identity_pin(storage, client.api_origin(), user_id)?;
    }
    let Some(projection) = fetch_and_verify_available_container_projection(
        exec, storage, client, held, root_id, now_iso,
    )?
    else {
        return Ok(RootCheck::Unavailable);
    };
    let lineage = parse_container_projection_lineage(&projection);
    let verified = match authority {
        RootAuthority::Owner(user_id) => {
            require_personal_root(organization_id, root_id)?;
            verify_root_reconciliation_target(&lineage, root_id, organization_id, user_id)?
        }
        RootAuthority::FirstVerified => verify_root_projection(&lineage, root_id, organization_id)?,
    };
    upsert_verified_session_root(storage, &verified)?;
    if let RootAuthority::Owner(user_id) = authority {
        record_personal_root_proof_from_projection(
            storage,
            client.api_origin(),
            VerifiedContainerProjectionRef::from_verified(&projection),
            organization_id,
            root_id,
            user_id,
            now_iso,
        )?;
    }
    Ok(RootCheck::Verified)
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use tearleads_client::ports::{HttpPort, HttpRequest, HttpResponse, PortError};
    use tearleads_client::repos::RepoError;
    use tearleads_client::schema::ensure_full_database_schema;
    use tearleads_sqlite::NativeSqliteConnection;

    use super::{
        RootAuthority, VerifyOrganizationRootTarget, root_refusal_code, verify_organization_root,
    };
    use crate::sync::SyncError;
    use crate::sync::executor::DefaultSyncLaneExecutor;
    use crate::sync::http::SyncHttpClient;
    use crate::sync::mutations::wraps::CallerUnwrapKeys;
    use crate::sync::projections_wire::HeldProjectionCitations;
    use crate::sync::steps::step_machine_repair_fixture::TestActor;
    use crate::test_support::FixedClock;

    struct NoHttp;

    impl HttpPort for NoHttp {
        fn send(&mut self, _req: &HttpRequest) -> Result<HttpResponse, PortError> {
            Err(PortError::Network("unexpected HTTP call".to_owned()))
        }
    }

    #[test]
    fn false_group_policy_is_classified_as_a_root_refusal() {
        let err = SyncError::Repo(RepoError::false_group_policy(
            "org-1".to_owned(),
            "grp-1".to_owned(),
        ));
        assert_eq!(root_refusal_code(&err), Some("unauthorized"));
    }

    #[test]
    fn verify_organization_root_requires_own_identity_pin_for_first_verified() {
        let mut storage = NativeSqliteConnection::open_memory().unwrap();
        ensure_full_database_schema(&mut storage, 1_000).unwrap();
        let actor = TestActor::new(91, "org-own", "user-own", "dev-own");
        let mut exec =
            DefaultSyncLaneExecutor::new(actor.author, CallerUnwrapKeys::default(), "documents", 1);
        let mut http = NoHttp;
        let clock = FixedClock(1_000);
        let mut client = SyncHttpClient::new("https://api.example", &mut http, &clock).unwrap();
        let mut held = HeldProjectionCitations::default();
        let err = verify_organization_root(
            &mut exec,
            &mut storage,
            &mut client,
            &mut held,
            VerifyOrganizationRootTarget {
                root_id: super::ContainerId::new("root-other"),
                organization_id: super::OrganizationId::new("org-other"),
                authority: RootAuthority::FirstVerified,
                now_iso: "2026-04-01T00:00:00.000Z",
            },
        )
        .unwrap_err();
        assert!(
            matches!(err, SyncError::Protocol(ref msg) if msg.contains("not pinned")),
            "got {err:?}"
        );
    }
}
