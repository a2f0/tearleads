//! Simulated organization read-model v6 state, founding policy authoring,
//! multi-user member admission, compound policy commit, and SQLite persistence.

use serde_json::{Value, json};
use tearleads_client::ports::{RngPort, StoragePort};
use tearleads_client::repos::checkpoints::{
    advance_principal_policy_checkpoint, pin_principal_policy_owner,
};
use tearleads_client::repos::principal_policy::{
    PrincipalPolicyBundle, save_current_principal_policy_bundle,
};
use tearleads_client::repos::run_in_savepoint;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::identity::user_identity_bundle_fingerprint;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_engine::admin::org_read_model::apply_provisioned_read_model_snapshot;
use tearleads_engine::admin::policy_history::{
    PersistPolicyHistoryIndexInput, persist_verified_policy_history_index,
};
use tearleads_engine::admin::policy_mutations::{
    AddGroupMemberInput, GroupPolicyUpdateContext, InitialGroupPolicyInput, InitialOrgPolicyInput,
    MemberEncryptionTarget, OrgDirectorySuccessorInput, OrganizationAuthorityDescriptor,
    PrincipalProjectionEntry, PrincipalSigner, build_add_group_member_policy,
    build_initial_group_policy, build_initial_organization_policy,
    build_organization_directory_successor_policy,
};
use tearleads_engine::auth::device_enrollment::RootKeyMaterial;
use tearleads_engine::sync::crypto::derive_user_encryption_key_pair;
use tearleads_engine::sync::document_write::random_uuid_v4;
use tearleads_engine::sync::recipient_checkpoints::RecipientCheckpoints;
use tearleads_engine::sync::{SyncError, hex_lower};

use crate::server_http::SIM_API_ORIGIN;
pub use crate::server_org_read_model_wire::SimPolicyVersion;

/// Parameters for adding a new member to a simulated organization read model.
pub(crate) struct SimAddMemberInput<'a> {
    pub(crate) checkpoints: RecipientCheckpoints,
    pub(crate) founder: (&'a RootKeyMaterial, &'a MemberEncryptionTarget, &'a [u8]),
    pub(crate) new_member: (&'a RootKeyMaterial, &'a MemberEncryptionTarget),
    pub(crate) now_iso: &'a str,
}

/// Directory entry for one organization member served by the read model.
#[derive(Debug, Clone)]
pub struct SimOrgDirectoryUser {
    /// Member user ID.
    pub user_id: String,
    /// Root ML-DSA-87 signing key fingerprint.
    pub signing_key_fingerprint: String,
    /// Root ML-KEM-1024 encapsulation key fingerprint.
    pub encapsulation_key_fingerprint: String,
    /// Whether this member is the personal-organization owner.
    pub is_personal_owner: bool,
    /// Latest user key epoch.
    pub user_key_epoch: u64,
    /// Member's device-chain state hash used when wrapping successor principal keys.
    pub user_device_state_hash: String,
    /// Member's ML-KEM-1024 public encryption key for wrapping successor principal keys.
    pub encryption_public_key: Vec<u8>,
}

/// Simulated server state for one organization's read model and versioned
/// principal policies (`Admins`, `Members`, `Organization`).
#[derive(Debug, Clone)]
pub struct SimOrgReadModel {
    /// Owning organization identifier.
    pub organization_id: String,
    /// Founding user identifier.
    pub user_id: String,
    /// Directory members in the organization.
    pub directory_users: Vec<SimOrgDirectoryUser>,
    /// Versioned `Admins` group policy chain (v1..=current).
    pub admin_versions: Vec<SimPolicyVersion>,
    /// Versioned `Members` group policy chain (v1..=current).
    pub member_versions: Vec<SimPolicyVersion>,
    /// Versioned `Organization` policy chain (v1..=current).
    pub org_versions: Vec<SimPolicyVersion>,
    /// Monotonic read-model cursor sequence (`>= 1`).
    pub cursor_seq: u64,
    /// Timestamp used for founding snapshot rows.
    pub now_iso: String,
}

/// Genesis device-chain seed inputs for [`SimOrgReadModel::build_founding`].
pub struct FoundingOrgSeed<'a> {
    /// Founding user's root key material.
    pub root_keys: &'a RootKeyMaterial,
    /// Genesis user device-chain state hash.
    pub genesis_device_state_hash: &'a str,
    /// Epoch-1 user encryption key secret.
    pub epoch1_secret: &'a [u8; 32],
    /// Timestamp used for founding policies and snapshot rows.
    pub now_iso: &'a str,
}

impl std::fmt::Debug for FoundingOrgSeed<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("FoundingOrgSeed").finish_non_exhaustive()
    }
}

impl SimOrgReadModel {
    /// Builds real signed founding v1 policies (`Admins`, `Members`,
    /// `Organization`) for a simulated personal organization.
    ///
    /// # Errors
    /// Returns [`SyncError`] if signing or RNG fails.
    pub fn build_founding<S: StoragePort + ?Sized, R: RngPort + ?Sized>(
        db: &mut S,
        rng: &mut R,
        user_id: &str,
        organization_id: &str,
        seed: &FoundingOrgSeed<'_>,
    ) -> Result<Self, SyncError> {
        let FoundingOrgSeed {
            root_keys,
            genesis_device_state_hash,
            epoch1_secret,
            now_iso,
        } = *seed;
        let admin_group_id = random_uuid_v4(rng)?;
        let member_group_id = random_uuid_v4(rng)?;
        let signing_fp = hex_lower(&sha256_bytes(&root_keys.signing_public_key));
        let enc_fp = hex_lower(&sha256_bytes(&root_keys.recovery_public_key));
        let founder_enc = derive_user_encryption_key_pair(epoch1_secret)?;
        let founder_proj = PrincipalProjectionEntry {
            user_id: user_id.to_owned(),
            role: "admin".to_owned(),
            identity_bundle_fingerprint: user_identity_bundle_fingerprint(
                SIM_API_ORIGIN,
                user_id,
                &root_keys.signing_public_key,
                &root_keys.recovery_public_key,
            ),
        };
        let founder_target = MemberEncryptionTarget {
            user_id: user_id.to_owned(),
            user_device_state_hash: genesis_device_state_hash.to_owned(),
            user_key_epoch: 1,
            public_key: founder_enc.public_key,
        };
        let signer = PrincipalSigner {
            user_id,
            device_id: "root",
            signing_public_key: &root_keys.signing_public_key,
            signing_secret_key: &root_keys.signing_secret_key,
            checkpoints: RecipientCheckpoints::load_with_identities(db)?,
        };
        let admin_payload =
            encode_canonical_base64(br#"{"format":"group-metadata-v1","role":"admins"}"#);
        let member_payload =
            encode_canonical_base64(br#"{"format":"group-metadata-v1","role":"members"}"#);
        let mut init_group = |group_id: &str, payload_ciphertext: &str| {
            build_initial_group_policy(
                rng,
                &signer,
                &InitialGroupPolicyInput {
                    group_id,
                    payload_ciphertext,
                    initial_projection: std::slice::from_ref(&founder_proj),
                    initial_member_targets: std::slice::from_ref(&founder_target),
                    initial_grants: &[],
                    external_authority: None,
                    signed_at: now_iso,
                },
            )
        };
        let admin_out = init_group(&admin_group_id, &admin_payload)?;
        let member_out = init_group(&member_group_id, &member_payload)?;
        let org_out = build_initial_organization_policy(
            rng,
            &signer,
            &InitialOrgPolicyInput {
                organization_id,
                admin_group_id: &admin_group_id,
                member_group_id: &member_group_id,
                group_heads: &[admin_out.head.clone(), member_out.head.clone()],
                founder_projection: &founder_proj,
                founder_target: &founder_target,
                signed_at: now_iso,
            },
        )?;
        Ok(Self {
            organization_id: organization_id.to_owned(),
            user_id: user_id.to_owned(),
            directory_users: vec![SimOrgDirectoryUser {
                user_id: user_id.to_owned(),
                signing_key_fingerprint: signing_fp,
                encapsulation_key_fingerprint: enc_fp,
                is_personal_owner: true,
                user_key_epoch: 1,
                user_device_state_hash: genesis_device_state_hash.to_owned(),
                encryption_public_key: founder_target.public_key,
            }],
            admin_versions: vec![SimPolicyVersion::from_request(&admin_out.request_json)?],
            member_versions: vec![SimPolicyVersion::from_request(&member_out.request_json)?],
            org_versions: vec![SimPolicyVersion::from_request(&org_out.request_json)?],
            cursor_seq: 1,
            now_iso: now_iso.to_owned(),
        })
    }

    /// Builds a signed successor `(groupPolicy, organizationPolicy)` request pair
    /// adding `input.new_member` to `Members` without mutating `self`.
    ///
    /// # Errors
    /// Returns [`SyncError`] if signing or policy construction fails.
    pub(crate) fn build_add_member_compound_request<R: RngPort + ?Sized>(
        &self,
        rng: &mut R,
        input: SimAddMemberInput<'_>,
    ) -> Result<(Value, Value), SyncError> {
        let current_members = self
            .current_members()
            .ok_or_else(|| SyncError::protocol("missing members policy"))?
            .to_snapshot();
        let current_org = self
            .current_org()
            .ok_or_else(|| SyncError::protocol("missing org policy"))?
            .to_snapshot();
        let current_admins = self
            .current_admins()
            .ok_or_else(|| SyncError::protocol("missing admins policy"))?
            .to_snapshot();
        let (founder_root_keys, founder_target, founder_enc_secret_key) = input.founder;
        let (new_member_root_keys, new_member_target) = input.new_member;
        let signer = PrincipalSigner {
            user_id: &self.user_id,
            device_id: "root",
            signing_public_key: &founder_root_keys.signing_public_key,
            signing_secret_key: &founder_root_keys.signing_secret_key,
            checkpoints: input.checkpoints,
        };
        let new_member_uid = new_member_target.user_id.as_str();
        let new_member_proj = PrincipalProjectionEntry {
            user_id: new_member_uid.to_owned(),
            role: "member".to_owned(),
            identity_bundle_fingerprint: user_identity_bundle_fingerprint(
                SIM_API_ORIGIN,
                new_member_uid,
                &new_member_root_keys.signing_public_key,
                &new_member_root_keys.recovery_public_key,
            ),
        };
        let current_member_targets: Vec<MemberEncryptionTarget> = self
            .directory_users
            .iter()
            .map(|u| MemberEncryptionTarget {
                user_id: u.user_id.clone(),
                user_device_state_hash: u.user_device_state_hash.clone(),
                user_key_epoch: u.user_key_epoch,
                public_key: u.encryption_public_key.clone(),
            })
            .collect();
        let next_members = build_add_group_member_policy(
            rng,
            &signer,
            &AddGroupMemberInput {
                context: GroupPolicyUpdateContext {
                    current: &current_members,
                    external_authority: Some(&current_admins.head),
                    signed_at: input.now_iso,
                    container_mutations: None,
                },
                target_member: &new_member_proj,
                target_encryption: new_member_target,
                current_member_targets: &current_member_targets,
                signer_encryption_secret_key: Some(founder_enc_secret_key),
            },
        )?;
        let next_desc = OrganizationAuthorityDescriptor {
            organization_id: self.organization_id.clone(),
            admin_group_id: current_admins.head.principal_id.clone(),
            member_group_id: current_members.head.principal_id.clone(),
            group_heads: vec![current_admins.head.clone(), next_members.head.clone()],
        };
        let next_org = build_organization_directory_successor_policy(
            rng,
            &signer,
            &OrgDirectorySuccessorInput {
                current: &current_org,
                next_descriptor: &next_desc,
                admin_projection: &current_admins.projection,
                admin_targets: std::slice::from_ref(founder_target),
                signer_encryption_secret_key: Some(founder_enc_secret_key),
                signed_at: input.now_iso,
            },
        )?;
        Ok((next_members.request_json, next_org.request_json))
    }

    /// Signs a successor `Members` + `Organization` policy pair vouching for a
    /// new organization member and updates the read-model directory.
    ///
    /// # Errors
    /// Returns [`SyncError`] if signing or policy construction fails.
    pub(crate) fn add_member_for_sim<R: RngPort + ?Sized>(
        &mut self,
        rng: &mut R,
        input: SimAddMemberInput<'_>,
    ) -> Result<(), SyncError> {
        let (new_member_root_keys, new_member_target) = input.new_member;
        let new_uid = new_member_target.user_id.clone();
        let sig_fp = hex_lower(&sha256_bytes(&new_member_root_keys.signing_public_key));
        let enc_fp = hex_lower(&sha256_bytes(&new_member_root_keys.recovery_public_key));
        let user_key_epoch = new_member_target.user_key_epoch;
        let user_device_state_hash = new_member_target.user_device_state_hash.clone();
        let encryption_public_key = new_member_target.public_key.clone();
        let (members_req, org_req) = self.build_add_member_compound_request(rng, input)?;
        self.member_versions
            .push(SimPolicyVersion::from_request(&members_req)?);
        self.org_versions
            .push(SimPolicyVersion::from_request(&org_req)?);
        self.directory_users.push(SimOrgDirectoryUser {
            user_id: new_uid,
            signing_key_fingerprint: sig_fp,
            encapsulation_key_fingerprint: enc_fp,
            is_personal_owner: false,
            user_key_epoch,
            user_device_state_hash,
            encryption_public_key,
        });
        let _ = self.advance_cursor();
        Ok(())
    }

    pub(crate) fn current_admins(&self) -> Option<&SimPolicyVersion> {
        self.admin_versions.last()
    }

    pub(crate) fn current_members(&self) -> Option<&SimPolicyVersion> {
        self.member_versions.last()
    }

    pub(crate) fn current_org(&self) -> Option<&SimPolicyVersion> {
        self.org_versions.last()
    }

    pub(crate) fn chain_for(
        &self,
        principal_type: &str,
        principal_id: &str,
    ) -> Option<&[SimPolicyVersion]> {
        for chain in [
            self.org_versions.as_slice(),
            self.admin_versions.as_slice(),
            self.member_versions.as_slice(),
        ] {
            if let Some(first) = chain.first()
                && first.head.principal_type == principal_type
                && first.head.principal_id == principal_id
            {
                return Some(chain);
            }
        }
        None
    }

    /// Current URL-safe read-model cursor for this organization.
    #[must_use]
    pub fn cursor(&self) -> String {
        format!("sim-org-rm-v6_{}_{}", self.organization_id, self.cursor_seq)
    }

    /// Advances the server's read-model cursor sequence and returns the new cursor.
    pub fn advance_cursor(&mut self) -> String {
        self.cursor_seq = self.cursor_seq.saturating_add(1);
        self.cursor()
    }

    /// Persists the current policies and v6 read-model snapshot into a
    /// genesis device's SQLite database (mirroring `POST /auth/register`).
    ///
    /// # Errors
    /// Returns [`SyncError`] if persistence fails.
    pub fn persist_in_db<S: StoragePort + ?Sized>(&self, db: &mut S) -> Result<(), SyncError> {
        for p in [
            self.current_admins(),
            self.current_members(),
            self.current_org(),
        ]
        .into_iter()
        .flatten()
        {
            let ver_i64 = i64::try_from(p.head.version).unwrap_or(1);
            let _ = pin_principal_policy_owner(
                db,
                &p.head.principal_type,
                &p.head.principal_id,
                &self.organization_id,
            )?;
            let _ = advance_principal_policy_checkpoint(
                db,
                &p.head.principal_type,
                &p.head.principal_id,
                &self.organization_id,
                ver_i64,
                &p.head.state_hash,
                &self.now_iso,
            )?;
            let bundle = PrincipalPolicyBundle {
                principal_type: p.head.principal_type.clone(),
                principal_id: p.head.principal_id.clone(),
                state_hash: p.head.state_hash.clone(),
                is_current: true,
                identity_bundle_format: 1,
                current_state_json: p.state_json.to_string(),
                current_payload_json: p.payload_json.to_string(),
                current_projection_json: p.projection_json.to_string(),
                current_grants_json: p.grants_json.to_string(),
                current_member_envelopes_json: p.member_envelopes_json.to_string(),
                previous_states_json: "[]".to_owned(),
                updated_at: self.now_iso.clone(),
            };
            let _ = save_current_principal_policy_bundle(
                db,
                &bundle,
                ver_i64,
                None,
                Some((ver_i64, p.head.state_hash.as_str())),
                &[],
            )?;
            let entry = json!({
                "state": &p.state_json,
                "projection": &p.projection_json,
                "grants": &p.grants_json,
            });
            let current_bundle = json!({
                "currentState": &p.state_json,
                "currentProjection": &p.projection_json,
                "currentGrants": &p.grants_json,
                "currentPayload": &p.payload_json,
                "currentMemberEnvelopes": &p.member_envelopes_json,
            });
            let payload_ct = p.payload_json.get("ciphertext").and_then(Value::as_str);
            let sp = run_in_savepoint(db, "sim_persist_policy_idx", |sp| {
                persist_verified_policy_history_index(
                    sp,
                    &PersistPolicyHistoryIndexInput {
                        force_full_rewrite: false,
                        current_payload_ciphertext: payload_ct,
                        current_bundle: Some(&current_bundle),
                        entries: std::slice::from_ref(&entry),
                        principal_id: &p.head.principal_id,
                        principal_type: &p.head.principal_type,
                        organization_id: &self.organization_id,
                    },
                )
                .map_err(|e| {
                    if e.is_storage_full() {
                        tearleads_client::repos::RepoError::Storage(
                            tearleads_client::ports::PortError::StorageFull(e.to_string()),
                        )
                    } else {
                        tearleads_client::repos::RepoError::Conflict(e.to_string())
                    }
                })
            });
            if let Err(err) = sp
                && err.aborts_outer_transaction()
            {
                return Err(err.into());
            }
        }
        let snapshot = self.snapshot_json(&self.user_id);
        let _ = apply_provisioned_read_model_snapshot(
            db,
            &self.organization_id,
            &self.user_id,
            tearleads_engine::admin::org_read_model::OrgReadModelPageWire::from_wire(&snapshot),
            &self.now_iso,
        )?;
        Ok(())
    }
}
