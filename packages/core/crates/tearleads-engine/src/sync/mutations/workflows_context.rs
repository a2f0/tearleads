//! What every container mutation works with, and how it accepts a folder.

use std::borrow::Cow;
use std::cell::RefCell;
use std::fmt;

use serde_json::Value;
use tearleads_client::ports::{ClockPort, HttpPort, StoragePort};
use tearleads_core::canonical::{StringMap, StringSet};
use zeroize::Zeroizing;

use super::super::SyncError;
use super::super::crypto_kek_seal::ContainerKekKeyringEntryInput;
use super::super::http::SyncHttpClient;
use super::super::projections::query_container_writer_projections;
use super::super::projections_wire::{DecodedContainerProjectionItem, HeldProjectionCitations};
use super::super::recipient_checkpoints::RecipientCheckpoints;
use super::super::root_founders::Founders;
use super::super::step_projection_checkpoints::{
    accept_container_projection, container_projection_is_current,
};
use super::super::vouched_users::accept_signed_document;
use super::author::{ContainerMutationAuthor, GroupPrincipalPolicyRef, UserEncryptionTarget};
use super::plan_helpers::read_projection_leaf_wire;
use super::plan_rekey::ContainerRotationPlanInput;
use super::projection_verify::{ContainerProjectionWire, DocumentProjectionWire};
use super::wraps::CallerUnwrapKeys;
use crate::sync::crawl::refused_folder::explain_refused_folder;
use crate::sync::runner::executor_types::SignedAccessSideEffects;
use crate::sync::transport::lane_ports::SyncLanePorts;
use crate::sync::trust::parse::trust_projection_parse::DocumentProjectionWire as TrustDocumentProjectionWire;
use crate::sync::trust::served_organization::ServedProjectionRef;

/// Shared author identity, unwrap keys, verified recipient directories, and
/// timestamp passed into container mutation workflows.
pub struct ContainerMutationContext<'a> {
    /// Author signer identity and ML-DSA-87 signing keypair.
    pub author: &'a ContainerMutationAuthor,
    /// Caller ML-KEM-1024 secret keys for unwrapping container KEKs.
    pub caller_keys: &'a CallerUnwrapKeys,
    /// Verified current user encryption targets indexed by `userId`.
    pub user_targets: &'a StringMap<UserEncryptionTarget>,
    /// Verified user device-chain histories indexed by `userId`, when backed by a live executor.
    pub user_chain_histories: Option<&'a StringMap<super::super::TrustedUserChainHistory>>,
    /// Verified current group principal policies indexed by `principalId`.
    pub group_policies: &'a StringMap<GroupPrincipalPolicyRef>,
    /// Groups of the organization that the caller could not read, if it goes on without
    /// them. A folder whose signer may have access through one of them is refused, but not
    /// as a security incident.
    pub unread_groups: Option<&'a StringSet>,
    /// Trusted ML-DSA-87 public keys for verifying projections.
    pub signer_public_keys: &'a super::super::WriterKeyMap,
    /// Optional collector for signed-access side effects produced while accepting projections.
    pub signed_access_sink: Option<&'a RefCell<SignedAccessSideEffects>>,
    /// Current ISO-8601 UTC timestamp for signatures and SQLite rows.
    pub now_iso: &'a str,
}

impl ContainerMutationContext<'_> {
    /// Builds a [`ContainerRotationPlanInput`] borrowing this mutation context.
    #[must_use]
    pub fn rotation_input<'b>(
        &'b self,
        projection: ContainerProjectionWire<'b>,
        keyring_entries_override: Option<&'b [ContainerKekKeyringEntryInput]>,
        checkpoints: &'b RecipientCheckpoints,
        known_keks: &'b StringMap<Zeroizing<[u8; 32]>>,
    ) -> ContainerRotationPlanInput<'b> {
        ContainerRotationPlanInput {
            projection: projection.as_raw(),
            keyring_entries_override,
            author: self.author,
            caller_keys: self.caller_keys,
            user_targets: self.user_targets,
            group_policies: self.group_policies,
            checkpoints,
            known_keks,
            signed_at: self.now_iso,
        }
    }

    /// Loads [`RecipientCheckpoints`] and attaches `user_chain_histories` when available.
    ///
    /// # Errors
    /// Returns [`SyncError::Repo`] if the database cannot be read.
    pub fn load_checkpoints<S: StoragePort + ?Sized>(
        &self,
        storage: &mut S,
    ) -> Result<RecipientCheckpoints, SyncError> {
        let checkpoints = RecipientCheckpoints::load(storage)?;
        Ok(match self.user_chain_histories {
            Some(histories) => checkpoints.with_user_histories(histories),
            None => checkpoints,
        })
    }

    /// See [`accept_container_projection`].
    pub(crate) fn accept<S: StoragePort + ?Sized>(
        &self,
        storage: &mut S,
        projection: ContainerProjectionWire<'_>,
    ) -> Result<(), SyncError> {
        let accepted = accept_container_projection(
            storage,
            crate::sync::ServedProjectionRef::from_wire(projection.as_raw()),
            self.author,
            self.signer_public_keys,
            self.group_policies,
            self.now_iso,
        );
        match accepted {
            Ok(side_effects) => {
                if let Some(sink) = self.signed_access_sink {
                    sink.borrow_mut().merge(side_effects);
                }
                Ok(())
            }
            Err(err) => Err(match self.unread_groups {
                Some(unread) => explain_refused_folder(
                    storage,
                    err,
                    ServedProjectionRef::from_wire(projection.as_raw()),
                    &self.author.organization_id,
                    self.group_policies,
                    unread,
                ),
                None => err,
            }),
        }
    }

    /// Persists verified caller access from an acknowledged local projection
    /// (such as a committed move, rekey, revoke, or create) and merges any
    /// side effects into [`Self::signed_access_sink`].
    pub(crate) fn confirm_signed_access<S: StoragePort + ?Sized>(
        &self,
        storage: &mut S,
        projection: ContainerProjectionWire<'_>,
    ) -> Result<(), SyncError> {
        let side_effects =
            super::super::containers::container_roles::confirm_signed_projection_access(
                storage,
                super::super::containers::container_roles::VerifiedAccessProjectionRef::from_verified(
                    projection.as_raw(),
                ),
                &self.author.signer_user_id,
                self.group_policies,
                None,
                self.now_iso,
            )?;
        if let Some(sink) = self.signed_access_sink {
            sink.borrow_mut().merge(side_effects);
        }
        Ok(())
    }

    /// [`Self::accept`] for a document and the containers it is linked to, whose
    /// keys its next key is wrapped to.
    pub(crate) fn accept_document<S: StoragePort + ?Sized>(
        &self,
        storage: &mut S,
        projection: DocumentProjectionWire<'_>,
    ) -> Result<(), SyncError> {
        accept_signed_document(
            storage,
            &Founders::known_to(self.author, false),
            TrustDocumentProjectionWire::from_wire(projection.as_raw()),
            self.signer_public_keys,
            self.group_policies,
            self.now_iso,
        )
    }

    /// Accepts a projection the caller already held using the I/O handles in `ports`.
    #[inline]
    pub(in crate::sync::mutations) fn accept_held_on_lane<'p, S, H, K, C, R>(
        &self,
        ports: &mut SyncLanePorts<'_, '_, S, H, C, K, R>,
        projection: Cow<'p, Value>,
    ) -> Result<Cow<'p, Value>, SyncError>
    where
        S: StoragePort + ?Sized,
        H: HttpPort + ?Sized,
        K: ClockPort + ?Sized,
        C: tearleads_client::ports::BulkCryptoPort + ?Sized,
        R: tearleads_client::ports::RngPort + ?Sized,
    {
        self.accept_held(
            ports.storage,
            ports.client,
            ports.held_citations,
            projection,
        )
    }

    /// Accepts a projection the caller already held. If this device has moved
    /// past it since, that is not the server's doing, so this asks the server
    /// once more and accepts only that answer.
    pub(crate) fn accept_held<'p, S, H, K>(
        &self,
        storage: &mut S,
        client: &mut SyncHttpClient<'_, H, K>,
        held: &mut HeldProjectionCitations,
        projection: Cow<'p, Value>,
    ) -> Result<Cow<'p, Value>, SyncError>
    where
        S: StoragePort + ?Sized,
        H: HttpPort + ?Sized,
        K: ClockPort + ?Sized,
    {
        let proj_wire = ContainerProjectionWire::from_wire(&projection);
        if !container_projection_is_current(
            storage,
            crate::sync::ServedProjectionRef::from_wire(projection.as_ref()),
        )? {
            let container_id = read_projection_leaf_wire(proj_wire)?.container_id;
            return fetch_single_container_projection(storage, client, held, container_id, self)
                .map(Cow::Owned);
        }
        self.accept(storage, proj_wire)?;
        Ok(projection)
    }
}

impl fmt::Debug for ContainerMutationContext<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ContainerMutationContext")
            .field("author", &self.author)
            .field("caller_keys", &self.caller_keys)
            .field("user_targets_count", &self.user_targets.len())
            .field("group_policies_count", &self.group_policies.len())
            .field("signer_public_keys_count", &self.signer_public_keys.len())
            .field("now_iso", &self.now_iso)
            .finish()
    }
}

/// Fetches one container and accepts it, like
/// [`accept_container_projection`].
pub(crate) fn fetch_single_container_projection<S, H, K>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    held: &mut HeldProjectionCitations,
    container_id: &str,
    ctx: &ContainerMutationContext<'_>,
) -> Result<Value, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let projection = query_single_container_projection(storage, client, held, container_id)?;
    ctx.accept(storage, ContainerProjectionWire::from_wire(&projection))?;
    Ok(projection)
}

/// Fetches one container. Nothing has verified the answer.
pub(crate) fn query_single_container_projection<S, H, K>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    held: &mut HeldProjectionCitations,
    container_id: &str,
) -> Result<Value, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let ids = [container_id.to_owned()];
    for item in query_container_writer_projections(storage, client, &ids, held)?.results {
        match item {
            DecodedContainerProjectionItem::Projection {
                container_id: cid,
                projection,
                ..
            } if cid == container_id => return Ok(projection),
            DecodedContainerProjectionItem::Failure {
                container_id: cid,
                failure,
                ..
            } if cid == container_id => {
                return Err(failure.into());
            }
            _ => {}
        }
    }
    Err(SyncError::Protocol(format!(
        "container writer projection query omitted {container_id}"
    )))
}
