//! Multi-user organization enrollment and signed principal policy helpers for
//! [`AppWorld`].

#[cfg(test)]
use tearleads_client::ports::RngPort as _;
use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, TrustedUserIdentityPin, UserDeviceChainCheckpoint,
    advance_user_device_chain_checkpoint, upsert_trusted_user_identity_pin,
};
use tearleads_client::schema::ensure_full_database_schema;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_engine::admin::policy_mutations::MemberEncryptionTarget;
use tearleads_engine::auth::device_enrollment::{RootKeyMaterial, decode_key_epoch_secrets};
use tearleads_engine::sync::crypto::derive_user_encryption_key_pair;
use tearleads_engine::sync::document_write::random_uuid_v4;
use tearleads_engine::sync::hex_lower;
use tearleads_engine::sync::recipient_checkpoints::RecipientCheckpoints;
use tearleads_sqlite::NativeSqliteConnection;

use crate::app_device::{AppDevice, AppUser, lock_server};
use crate::app_world::{AppWorld, root_keys};
use crate::error::SimError;
use crate::server_http::SIM_API_ORIGIN;
use crate::server_org_read_model::SimAddMemberInput;

impl AppWorld {
    /// Enrolls an additional user (e.g. Bob or Charlie) with `device_names` and
    /// admits them into the founder's organization with a genuinely signed
    /// successor `Members` + `Organization` policy pair so roster-vouched
    /// sharing verifies end-to-end across any number of members.
    ///
    /// Returns the newly created user's `user_id`.
    ///
    /// # Errors
    /// Returns [`SimError`] if device enrollment or policy signing fails.
    pub fn add_member_user(&mut self, device_names: &[&str]) -> Result<String, SimError> {
        if device_names.is_empty() {
            return Err(SimError::Internal(
                "member user needs at least one device".to_owned(),
            ));
        }
        let member = AppUser {
            user_id: random_uuid_v4(&mut self.rng)?,
            organization_id: random_uuid_v4(&mut self.rng)?,
            root_keys: root_keys(&mut self.rng)?,
        };
        {
            let mut srv = lock_server(&self.server)?;
            srv.register_account(
                &member.user_id,
                &member.organization_id,
                &member.root_keys.signing_public_key,
                Some(&member.root_keys.signing_secret_key),
                &member.root_keys.recovery_public_key,
            )?;
            srv.add_org_membership(&member.user_id, &self.user.organization_id);
        }
        let mut new_devices = Vec::with_capacity(device_names.len());
        for (idx, name) in device_names.iter().enumerate() {
            let db_path = self.directory.path().join(format!("{name}.db"));
            new_devices.push(AppDevice::install(
                name,
                &member,
                &self.server,
                &self.clock,
                self.rng.fork(),
                db_path,
                idx == 0,
            )?);
        }
        let (founder_target, founder_sk) = self.founder_target_and_sk()?;
        let first_new = new_devices
            .first_mut()
            .ok_or_else(|| SimError::Internal("member user has no device".to_owned()))?;
        let (member_target, _) = member_encryption_target_and_sk(first_new)?;
        let now_iso = self.clock.now_iso();
        let checkpoints = self.vouching_checkpoints_for_new_member(
            &member.user_id,
            &member.root_keys,
            &member_target.user_device_state_hash,
            &now_iso,
        )?;
        {
            let mut srv = lock_server(&self.server)?;
            if let Some(rm) = srv.org_read_models.get_mut(&self.user.organization_id) {
                rm.add_member_for_sim(
                    &mut self.rng,
                    SimAddMemberInput {
                        checkpoints,
                        founder: (&self.user.root_keys, &founder_target, &founder_sk),
                        new_member: (&member.root_keys, &member_target),
                        now_iso: &now_iso,
                    },
                )?;
            }
        }
        self.devices.extend(new_devices);
        Ok(member.user_id)
    }

    /// Authors a genuinely signed next-version `(groupPolicy, organizationPolicy)`
    /// commit adding a synthetic user to the founder's organization without
    /// mutating server state (for atomicity and conflict tests).
    #[cfg(test)]
    pub(crate) fn draft_add_member_policy_commit(
        &mut self,
    ) -> Result<(serde_json::Value, serde_json::Value), SimError> {
        let synthetic_uid = random_uuid_v4(&mut self.rng)?;
        let synthetic_keys = root_keys(&mut self.rng)?;
        let mut ep_seed = [0_u8; 32];
        self.rng.fill_bytes(&mut ep_seed)?;
        let synthetic_enc = derive_user_encryption_key_pair(&ep_seed)?;
        let synthetic_hash = hex_lower(&sha256_bytes(&ep_seed));
        let synthetic_target = MemberEncryptionTarget {
            user_id: synthetic_uid.clone(),
            user_device_state_hash: synthetic_hash.clone(),
            user_key_epoch: 1,
            public_key: synthetic_enc.public_key,
        };
        let (founder_target, founder_sk) = self.founder_target_and_sk()?;
        let now_iso = self.clock.now_iso();
        let checkpoints = self.vouching_checkpoints_for_new_member(
            &synthetic_uid,
            &synthetic_keys,
            &synthetic_hash,
            &now_iso,
        )?;
        let srv = lock_server(&self.server)?;
        let rm = srv
            .org_read_models
            .get(&self.user.organization_id)
            .ok_or_else(|| SimError::Internal("missing founder org read model".to_owned()))?;
        Ok(rm.build_add_member_compound_request(
            &mut self.rng,
            SimAddMemberInput {
                checkpoints,
                founder: (&self.user.root_keys, &founder_target, &founder_sk),
                new_member: (&synthetic_keys, &synthetic_target),
                now_iso: &now_iso,
            },
        )?)
    }

    fn founder_target_and_sk(
        &mut self,
    ) -> Result<(MemberEncryptionTarget, zeroize::Zeroizing<Vec<u8>>), SimError> {
        let (mut target, sk) = member_encryption_target_and_sk(
            self.devices
                .first_mut()
                .ok_or_else(|| SimError::Internal("world has no founder device".to_owned()))?,
        )?;
        if let Some((_, latest_hash)) =
            lock_server(&self.server)?.account_chain_head(&self.user.user_id)
        {
            target.user_device_state_hash = latest_hash;
        }
        Ok((target, sk))
    }

    fn vouching_checkpoints_for_new_member(
        &mut self,
        new_uid: &str,
        new_keys: &RootKeyMaterial,
        new_state_hash: &str,
        now_iso: &str,
    ) -> Result<RecipientCheckpoints, SimError> {
        let mut seen = std::collections::BTreeSet::new();
        let mut entries: Vec<VouchingPinEntry> = Vec::new();
        let server_heads: std::collections::BTreeMap<String, (i64, String)> = {
            let srv = lock_server(&self.server)?;
            self.devices
                .iter()
                .filter_map(|d| {
                    srv.account_chain_head(&d.user.user_id)
                        .map(|h| (d.user.user_id.clone(), h))
                })
                .collect()
        };
        for dev in &mut self.devices {
            if !seen.insert(dev.user.user_id.clone()) {
                continue;
            }
            let (chain_version, state_hash) =
                if let Some((ver, hash)) = server_heads.get(&dev.user.user_id) {
                    ((*ver).max(1), hash.clone())
                } else {
                    let enroll = dev.enrollment()?;
                    (enroll.chain_version.max(1), enroll.chain_state_hash)
                };
            let provenance = if dev.user.user_id == self.user.user_id {
                IdentityPinProvenance::SelfPin
            } else {
                IdentityPinProvenance::Link
            };
            entries.push(VouchingPinEntry {
                user_id: dev.user.user_id.clone(),
                signing_pk: dev.user.root_keys.signing_public_key.clone(),
                recovery_pk: dev.user.root_keys.recovery_public_key.clone(),
                chain_version,
                state_hash,
                provenance,
            });
        }
        entries.push(VouchingPinEntry {
            user_id: new_uid.to_owned(),
            signing_pk: new_keys.signing_public_key.clone(),
            recovery_pk: new_keys.recovery_public_key.clone(),
            chain_version: 1,
            state_hash: new_state_hash.to_owned(),
            provenance: IdentityPinProvenance::Link,
        });
        build_vouching_checkpoints(&entries, now_iso)
    }
}

struct VouchingPinEntry {
    user_id: String,
    signing_pk: Vec<u8>,
    recovery_pk: Vec<u8>,
    chain_version: i64,
    state_hash: String,
    provenance: IdentityPinProvenance,
}

fn member_encryption_target_and_sk(
    device: &mut AppDevice,
) -> Result<(MemberEncryptionTarget, zeroize::Zeroizing<Vec<u8>>), SimError> {
    let enrollment = device.enrollment()?;
    let secrets = decode_key_epoch_secrets(&enrollment.key_epoch_secrets)?;
    let secret = secrets
        .last()
        .ok_or_else(|| SimError::Internal("missing user key epoch secret".to_owned()))?;
    let pair = derive_user_encryption_key_pair(secret)?;
    Ok((
        MemberEncryptionTarget {
            user_id: device.user.user_id.clone(),
            user_device_state_hash: enrollment.chain_state_hash,
            user_key_epoch: u64::try_from(secrets.len()).unwrap_or(1),
            public_key: pair.public_key,
        },
        pair.secret_key,
    ))
}

fn build_vouching_checkpoints(
    entries: &[VouchingPinEntry],
    now_iso: &str,
) -> Result<RecipientCheckpoints, SimError> {
    let mut db = NativeSqliteConnection::open_memory()
        .map_err(|e| SimError::Internal(format!("scratch db open: {e}")))?;
    ensure_full_database_schema(&mut db, 1_775_000_000_000)
        .map_err(|e| SimError::Internal(format!("scratch db migrate: {e}")))?;
    for entry in entries {
        let sig_fp = hex_lower(&sha256_bytes(&entry.signing_pk));
        let enc_fp = hex_lower(&sha256_bytes(&entry.recovery_pk));
        let _ = upsert_trusted_user_identity_pin(
            &mut db,
            &TrustedUserIdentityPin {
                identity_trust_domain: SIM_API_ORIGIN.to_owned(),
                user_id: entry.user_id.clone(),
                format_version: 1,
                signing_suite: "ML-DSA-87".to_owned(),
                signing_public_key: encode_canonical_base64(&entry.signing_pk),
                signing_key_fingerprint: sig_fp.clone(),
                encapsulation_suite: "ML-KEM-1024".to_owned(),
                encapsulation_public_key: encode_canonical_base64(&entry.recovery_pk),
                encapsulation_key_fingerprint: enc_fp.clone(),
                first_seen_at: now_iso.to_owned(),
                provenance: entry.provenance,
            },
        )?;
        let _ = advance_user_device_chain_checkpoint(
            &mut db,
            &UserDeviceChainCheckpoint {
                identity_trust_domain: SIM_API_ORIGIN.to_owned(),
                user_id: entry.user_id.clone(),
                root_signing_key_fingerprint: sig_fp,
                root_recovery_key_fingerprint: enc_fp,
                version: entry.chain_version,
                state_hash: entry.state_hash.clone(),
                updated_at: now_iso.to_owned(),
            },
        )?;
    }
    Ok(RecipientCheckpoints::load_with_identities(&mut db)?)
}
